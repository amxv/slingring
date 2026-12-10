---
title: Connect a remote assistant
description: Let a remote assistant start chats and send follow-up messages.
order: 4
category: Guides
---

Remote access lets an always-on assistant or other remote agent delegate a task to ChatGPT through your Mac, then steer that conversation with follow-ups. The MCP tools return a link when the new turn starts, not the generated answer.

## When remote access is already configured

Open **Configure → Enable Remote Access**. The menu should say **Remote: Connected**.

Then choose **Configure → Copy Remote MCP URL**, or run `slingring remote url | pbcopy`. The URL looks like `https://YOUR_RELAY/mcp`.

Add it to your assistant as a remote MCP server with **OAuth** authentication, leaving any client ID and secret empty:

- **ChatGPT:** Plugins → Add → Add custom MCP server, Authentication **OAuth**.
- **Claude:** Customize → Connectors → Add custom connector, then **Connect**.
- **Claude Code:** `claude mcp add --transport http slingring https://YOUR_RELAY/mcp`, then `/mcp` to sign in.

The assistant opens your keymaster sign-in page. Sign in with your passkey, check the page names the assistant and Slingring, and approve. The URL holds no secret; only approved assistants can submit prompts through your account. Revoke one any time from keymaster's connections page.

## What to ask your assistant

Ask it to use `new_task` with your prompt and, optionally, a reasoning level. For example: “Start a ChatGPT chat to review this plan using High reasoning, then give me the link.”

`new_task` accepts `prompt`, optional `reasoning_effort`, and optional `request_id`. Leave effort out, or leave it blank, to use the default configured on your Mac. Choose a fresh unique `request_id` before a new-task or follow-up call that may outlast your MCP client's timeout. IDs are 1..128 ASCII letters, digits, underscore, hyphen, or colon.

To continue that chat, ask the assistant to call `send_message` with `chatgpt_url`, `message`, optionally `reasoning_effort`, and a fresh `request_id`. Use the exact `https://chatgpt.com/c/...` link without a query or fragment. Other routes are unsupported. The follow-up opens that URL directly, skips the model picker when effort is omitted, waits for the voice button with no stop control, and sends once when ready. Explicit effort changes are best-effort; a missing picker is not a reason to block the message. Its confirmed result contains the same link after fresh activity starts; it does not wait for or retrieve the completed answer.

All tools reject extra fields. Live effort enums reflect Configure → Subscription: Plus allows Instant, Medium, and High; Pro also allows Extra High and Pro. Explicit tier-unavailable effort is rejected before submission. Messages are limited to 128 KiB. Local file paths and images are not exposed through MCP. Readiness uses the existing startup timeout; a busy chat can delay other queued requests.

### Pause a response

Call `pause_task` with exactly one argument, `chatgpt_url`. Do not include `request_id` or message text. It uses the same serial queue without sending a message or extracting answers. A confirmed pause reports `pause_status: stopped` after clicking Stop, or `already_idle` when observing an idle turn. Stable evidence must be latest-turn completion controls (`evidence: completion_controls`) or its dedicated exact “Stopped thinking” UI status with adjacent Dictate/Start Voice controls and no Stop/active signals (`evidence: stopped_thinking`). These are UI predicates, not response-body reads. Missing Stop/voice controls alone are insufficient; cancellation without either positive indicator remains uncertain, even if there is no response/footer.

A pending pause receipt includes a generated recovery ID after the same five-second post-admission window. Use `get_job_status` with that ID, never another pause call to poll. If a timeout prevents receipt of the ID, inspect the Mac's journal or the conversation rather than assuming nothing happened.

### If the task is still starting

The Mac waits up to five seconds after accepting an MCP request for a confirmed result or failure. If it needs longer, the call returns a receipt containing `request_id`, `job_id`, `accepted: true`, `outcome: in_progress`, the current job phase, and `recovery_tool: get_job_status`. The accepted task continues in the Mac's queue. **Acceptance does not mean a message was submitted.**

Ask the assistant to query `get_job_status` with that ID until the outcome is terminal. Never repeat a write call to poll. Open the returned conversation URL after `submitted`. This keeps browser startup and busy conversations from consuming the calling client's entire timeout.

### If your agent times out before getting a receipt

The Mac may **keep working after the calling agent stops waiting**. A caller's timeout does not establish that the message failed or was sent. Instead of resubmitting, use the read-only `get_job_status` tool with the exact `request_id` you chose before the call:

```json
{"name":"get_job_status","arguments":{"request_id":"review-20261103-001"}}
```

The result distinguishes `in_progress`, `submitted`, `not_submitted`, `uncertain`, and `unknown` (missing/evicted record). Only `not_submitted` confirms nothing was sent; a missing record is **not** proof of failure. For a terminal failure, consult the recorded phase/error and the Mac's private `events.log`. Locally, run `slingring jobs --request-id review-20261103-001 --json`. Never repeat a message merely because a call timed out.

The **local CLI** still waits for a confirmed start and has a default 180-second browser-start budget, excluding local queue waiting. MCP uses the five-second receipt window after admission. The relay retains a 240-second HTTP safety limit and the Mac a 230-second remote job deadline, including queue wait, for compatibility with earlier installed versions; the configured browser budget may be shorter. Client and network timeouts remain outside Slingring's control. Accepted MCP tasks are not canceled when a caller disconnects. Their payload stays in memory and is never replayed after a daemon crash. See [CLI and MCP reference](/docs/command-reference) for details.

## Keep your Mac available

Your Mac must be awake, logged in, online, and signed into ChatGPT in the chosen Chrome profile. Enable **Configure → Start Service at Login** for automatic startup after login. The menu bar app can be closed without disabling the service.

To pause access, choose **Stop Service**. To disable only remote access, use **Configure → Disable Remote Access**.

## First-time remote setup

Remote access requires a relay in your own Cloudflare account; it is not a shared hosted service. Local CLI use does not require one. The one-time deployment and credential steps are in [Relay setup](/docs/reference/relay). After provisioning, normal use is just the menu and the connection URL.
