import { webcrypto } from 'node:crypto';
import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import worker, { Relay, authorize, acceptsJson, currentDevice, MAX_BYTES, MAX_CONTROL_PENDING, REPLACED_CLOSE_CODE, STATUS_WAIT_MS, WAIT_MS } from '../src/index';
// Node lacks the Workers timing-safe digest primitive.
import { timingSafeEqual } from 'node:crypto';
Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
Object.assign(crypto.subtle, { timingSafeEqual: (a: ArrayBuffer, b: ArrayBuffer) => timingSafeEqual(Buffer.from(a), Buffer.from(b)) });
class Socket {
  frames: string[] = [];
  closed = false;
  waiters: {count: number, resolve: () => void}[] = [];
  send(frame: string) {
    if (this.closed) throw Error('closed');
    this.frames.push(frame);
    const ready=this.waiters.filter(waiter=>this.frames.length>=waiter.count);
    this.waiters=this.waiters.filter(waiter=>this.frames.length<waiter.count);
    for(const waiter of ready) waiter.resolve();
  }
  sent(count=1): Promise<void> {
    if(this.frames.length>=count) return Promise.resolve();
    return new Promise(resolve=>this.waiters.push({count,resolve}));
  }
  closeCode?: number;
  attachment: unknown = null;
  get readyState() { return this.closed ? 3 : 1; }
  serializeAttachment(value: unknown) { this.attachment = value; }
  deserializeAttachment() { return this.attachment; }
  close(code?: number) { this.closed = true; this.closeCode = code; }
}
let socket: Socket;
let relay: Relay;
let env: any;
let context: any;
// A local keymaster issuer: the relay fetches these keys from the issuer's JWKS URL.
const issuer = 'https://api.keymaster.example';
const resource = 'https://relay.example/mcp';
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
let jwks: { keys: JsonWebKey[] };
let signingKey: CryptoKey;
let token: string;
async function accessToken(overrides: Record<string, unknown> = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const claims = { iss: issuer, aud: resource, sub: 'owner', iat: now, exp: now + 3600, jti: 'jti', scope: 'mcp',
    client_id: 'https://chatgpt.com/oauth/client.json', token_use: 'access', ...overrides };
  const input = b64(Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'at+jwt', kid: 'k1' }))) + '.' + b64(Buffer.from(JSON.stringify(claims)));
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signingKey, new TextEncoder().encode(input));
  return input + '.' + b64(new Uint8Array(signature));
}
beforeAll(async () => {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const { x, y } = await crypto.subtle.exportKey('jwk', pair.publicKey) as JsonWebKey;
  jwks = { keys: [{ kty: 'EC', crv: 'P-256', x, y, kid: 'k1', use: 'sig', alg: 'ES256' } as JsonWebKey] };
  signingKey = pair.privateKey;
  token = await accessToken();
});
function req(body: unknown = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { images: ['unchanged'] } }, headers = {}, path = '/mcp', method = 'POST') {
  return new Request(`https://relay.example${path}`, { method, headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json', ...headers }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) });
}
// Wait for the actual WebSocket event. A fixed number of event-loop turns can
// race WebCrypto on a slower Linux CI runner despite passing locally.
async function sent(count=1) { await socket.sent(count); }
function result(response: unknown, id = JSON.parse(socket.frames.at(-1)!).id) { relay.webSocketMessage(socket as any, JSON.stringify({ type: 'rpc_result', id, response })); }
beforeEach(() => {
  socket = new Socket();
  env = { DEVICE_TOKEN: 'device', KEYMASTER_ISSUER: issuer, MCP_RESOURCE_URL: resource, KEYMASTER_OWNER_SUBJECT: 'owner' };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url === issuer + '/oauth/jwks.json'
    ? Response.json(jwks) : new Response(null, { status: 404 })));
  context = { getWebSockets: () => socket.closed ? [] : [socket], setWebSocketAutoResponse: vi.fn(), acceptWebSocket: vi.fn() };
  vi.stubGlobal('WebSocketRequestResponsePair', class {});
  relay = new Relay(context, env);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
describe('authentication and origin', () => {
  it('requires the device token for /device and a keymaster access token for /mcp', async () => {
    expect((await authorize(req({}, {}, '/device'), env))?.status).toBe(401);
    expect(await authorize(req({}, { Authorization: 'Bearer device' }, '/device'), env)).toBeNull();
    expect((await authorize(req({}, {}, '/device'), { ...env, DEVICE_TOKEN: '' }))?.status).toBe(503);
    expect(await authorize(req(), env)).toBeNull();
    expect((await authorize(req({}, { Authorization: 'Bearer device' }), env))?.status).toBe(401);
    expect((await authorize(req({}, { Authorization: `Bearer ${token}` }, '/device'), env))?.status).toBe(401);
  });
  it('rejects tokens for another resource, subject or issuer, and fails closed when unconfigured', async () => {
    for (const claims of [{ aud: 'https://other.example/mcp' }, { sub: 'someone' }, { iss: 'https://evil.example' }, { scope: 'other' }]) {
      const denied = await authorize(req({}, { Authorization: `Bearer ${await accessToken(claims)}` }), env);
      expect([401, 403]).toContain(denied?.status);
      expect(denied?.headers.get('WWW-Authenticate')).toContain('resource_metadata="https://relay.example/.well-known/oauth-protected-resource/mcp"');
    }
    const missing = await authorize(new Request('https://relay.example/mcp', { method: 'POST' }), env);
    expect(missing?.status).toBe(401);
    expect(missing?.headers.get('WWW-Authenticate')).toMatch(/^Bearer resource_metadata=/);
    expect((await authorize(req(), { ...env, KEYMASTER_ISSUER: '' }))?.status).toBe(503);
  });
  it('never accepts credentials in the URL', async () => {
    for (const path of ['/mcp?key=device', `/mcp?access_token=${token}`]) {
      expect((await authorize(new Request(`https://relay.example${path}`, { method: 'POST' }), env))?.status).toBe(401);
    }
    expect((await authorize(new Request('https://relay.example/device?key=device'), env))?.status).toBe(401);
  });
  it('checks exact origins and permits absent Origin', async () => {
    for (const Origin of ['https://chatgpt.com', 'https://relay.example']) expect(await authorize(req({}, { Origin }), env)).toBeNull();
    for (const Origin of ['null', 'https://chatgpt.com.evil', 'http://chatgpt.com']) expect((await authorize(req({}, { Origin }), env))?.status).toBe(403);
    expect(await authorize(req({}, { Origin: 'https://custom.example' }), { ...env, ALLOWED_ORIGINS: 'https://custom.example' })).toBeNull();
    expect(await authorize(req(), env)).toBeNull();
  });
});
describe('HTTP framing', () => {
  it('public health reports only static metadata without credentials or device status', async () => {
    const response = await worker.fetch(new Request('https://relay.example/health'), {} as any);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ service: 'slingring-relay', ok: true });
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });
  it('enforces method, content type, Accept and bounded bodies', async () => {
    expect((await relay.fetch(req({}, {}, '/mcp', 'GET'))).status).toBe(405);
    expect((await relay.fetch(req({}, { 'Content-Type': 'text/plain' }))).status).toBe(415);
    expect((await relay.fetch(req({}, { Accept: 'text/event-stream' }))).status).toBe(406);
    expect((await relay.fetch(req('x'.repeat(MAX_BYTES)))).status).toBe(413);
    expect((await relay.fetch(req([]))).status).toBe(400);
    expect((await relay.fetch(new Request('https://relay.example/mcp', { method: 'POST', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'application/json' }, body: '{' }))).status).toBe(400);
    expect(acceptsJson('application/json;q=0')).toBe(false);
    expect(acceptsJson('*/*')).toBe(true);
  });
  it('preserves arbitrary JSON and idempotency key with no policy filtering', async () => {
    const promise = relay.fetch(req(undefined, { 'Idempotency-Key': 'one' }));
    await sent();
    const frame = JSON.parse(socket.frames[0]);
    expect(frame.request.params.images).toEqual(['unchanged']);
    expect(frame.idempotency_key).toBe('one');
    const response = { jsonrpc: '2.0', id: 1, result: { arbitrary: ['data'] } };
    result(response);
    const reply = await promise;
    expect(await reply.json()).toEqual(response);
    expect(reply.headers.get('Cache-Control')).toBe('no-store');
    expect(reply.headers.get('Content-Type')).toBe('application/json');
    expect(reply.headers.get('X-Slingring-Request-Id')).toBe('one');
  });
  it('echoes a caller-chosen request ID for recovery and never changes the MCP payload', async () => {
    const body = { jsonrpc: '2.0', id: 3, method: 'tools/call', params: {
      name: 'new_task', arguments: { prompt: 'PRIVATE test prompt', request_id: 'chosen-36' } } };
    const call = relay.fetch(req(body)); await sent();
    expect(JSON.parse(socket.frames[0]).request).toEqual(body);
    result({ jsonrpc: '2.0', id: 3, result: { content: [] } });
    const response = await call;
    expect(response.status).toBe(200);
    expect(response.headers.get('X-Slingring-Request-Id')).toBe('chosen-36');
    expect(await response.json()).toEqual({ jsonrpc: '2.0', id: 3, result: { content: [] } });
  });
  it.each(['new_task', 'send_message', 'pause_task', 'get_job_status'])('preserves CLI-compatible recovery IDs for %s', async (name) => {
    const id = 'cli:' + 'x'.repeat(124);
    const body = {jsonrpc:'2.0',id:4,method:'tools/call',params:{name,arguments:{request_id:id}}};
    const call = relay.fetch(req(body, {'Idempotency-Key':id})); await sent();
    const frame = JSON.parse(socket.frames[0]);
    expect(frame.idempotency_key).toBe(id);
    expect(frame.request).toEqual(body);
    result({jsonrpc:'2.0',id:4,result:{content:[]}});
    expect((await call).headers.get('X-Slingring-Request-Id')).toBe(id);
  });
  it('rejects recovery keys longer than 128 characters', async () => {
    expect((await relay.fetch(req({}, {'Idempotency-Key':'a'.repeat(129)}))).status).toBe(400);
  });
  it('acknowledges notifications only after daemon confirms delivery', async () => {
    const promise = relay.fetch(req({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    await sent(); result(null);
    const response = await promise;
    expect(response.status).toBe(202); expect(await response.text()).toBe('');
  });
  it('fails offline and exposes only boolean health', async () => {
    relay.webSocketClose(socket as any);
    expect((await relay.fetch(req())).status).toBe(503);
    expect(await (await relay.fetch(req({}, {}, '/health', 'GET'))).json()).toEqual({ online: false });
  });
  it('requires a native authenticated WebSocket for device connections', async () => {
    expect((await relay.fetch(req({}, { Authorization: 'Bearer device' }, '/device', 'GET'))).status).toBe(426);
    expect((await relay.fetch(req({}, { Authorization: 'Bearer device', Upgrade: 'websocket', Origin: 'https://chatgpt.com' }, '/device', 'GET'))).status).toBe(403);
    expect(socket.closed).toBe(false);
  });
  it('wakes on the newest open device socket, never a stale one listed first', async () => {
    const stale = new Socket(); stale.serializeAttachment({ connectedAt: 1 });
    const closed = new Socket(); closed.serializeAttachment({ connectedAt: 3 }); closed.close();
    const live = new Socket(); live.serializeAttachment({ connectedAt: 2 });
    expect(currentDevice([stale, closed, live] as any)).toBe(live);
    expect(currentDevice([closed] as any)).toBeUndefined();
    // A request after waking reaches the live socket, not the stale one.
    socket = live;
    relay = new Relay({ ...context, getWebSockets: () => [stale, live] }, env);
    const pending = relay.fetch(req());
    await sent();
    expect(stale.frames).toHaveLength(0);
    result({ jsonrpc: '2.0', id: 1, result: {} });
    expect((await pending).status).toBe(200);
  });
  it('tells a replaced device socket to stop reconnecting', async () => {
    vi.stubGlobal('WebSocketPair', class { 0 = new Socket(); 1 = new Socket(); });
    // Node's Response refuses status 101; the old socket is replaced before it is built.
    await relay.fetch(req({}, { Authorization: 'Bearer device', Upgrade: 'websocket' }, '/device', 'GET')).catch(() => undefined);
    expect(socket.closed).toBe(true);
    expect(socket.closeCode).toBe(REPLACED_CLOSE_CODE);
  });
  it('serves protected resource metadata and no secret-path MCP URLs', async () => {
    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const response = await worker.fetch(new Request(`https://relay.example${path}`), env);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ resource, authorization_servers: [issuer] });
    }
    expect((await worker.fetch(new Request(`https://relay.example/mcp/${'a'.repeat(64)}`, { method: 'POST' }), env)).status).toBe(404);
  });
  it('rejects unsupported protocol versions and invalid idempotency keys', async () => {
    expect((await relay.fetch(req({}, {'MCP-Protocol-Version':'1900-01-01'}))).status).toBe(400);
    expect((await relay.fetch(req({}, {'Idempotency-Key':'../some/path'}))).status).toBe(400);
  });
  it('authenticates in the worker before forwarding, keeps the token for the DO and strips the query', async () => {
    const fetch = vi.fn(async (request: Request) => {
      expect(request.url).toBe('https://relay.example/mcp');
      expect(request.headers.get('Authorization')).toBe(`Bearer ${token}`);
      return new Response();
    });
    env.RELAY = { idFromName: () => 'mac', get: () => ({ fetch }) };
    // Node's Request cannot forward a streamed body without the duplex option Workers do not need.
    await worker.fetch(req(undefined, {}, '/mcp?trace=1', 'GET'), env);
    expect(fetch).toHaveBeenCalledOnce();
    expect((await worker.fetch(new Request('https://relay.example/mcp', { method: 'POST' }), env)).status).toBe(401);
    expect(fetch).toHaveBeenCalledOnce();
  });
});
describe('pending lifecycle', () => {
  it('can relay a fast read-only status request while an earlier write is still pending', async () => {
    const first = relay.fetch(req({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'new_task',arguments:{prompt:'test',request_id:'long-request'}}}));
    await sent();
    const firstFrame = JSON.parse(socket.frames[0]);
    const lookup = relay.fetch(req({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'get_job_status',arguments:{request_id:'long-request'}}}));
    await sent(2);
    const lookupFrame = JSON.parse(socket.frames[1]);
    expect(lookupFrame.request.params.name).toBe('get_job_status');
    relay.webSocketMessage(socket as any, JSON.stringify({type:'rpc_result',id:lookupFrame.id,response:{jsonrpc:'2.0',id:2,result:{structuredContent:{outcome:'in_progress'}}}}));
    expect((await (await lookup).json() as any).result.structuredContent.outcome).toBe('in_progress');
    relay.webSocketMessage(socket as any, JSON.stringify({type:'rpc_result',id:firstFrame.id,response:{jsonrpc:'2.0',id:1,result:{structuredContent:{job_id:'long-request'}}}}));
    expect((await first).status).toBe(200);
    expect(socket.frames).toHaveLength(2);
  });
  it('accepts a heartbeat fallback without disturbing pending requests', async () => {
    const call=relay.fetch(req());await sent();
    const frame=JSON.parse(socket.frames[0]);
    relay.webSocketMessage(socket as any,'ping');
    expect(socket.frames.at(-1)).toBe('pong');
    expect(socket.closed).toBe(false);
    relay.webSocketMessage(socket as any,JSON.stringify({type:'rpc_result',id:frame.id,response:{jsonrpc:'2.0',id:1,result:{}}}));
    expect((await call).status).toBe(200);
  });
  it('caps concurrent requests at 32 and fails them on disconnect', async () => {
    const calls = Array.from({ length: 32 }, () => relay.fetch(req()));
    await sent(32);
    expect(socket.frames).toHaveLength(32);
    expect((await relay.fetch(req())).status).toBe(429);
    relay.webSocketClose(socket as any);
    expect((await Promise.all(calls)).every(r => r.status === 503)).toBe(true);
  });
  it('reserves a bounded control lane when all 32 write slots are full', async () => {
    const writes = Array.from({ length: 32 }, () => relay.fetch(req()));
    await sent(32);
    const statusBody = { jsonrpc:'2.0', id:80, method:'tools/call', params:{
      name:'get_job_status', arguments:{ request_id:'recover-existing' } } };
    const fast = relay.fetch(req(statusBody));
    await sent(33);
    result({jsonrpc:'2.0',id:80,result:{structuredContent:{outcome:'in_progress'}}});
    expect((await fast).status).toBe(200);
    // Control work is separately bounded; write saturation cannot consume it.
    const controls = Array.from({ length:MAX_CONTROL_PENDING }, () => relay.fetch(req(statusBody)));
    await sent(33 + MAX_CONTROL_PENDING);
    expect((await relay.fetch(req(statusBody))).status).toBe(429);
    expect((await relay.fetch(req())).status).toBe(429);
    relay.webSocketClose(socket as any);
    expect((await Promise.all([...writes, ...controls])).every(r=>r.status===503)).toBe(true);
  });
  const statusLookup = { jsonrpc:'2.0', id:80, method:'tools/call', params:{
    name:'get_job_status', arguments:{ request_id:'recover-existing' } } };
  it('recycles an RPC-silent socket despite a positive heartbeat without replaying the lookup', async () => {
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
    const lookup = relay.fetch(req(statusLookup));
    await sent();
    const stale = socket;
    const staleId = JSON.parse(stale.frames[0]).id;
    relay.webSocketMessage(stale as any, 'ping');
    expect(stale.frames).toHaveLength(2);
    expect(stale.frames.at(-1)).toBe('pong');
    await vi.advanceTimersByTimeAsync(STATUS_WAIT_MS);
    const expired = await lookup;
    expect(expired.status).toBe(504);
    expect(expired.headers.get('X-Slingring-Request-Id')).toBe('recover-existing');
    expect(await expired.json()).toMatchObject({outcome:'unknown', request_id:'recover-existing'});
    expect(stale.closed).toBe(true);
    expect(stale.frames).toHaveLength(2);
    expect((await relay.fetch(req(statusLookup))).status).toBe(503);

    // Rehydrate with the replacement device. Neither a frame from the old
    // socket nor a stale correlation from the new one may settle its lookup.
    socket = new Socket();
    relay = new Relay(context, env);
    let settled = false;
    const next = relay.fetch(req(statusLookup)).then(value => { settled = true; return value; });
    await sent();
    const freshId = JSON.parse(socket.frames[0]).id;
    expect(freshId).not.toBe(staleId);
    relay.webSocketMessage(stale as any, JSON.stringify({type:'rpc_result',id:freshId,response:{wrong:true}}));
    result({wrong:true}, staleId);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    result({jsonrpc:'2.0',id:80,result:{structuredContent:{outcome:'submitted'}}});
    expect((await next).status).toBe(200);
    expect(socket.closed).toBe(false);
  });
  it('does not shorten a concurrent mutation or close its socket when a status lookup expires', async () => {
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
    let settled = false;
    const write = relay.fetch(req()).then(value => { settled = true; return value; });
    await sent();
    const lookup = relay.fetch(req(statusLookup));
    await sent(2);
    await vi.advanceTimersByTimeAsync(STATUS_WAIT_MS);
    expect((await lookup).status).toBe(504);
    expect(socket.closed).toBe(false);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(WAIT_MS - STATUS_WAIT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await write).status).toBe(504);
    expect(socket.closed).toBe(false);
    expect(socket.frames).toHaveLength(2);
  });
  it('does not recycle a socket that answered another RPC during a probe deadline', async () => {
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
    const silent = relay.fetch(req(statusLookup));
    await sent();
    const answered = relay.fetch(req({jsonrpc:'2.0',id:81,method:'ping'}));
    await sent(2);
    result({jsonrpc:'2.0',id:81,result:{}});
    expect((await answered).status).toBe(200);
    await vi.advanceTimersByTimeAsync(STATUS_WAIT_MS);
    expect((await silent).status).toBe(504);
    expect(socket.closed).toBe(false);
  });
  it('does not recycle or shorten a silent generic handshake', async () => {
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
    const call = relay.fetch(req({jsonrpc:'2.0',id:1,method:'initialize'}));
    await sent();
    await vi.advanceTimersByTimeAsync(STATUS_WAIT_MS);
    expect(socket.closed).toBe(false);
    result({jsonrpc:'2.0',id:1,result:{}});
    expect((await call).status).toBe(200);
  });
  it('returns an accepted device receipt immediately without waiting for job completion', async () => {
    const body = {jsonrpc:'2.0',id:7,method:'tools/call',params:{name:'new_task',arguments:{
      prompt:'PRIVATE queued fixture',request_id:'early-receipt'}}};
    const call=relay.fetch(req(body)); await sent();
    const response={jsonrpc:'2.0',id:7,result:{isError:false,structuredContent:{
      request_id:'early-receipt',accepted:true,outcome:'in_progress',recovery_tool:'get_job_status'}}};
    result(response);
    const receipt=await call;
    expect(receipt.status).toBe(200);
    expect(await receipt.json()).toEqual(response);
    expect(socket.frames).toHaveLength(1);
    // This remains compatible with old devices that wait for the final result.
    expect(WAIT_MS).toBe(240_000);
  });
  it('times out at 240 seconds without replay', async () => {
    const call = relay.fetch(req()); await sent(); vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
    // Timer was installed with real timers; use fake timers before starting another call.
    relay.webSocketError(socket as any); await call;
    socket = new Socket();
    relay = new Relay(context, env);
    const next = relay.fetch(req());
    await sent();
    await vi.advanceTimersByTimeAsync(WAIT_MS);
    expect((await next).status).toBe(504); expect(socket.frames).toHaveLength(1);
  });
  it('returns a recovery receipt on relay deadline, never inferring that the Mac did not submit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const body = { jsonrpc: '2.0', id: 7, method: 'tools/call', params: {
      name: 'send_message', arguments: { chatgpt_url: 'https://chatgpt.com/c/existing', message: 'PRIVATE', request_id: 'late-outcome' } } };
    const call = relay.fetch(req(body)); await sent();
    expect(JSON.parse(socket.frames[0]).expires_at).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(WAIT_MS);
    const response = await call;
    expect(response.status).toBe(504);
    expect(response.headers.get('X-Slingring-Request-Id')).toBe('late-outcome');
    const result = await response.json() as any;
    expect(result).toMatchObject({ request_id: 'late-outcome', outcome: 'unknown', recovery_tool: 'get_job_status' });
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
    expect(socket.frames).toHaveLength(1);
  });
  it.each(['garbage', JSON.stringify({ type: 'unknown' }), 'x'.repeat(MAX_BYTES + 1)])('rejects invalid frames', async message => {
    const call = relay.fetch(req()); await sent(); relay.webSocketMessage(socket as any, message);
    expect((await call).status).toBe(503); expect(socket.closed).toBe(true);
  });
});
