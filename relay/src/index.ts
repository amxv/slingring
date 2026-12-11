import { KeymasterVerifier, keymasterFromEnv } from './keymaster-resource';
export interface Env {
  RELAY: DurableObjectNamespace;
  DEVICE_TOKEN: string;
  KEYMASTER_ISSUER?: string;
  MCP_RESOURCE_URL?: string;
  KEYMASTER_OWNER_SUBJECT?: string;
  ALLOWED_ORIGINS?: string;
}
export const MAX_BYTES = 256 * 1024;
// Sent to a device socket replaced by a newer authenticated connection.
export const REPLACED_CLOSE_CODE = 4001;
export const MAX_PENDING = 32;
export const MAX_CONTROL_PENDING = 8;
export const WAIT_MS = 240_000;
export const STATUS_WAIT_MS = 12_000;
const encoder = new TextEncoder();
type JsonObject = Record<string, unknown>;
function object(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
export function reply(status: number, value?: unknown, extra?: HeadersInit): Response {
  const headers = new Headers(extra);
  headers.set('Cache-Control', 'no-store');
  headers.set('Content-Type', 'application/json');
  return new Response(value === undefined ? null : JSON.stringify(value), { status, headers });
}
// Compare fixed-length SHA-256 digests with the runtime's constant-time primitive.
export async function tokenEqual(candidate: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([candidate, expected].map(s =>
    crypto.subtle.digest('SHA-256', encoder.encode(s))));
  return crypto.subtle.timingSafeEqual(a, b);
}
let cachedVerifier: { key: string; verifier: KeymasterVerifier | null } | undefined;
// MCP clients authenticate with keymaster OAuth access tokens, verified offline
// against the issuer's published keys. A misconfigured relay fails closed.
export function verifier(env: Env): KeymasterVerifier | null {
  const key = [env.KEYMASTER_ISSUER, env.MCP_RESOURCE_URL, env.KEYMASTER_OWNER_SUBJECT].join('\n');
  if (cachedVerifier?.key !== key) {
    let built: KeymasterVerifier | null = null;
    try { built = keymasterFromEnv({ ...env }); } catch { built = null; }
    cachedVerifier = { key, verifier: built };
  }
  return cachedVerifier.verifier;
}
export async function authorize(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url);
  const origin = request.headers.get('Origin');
  if (url.pathname === '/device') {
    if (!env.DEVICE_TOKEN) return reply(503, { error: 'Relay authentication unavailable' });
    if (origin !== null) return reply(403, { error: 'Browser device connections are not allowed' });
    const bearer = request.headers.get('Authorization');
    const candidate = bearer?.startsWith('Bearer ') ? bearer.slice(7) : null;
    if (candidate === null || candidate.length > 4096 || !await tokenEqual(candidate, env.DEVICE_TOKEN)) {
      return reply(401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
    }
    return null;
  }
  const allowed = env.ALLOWED_ORIGINS === undefined
    ? ['https://chatgpt.com', url.origin]
    : env.ALLOWED_ORIGINS.split(',').map(s => s.trim()).filter(Boolean);
  if (origin !== null && !allowed.includes(origin)) return reply(403, { error: 'Origin denied' });
  const oauth = verifier(env);
  if (!oauth) return reply(503, { error: 'Relay authentication unavailable' });
  // Metadata paths never reach authorize; everything else needs a valid token.
  const result = await oauth.authenticate(request);
  return result.ok ? null : oauth.unauthorized(result.status, result.error || undefined);
}
export function acceptsJson(header: string | null): boolean {
  return !!header && header.split(',').some(part => {
    const [media, ...parameters] = part.trim().toLowerCase().split(';');
    const quality = parameters.find(p => p.trim().startsWith('q='));
    const q = quality ? Number(quality.trim().slice(2)) : 1;
    return ['application/json', 'application/*', '*/*'].includes(media.trim()) && q > 0 && q <= 1;
  });
}
async function readJson(request: Request): Promise<unknown> {
  if (Number(request.headers.get('Content-Length')) > MAX_BYTES) throw new Error('large');
  const reader = request.body?.getReader();
  if (!reader) throw new Error('json');
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > MAX_BYTES) { await reader.cancel(); throw new Error('large'); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes));
}
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === '/health' && request.method === 'GET') return reply(200, { service: 'slingring-relay', ok: true });
    if (path !== '/mcp' && path !== '/device') {
      // RFC 9728 protected resource metadata tells MCP clients where to sign in.
      const oauth = verifier(env);
      if (oauth?.isMetadataPath(path)) return await oauth.gate(request) as Response;
      return reply(404, { error: 'Not found' });
    }
    const denied = await authorize(request, env);
    if (denied) return denied;
    // The DO authenticates the same credential again; the query string is never forwarded.
    url.search = '';
    return env.RELAY.get(env.RELAY.idFromName('mac')).fetch(new Request(url, {
      method: request.method, headers: request.headers, body: request.body, redirect: 'manual',
    }));
  },
};
type Pending = { finish: (response: Response) => void; notification: boolean; control: boolean; receipt: string };
// Reserve a bounded independent lane for recovery and MCP handshake requests.
// Tool arguments and all authorization decisions still belong to Rust.
function controlRequest(body: JsonObject): boolean {
  return ['initialize', 'ping', 'tools/list', 'notifications/initialized'].includes(String(body.method)) ||
    body.method === 'tools/call' && object(body.params) && body.params.name === 'get_job_status';
}
// Only a correlatable read-only journal lookup diagnoses a silent RPC path.
// Handshake and extensibility traffic must not recycle device sockets.
function statusProbe(body: JsonObject): boolean {
  return body.jsonrpc === '2.0' && Object.hasOwn(body, 'id') && body.method === 'tools/call' &&
    object(body.params) && body.params.name === 'get_job_status';
}
// After hibernation the runtime can still list a replaced or closing socket
// beside the live one. Pick the newest open connection, never list order.
export function currentDevice(sockets: WebSocket[]): WebSocket | undefined {
  let best: WebSocket | undefined;
  let bestAt = -1;
  for (const socket of sockets) {
    if (socket.readyState !== 1) continue;
    let at = 0;
    try { at = Number((socket.deserializeAttachment() as { connectedAt?: number } | null)?.connectedAt ?? 0); } catch { at = 0; }
    if (at > bestAt) { best = socket; bestAt = at; }
  }
  return best;
}
export class Relay {
  private pending = new Map<string, Pending>();
  private responseVersion = 0;
  private activeSocket: WebSocket | undefined;
  constructor(private ctx: DurableObjectState, private env: Env) {
    this.activeSocket = currentDevice(ctx.getWebSockets('device'));
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }
  private socket(): WebSocket | undefined { return this.activeSocket; }
  async fetch(request: Request): Promise<Response> {
    const denied = await authorize(request, this.env);
    if (denied) return denied;
    const path = new URL(request.url).pathname;
    if (path === '/health') return request.method === 'GET'
      ? reply(200, { online: !!this.socket() }) : reply(405, { error: 'Method not allowed' }, { Allow: 'GET' });
    if (path === '/device') {
      if (request.method !== 'GET') return reply(405, { error: 'Method not allowed' }, { Allow: 'GET' });
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return reply(426, { error: 'WebSocket required' });
      const previous = this.socket();
      if (previous) {
        this.lost(previous);
        // A distinct code tells the replaced device to stop reconnecting, so two
        // machines sharing one device token cannot take the relay from each other.
        previous.close(REPLACED_CLOSE_CODE, 'Replaced by another device connection');
      }
      // Close every older device socket, not only the one in memory: after
      // hibernation the runtime may still hold sockets this instance never saw.
      for (const stale of this.ctx.getWebSockets('device')) {
        if (stale !== previous) { try { stale.close(REPLACED_CLOSE_CODE, 'Replaced by another device connection'); } catch { /* already closed */ } }
      }
      const pair = new WebSocketPair();
      pair[1].serializeAttachment({ connectedAt: Date.now() });
      this.ctx.acceptWebSocket(pair[1], ['device']);
      this.activeSocket = pair[1];
      return new Response(null, { status: 101, webSocket: pair[0], headers: { 'Cache-Control': 'no-store' } });
    }
    if (path !== '/mcp') return reply(404, { error: 'Not found' });
    if (request.method !== 'POST') return reply(405, { error: 'Method not allowed' }, { Allow: 'POST' });
    const protocol = request.headers.get('MCP-Protocol-Version');
    if (protocol !== null && !['2025-03-26','2025-06-18','2025-11-25'].includes(protocol)) {
      return reply(400, { error: 'Unsupported MCP protocol version' });
    }
    if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return reply(415, { error: 'application/json required' });
    }
    if (!acceptsJson(request.headers.get('Accept'))) return reply(406, { error: 'Accept application/json required' });
    const key = request.headers.get('Idempotency-Key');
    if (key !== null && !/^[a-zA-Z0-9_:-]{1,128}$/.test(key)) return reply(400, { error: 'Invalid Idempotency-Key' });
    let body: unknown;
    try { body = await readJson(request); }
    catch (error) { return reply(error instanceof Error && error.message === 'large' ? 413 : 400, { error: 'Invalid or oversized JSON body' }); }
    // Only framing is inspected. MCP methods, arguments, images and errors belong to Rust.
    if (!object(body)) return reply(400, { error: 'JSON object required' });
    const socket = this.socket();
    if (!socket) return reply(503, { error: 'Device offline' });
    const control = controlRequest(body);
    const probe = statusProbe(body);
    const responseVersion = this.responseVersion;
    const pending = [...this.pending.values()].filter(item => item.control === control).length;
    if (pending >= (control ? MAX_CONTROL_PENDING : MAX_PENDING)) return reply(429, {
      error: control ? 'Relay control capacity exceeded; try this read-only lookup later' : 'Relay submission capacity exceeded; this HTTP attempt was not forwarded. Prior outcome for the same request ID may exist; use get_job_status',
    });
    const id = crypto.randomUUID();
    const notification = !Object.hasOwn(body, 'id');
    // The caller must know the ID BEFORE a slow request begins to recover a
    // result after its own timeout. Prefer its explicit request_id or header.
    const args = object(body.params) && object(body.params.arguments) ? body.params.arguments : null;
    const declared = typeof args?.request_id === 'string' && /^[A-Za-z0-9_:-]{1,128}$/.test(args.request_id)
      ? args.request_id : null;
    const receipt = key ?? declared ?? id;
    const frame = JSON.stringify({ type: 'rpc', id, request: body, expires_at: Date.now() + WAIT_MS - 10_000,
      ...(key === null ? {} : { idempotency_key: key }) });
    if (encoder.encode(frame).length > MAX_BYTES) return reply(413, { error: 'Relay frame too large' });
    return new Promise<Response>(resolve => {
      const timer = setTimeout(() => {
        finish(reply(504, {
          error: probe ? 'Device did not answer the journal lookup. Job outcome remains unknown. Do not resubmit.'
            : 'Device response timeout. The Mac may still complete this job. Do not resubmit.',
          request_id: receipt, outcome: 'unknown', recovery_tool: 'get_job_status',
        }));
        // Automatic heartbeat pongs do not exercise the Rust RPC path.
        // Recycle only this socket, never an unrelated replacement, and never
        // shorten an outstanding write's 240s opportunity for a receipt.
        if (probe && socket === this.socket() && responseVersion === this.responseVersion &&
            ![...this.pending.values()].some(item => !item.control)) {
          this.lost(socket);
          socket.close(1011, 'Journal RPC unresponsive; reconnect');
        }
      }, probe ? STATUS_WAIT_MS : WAIT_MS);
      const finish = (response: Response) => {
        clearTimeout(timer);
        this.pending.delete(id);
        // Useful when an HTTP response arrives, but NOT a replacement for
        // passing request_id before launch if the caller times out first.
        response.headers.set('X-Slingring-Request-Id', receipt);
        resolve(response);
      };
      this.pending.set(id, { finish, notification, control, receipt });
      try { socket.send(frame); }
      catch { this.lost(socket); }
    });
  }
  webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): void {
    if (socket !== this.socket()) { socket.close(1008, 'Unknown device'); return; }
    // The hibernation runtime normally handles this without executing JS.
    // Retain a safe fallback for development runtimes and active-object delivery.
    if (message === 'ping') { socket.send('pong'); return; }
    if (typeof message !== 'string' || encoder.encode(message).length > MAX_BYTES) {
      this.lost(socket); socket.close(1009, 'Invalid frame'); return;
    }
    let frame: unknown;
    try { frame = JSON.parse(message); } catch { this.lost(socket); socket.close(1008, 'Invalid JSON'); return; }
    if (!object(frame) || frame.type !== 'rpc_result' || typeof frame.id !== 'string' ||
        !Object.hasOwn(frame, 'response') || !(frame.response === null || object(frame.response))) {
      this.lost(socket); socket.close(1008, 'Invalid result'); return;
    }
    const pending = this.pending.get(frame.id);
    if (!pending) return; // Late/unknown IDs cannot settle any other caller.
    if (pending.notification && frame.response === null) {
      ++this.responseVersion;
      pending.finish(reply(202));
    } else if (!pending.notification && object(frame.response)) {
      ++this.responseVersion;
      pending.finish(reply(200, frame.response));
    } else { this.lost(socket); socket.close(1008, 'Mismatched result'); }
  }
  private lost(socket: WebSocket): void {
    if (socket !== this.activeSocket) return;
    this.activeSocket = undefined;
    for (const item of this.pending.values()) item.finish(reply(503, {
      error: 'Device disconnected; outcome unknown; do not automatically retry',
      request_id: item.receipt, outcome: 'unknown', recovery_tool: 'get_job_status',
    }));
  }
  webSocketClose(socket: WebSocket): void { this.lost(socket); socket.close(1000, 'Disconnected'); }
  webSocketError(socket: WebSocket): void { this.lost(socket); socket.close(1011, 'Device error'); }
}
