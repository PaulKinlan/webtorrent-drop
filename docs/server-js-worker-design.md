# Design Notes: Sandboxed `server.js` Worker Architecture (Issue #1)

> Status: **Exploration / design notes only** — not implemented, per Issue #1 ("exploration only, do
> not build yet").

## Problem Statement

Today `webtorrent-drop` (`unhosted.dev`) serves **static files** out of the Cache API via a service
worker on `<infohash>.unhosted.dev`, with a strict CSP (`connect-src 'self' wss://tracker...`).
Issue #1 explores allowing a dropped folder containing a `server.js` alongside `index.html` to
handle dynamic HTTP requests client-side inside a Web Worker.

## Core Security Boundaries Required Before Implementation

1. **Cross-Origin Isolation (Not Just a Same-Origin Worker)**
   - A plain `new Worker(...)` on `<infohash>.unhosted.dev` shares origin storage (`caches`,
     `indexedDB`, `localStorage`) with the bootstrap shell and reseed runtime.
   - Untrusted `server.js` must execute inside an **opaque-origin sandboxed `<iframe>`**
     (`sandbox="allow-scripts"`, **without** `allow-same-origin`) that spawns its own Worker,
     communicating with the parent/SW exclusively via structured `MessageChannel` request/response
     serialization (`{ method, url, headers, body }` → `{ status, headers, body }`).

2. **Deny-By-Default Network Posture**
   - Enforce
     `Content-Security-Policy: default-src 'none'; script-src 'self' blob:; connect-src 'none'` on
     the worker/sandbox document so `fetch()`, `WebSocket`, `EventSource`, and `XMLHttpRequest`
     cannot exfiltrate data, scan private networks (SSRF), or abuse viewer tabs as a botnet.
   - Any future "network relay" must be an **explicit, opt-in, host-mediated capability** over
     `MessageChannel` (allowlisted origins, rate limits, response size caps, user consent prompt) —
     never raw ambient network access.

3. **Resource Budgets & Lifecycle Teardown**
   - Enforce per-request execution timeouts (terminate and respawn runaway workers after e.g. `2s`
     CPU/wall time).
   - Cap request/response payload sizes and active concurrency per site.
   - Terminate the sandbox iframe and worker immediately on tab unload or navigation away.

4. **Prerequisite Product Milestones**
   - Verify the static registry gate (`/_register`), blocklist takedowns (`/_admin`), and
     connection/activity log (`/_site`) under real browser traffic before expanding the threat model
     to untrusted server-side execution.
