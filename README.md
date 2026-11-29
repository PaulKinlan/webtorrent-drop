# webtorrent-drop

Drop a folder in your browser. It becomes a website, seeded straight from your tab over [WebTorrent](https://webtorrent.io) (WebRTC). You get a link — live at **[https://unhosted.dev](https://unhosted.dev)** with origin-isolated per-site subdomains at **`https://<infohash>.unhosted.dev/`**.

**Nothing is uploaded.** The Cloudflare Worker never sees, stores, or serves your files; it only serves the static bootstrap app and manages site registration, takedowns, and coarse telemetry in Cloudflare D1.

The site lives while someone is seeding it. Close the last tab and it is gone — ephemeral by design.

## How it works

1. **Seed from your browser**: Drop a folder on `https://unhosted.dev` (or launch a template from the gallery / inline IDE). The browser builds a WebTorrent swarm (`client.seed`), registers the infohash, site shape metadata, and SHA-256 hash of a per-site owner key via `POST /_register`, and starts seeding over WebRTC.
2. **Share the link**: You get an origin-isolated URL (`https://<infohash>.unhosted.dev/`) on custom wildcard domains, or a path-mode URL (`/<infohash>`) on non-wildcard hosts such as `localhost` or `*.workers.dev`.
3. **Bootstrap at the edge**: When a visitor opens the link, the **Cloudflare Worker** (`src/worker.ts`) checks **Cloudflare D1**:
   - Blocked infohashes return `451 Unavailable For Legal Reasons`.
   - Unregistered or expired (>14 days) infohashes return `404` ("Nothing is hosted at this address").
   - Valid registered infohashes receive `viewer.html` from **Cloudflare Static Assets** (`env.ASSETS`).
4. **Download & cache in the browser**: `viewer.js` registers the root-scoped Service Worker (`static/sw.js`, served with `Service-Worker-Allowed: /`), downloads the torrent files over WebRTC, writes every file into the browser Cache API (`wtd-site-<infohash>`) at its real path (common root folder stripped) with proper MIME types and a `/__wtd/manifest` file, and reloads.
5. **Serve natively & reseed**: On reload, `sw.js` serves every page and asset directly from the Cache API at real URLs — no iframe wrapper, working navigation and deep links. The Service Worker enforces a strict same-origin Content Security Policy on hosted content (restricting `connect-src` to `'self'`, the site's own `wss://<host>` tracker origin, and the public WebTorrent `wss://` trackers so hosted pages cannot exfiltrate data) and injects `reseed.js` into HTML responses so visitors' open tabs keep feeding the swarm.

Peers find each other through the **built-in WebSocket tracker** at `wss://<host>/_tracker/<infohash>` (a Cloudflare Durable Object per swarm), tried first by every seeder, viewer, and reseeder, with the public WebTorrent trackers as fallback. See [Built-in tracker](#built-in-webtorrent-tracker-_tracker).

## Architecture

Powered by **Cloudflare Workers**, **Cloudflare D1**, and **Workers Static Assets** (`wrangler.jsonc`):

- **Edge Worker (`src/worker.ts`, `src/infohash.ts`)**: Runs ahead of static assets (`run_worker_first: true`) to route apex vs. wildcard infohash subdomains, enforce path-traversal checks, apply `Service-Worker-Allowed: /` and `Reporting-Endpoints` / `Content-Security-Policy-Report-Only` headers, gate site requests against D1, and serve `./static` via `env.ASSETS`.
- **Cloudflare D1 (`DB` → `webtorrent-drop-db`, `migrations/0001_init.sql`)**:
  - `sites` — Registry gate for active infohashes, owner key SHA-256 hashes, and validated site metadata (14-day TTL).
  - `blocked_sites` — Persistent takedown blocklist enforced on every site request (no expiry).
  - `events` — Batched client telemetry beacons and browser Reporting API / CSP reports (14-day TTL).
  - `admin_sessions` — Server-side sessions for the `/_admin` console (12-hour TTL).
  - Expired rows across `sites`, `events`, and `admin_sessions` are pruned opportunistically via `ctx.waitUntil(...)`.
- **WebTorrent tracker Durable Object (`TRACKER` → `WebTorrentTracker`, `src/tracker.ts`, `src/tracker-protocol.ts`)**: Built-in WebSocket signalling tracker at `/_tracker/<infohash>`, one SQLite-backed, hibernating Durable Object per swarm. See below.
- **Browser Runtime (`static/`)**: Drop page + examples gallery + inline IDE (`index.html`, `app.js`, `ide.js`), live seed-health HUD (`hud.js`), Screen Wake Lock toggle (`wakelock.js`), zero-dependency QR encoder (`qr.js`), P2P bootstrap shell (`viewer.html`, `viewer.js`), Cache API Service Worker (`sw.js`), automatic visitor reseeder (`reseed.js`), shared helpers (`common.js`), telemetry batcher (`telemetry.js`), and vendored WebTorrent v2 ESM bundle (`vendor/`).

### Built-in WebTorrent tracker (`/_tracker`)

Browser peers cannot find each other without a signalling channel: WebRTC needs SDP offers and answers swapped out of band before any data flows. Rather than depending only on community `wss://` trackers, the Worker ships its own.

```mermaid
sequenceDiagram
    participant S as Seeder tab (unhosted.dev)
    participant W as Worker /_tracker/<infohash>
    participant DO as WebTorrentTracker DO (named by hex infohash)
    participant V as Visitor tab (<infohash>.unhosted.dev)
    S->>W: WebSocket upgrade
    W->>DO: getByName(infohash).fetch() (Origin + takedown checks first)
    DO-->>S: 101, ctx.acceptWebSocket (hibernatable)
    S->>DO: announce {info_hash, peer_id, left: 0, offers}
    DO-->>S: {interval, complete, incomplete}
    V->>DO: announce {offers: [SDP offer]}
    DO-->>S: relayed offer {offer, offer_id, peer_id}
    S->>DO: announce {answer, to_peer_id, offer_id}
    DO-->>V: relayed answer
    V-->>S: WebRTC data channel (files flow peer-to-peer)
```

- **Wire protocol**: exactly the JSON framing of `bittorrent-tracker`'s WebSocket server, which the vendored WebTorrent v2 client speaks: `action: "announce" | "scrape"`, 20-byte *binary-string* `info_hash` / `peer_id` / `offer_id` / `to_peer_id` (echoed byte-for-byte, since the client drops responses whose `info_hash` differs), `numwant`, `offers[{offer, offer_id}]`, `answer`, and responses with `interval` (120 s), `complete`, `incomplete`, plus scrape `files{complete, incomplete, downloaded}`.
- **Sharding**: one Durable Object per swarm, named by the 40-char hex infohash (32-char base32 hashes are normalized to hex). Every origin (apex drop page, `<infohash>.` subdomains, path mode) lands in the same room. A socket may only announce the room's infohash. Bare `/_tracker` on an `<infohash>.` origin uses the host's infohash.
- **Hibernation**: sockets are accepted with `ctx.acceptWebSocket()` and handled in `webSocketMessage` / `webSocketClose` / `webSocketError`, so idle swarms cost no duration. The room hash and each announced peer live in the socket's `serializeAttachment()`, so state survives eviction. The lifetime `downloaded` count is stored in the object's SQLite storage (`new_sqlite_classes` migration `v1`).
- **Defenses**: 64 KiB frame cap (closes with `1009`), at most 10 offers relayed per announce, 16 KiB SDP cap, 2,000 peers per room, malformed JSON or unknown actions get a `failure reason` and close with `1008`, invalid fields get a `failure reason` and the socket stays open, a `peer_id` cannot change mid-connection, answers are only accepted from announced peers, and a reconnecting `peer_id` replaces its stale socket. Peers are removed on `stopped`, close, error, failed relay, or 6 minutes of silence. Browser `Origin` must be the apex or one of its subdomains (`403` otherwise), and taken-down infohashes get `451` here too.
- **Client side**: `common.js` exposes `ownTrackerUrl()` / `trackersFor()` (own tracker first, public trackers as fallback). `viewer.js` and `reseed.js` pass `trackersFor(hash)`. On the drop page the infohash is only known after hashing, so `addOwnTracker()` prepends the tracker on WebTorrent's `infoHash` event, which fires before discovery starts.

### Seed health HUD, Keep Tab Awake & QR share

- **Live HUD** (`static/hud.js`): while seeding, the drop page shows connected peers, bytes uploaded, upload rate, tracker reachability (built-in connected / public-only fallback / connecting / unreachable, from the tracker client's `update` events), and the swarm size reported by the tracker.
- **Keep this tab awake** (`static/wakelock.js`): an opt-in switch using the Screen Wake Lock API (`navigator.wakeLock.request("screen")`), so the screen does not sleep and pause the tab. Browsers drop the lock when the tab is hidden, so it is re-acquired on `visibilitychange`. It is hidden where the API does not exist, and turns itself off with a note if the browser refuses.
- **QR share** (`static/qr.js`): a **QR** button next to **Copy** opens a modal `<dialog>` with the share URL as a QR code. The encoder is pure, zero-dependency JavaScript (byte mode, versions 1–40, Reed–Solomon ECC, all 8 masks), and the SVG is built with DOM APIs, with no CDN and no external image. `showModal()` traps focus, Esc and click-outside close it, and focus returns to the QR button.

### Wildcard Routing & Addressing

| Form | When | Notes |
| --- | --- | --- |
| `https://<infohash>.unhosted.dev/` | Custom domain with wildcard route (`*.unhosted.dev/*`) | Primary mode. 40-char hex (or 32-char base32) infohashes are valid DNS labels, giving every hosted site its own origin for cookies, storage, and XSS isolation. |
| `https://<host>/<infohash>` | `localhost`, IP addresses, `*.workers.dev`, `*.pages.dev` | Automatic path-mode fallback where arbitrary wildcard subdomains are unavailable. |

In `wrangler.jsonc`, the apex domain is attached via `{ "pattern": "unhosted.dev", "custom_domain": true }` and wildcard subdomains via `{ "pattern": "*.unhosted.dev/*", "zone_name": "unhosted.dev" }`.

### What "no backend" honestly means

Not "no server": a visitor must receive a bootstrap document over HTTPS before any JavaScript can run. What is true is that **no backend touches your files** — there is no upload and no per-site file storage.

Two always-on pieces remain:

- **This Cloudflare Worker**, which serves the fixed static app and stores only small metadata/telemetry/takedown rows in D1.
- **WebRTC `wss://` signalling**, so browser peers can exchange SDP offers and discover each other. The built-in Durable Object tracker (`/_tracker/<infohash>`) handles this first. WebTorrent's public default trackers (`wss://tracker.openwebtorrent.com`, `wss://tracker.webtorrent.dev`, `wss://tracker.btorrent.xyz`) are also announced to as a community-run fallback.

## Endpoints

| Method & Path | Purpose |
| --- | --- |
| `GET /` | Drop page, example sites gallery, and inline live IDE. |
| `GET /<infohash>` or `https://<infohash>.unhosted.dev/*` | Registry- and blocklist-gated viewer bootstrap (`200`, `404` if unregistered/expired, `451` if blocked). |
| `GET /sw.js` | Root-scoped Service Worker (`Service-Worker-Allowed: /`). |
| `GET /_tracker/<infohash>` (WebSocket) | Built-in WebTorrent tracker Durable Object for that swarm (`101`; `426` without `Upgrade: websocket`, `400` bad/missing infohash, `403` foreign `Origin`, `451` taken down). Bare `/_tracker` works on `<infohash>.` origins. |
| `GET /api/health` | Healthcheck verifying D1 connectivity (`200` `{ ok: true, service, db, timestamp }` or `503`). |
| `POST /_register` | Registers an infohash at seed time (requires `index.html`, ≤2,000 files, ≤500 MB, allowlisted static web extensions; 14-day TTL; first-writer-wins while active). |
| `GET /_site?hash=<infohash>&key=<ownerKey>[&format=json]` | Per-site owner activity log authenticated by constant-time SHA-256 verification of the owner key. |
| `POST /_beacon` | Ingests batched client lifecycle, timing, and error events (`navigator.sendBeacon` from `static/telemetry.js`). |
| `POST /_report` | Ingests browser Reporting API and `Content-Security-Policy-Report-Only` violation reports. |
| `GET /_admin` & `POST /_admin` | Token-gated admin console for paginated/filterable telemetry (`?kind=beacon\|report`, `&event=...`, `&hash=...`, `&page=...`, `&limit=...`, `&format=json`) and takedown blocklist actions (`block` / `unblock`). |

### Admin Authentication & Telemetry Privacy

- **Secrets**: Configure `ADMIN_TOKEN` (or legacy `REPORT_ADMIN_TOKEN`) via `wrangler secret put ADMIN_TOKEN`. If unset, `/_admin` returns `503`.
- **Auth methods**: HTML login form issuing a 12-hour `__Host-wtd_admin` `HttpOnly; Secure; SameSite=Strict` cookie session, or API requests using `x-admin-token: <token>` or `Authorization: Bearer <token>` (compared in constant time).
- **Data hygiene**: Client IPs are read from `CF-Connecting-IP` (falling back to `X-Forwarded-For` / `X-Real-IP`) and truncated at the edge to `/16` (IPv4) or `/48` (IPv6) before writing to D1. Referer query strings are stripped, payloads are capped at 32 KiB, and diagnostic shape is stored rather than user files.

## Local Development, Testing & Deployment

### Prerequisites

- Node.js 22.5+ (the test harness uses `node:sqlite`)
- Cloudflare account & Wrangler authentication (`npx wrangler login`) for remote migrations and deployment

### Setup & Local Development

```bash
npm install
npm run db:migrate:local   # Initialize the local D1 database schema
npm run dev                # Start Wrangler dev server (http://localhost:8787)
```

Service workers require a secure context (`localhost` or HTTPS). To test `/_admin` locally, create a `.dev.vars` file (gitignored):

```dotenv
ADMIN_TOKEN=local-dev-secret
```

### Typecheck & Tests

```bash
npm run typecheck          # TypeScript check (src/ and test/)
npm test                   # Run Vitest unit & integration test suite
npm run cf-typegen         # Regenerate worker-configuration.d.ts from wrangler.jsonc
```

Tests run in Node: `cloudflare:workers` is aliased to a tiny stub (`test/helpers/cloudflare-workers-stub.ts`), and the tracker is covered at three levels: the pure protocol state machine (`TrackerRoom`), the Durable Object's hibernation handlers against a fake `DurableObjectState` (including a simulated wake), and the Worker's `/_tracker` routing.

To smoke-test the real tracker over WebSockets against `wrangler dev`:

```bash
npx wrangler dev --port 8799 --ip 127.0.0.1
npm run smoke:tracker -- ws://127.0.0.1:8799   # announce, offer/answer relay, scrape, cleanup
```

### Deploy to Cloudflare Workers

```bash
npm run db:migrate:remote        # Apply D1 migrations to webtorrent-drop-db
npx wrangler secret put ADMIN_TOKEN
npx wrangler deploy --dry-run    # Verify Worker bundle and static assets
npm run deploy                   # Deploy to unhosted.dev & *.unhosted.dev
```

## Known Limits

- **Browser seeding dies with the tab.** There is no background seeding; if the last seeder closes their tab, the site disappears until someone re-seeds it.
- **Browser peers are WebRTC-only.** Standard TCP/UDP BitTorrent clients cannot serve browser visitors directly.
- **Signalling still needs a tracker.** The built-in `/_tracker` removes the dependency on community trackers, but cold swarms still add time-to-first-paint compared to a CDN.
- **Mobile browsers suspend background tabs aggressively**, making them unreliable long-lived seeders. "Keep this tab awake" helps while the tab is in the foreground, but no API keeps a hidden tab seeding.

## Project Layout

```text
src/
├── worker.ts                  # Cloudflare Worker entrypoint, routing, headers, /api/health, /_tracker
├── tracker.ts                 # WebTorrentTracker Durable Object (WebSocket Hibernation API)
├── tracker-protocol.ts        # Runtime-agnostic WebTorrent tracker protocol state machine
├── telemetry.ts               # D1-backed registry gate, blocklist, beacons/reports, /_site, /_admin
└── infohash.ts                # Infohash parsing, HTML escaping, path traversal guard
migrations/
└── 0001_init.sql              # Cloudflare D1 schema (sites, blocked_sites, events, admin_sessions)
static/
├── index.html                 # Drop page, examples gallery, inline IDE
├── app.js                     # Folder drop -> WebTorrent seed -> /_register
├── ide.js                     # In-browser multi-file site editor
├── viewer.html                # Bootstrap shell served at <infohash>.unhosted.dev or /<infohash>
├── viewer.js                  # Register SW -> fetch torrent -> populate Cache API -> reload
├── sw.js                      # Cache-backed Service Worker with strict hosted-site CSP & reseed injection
├── reseed.js                  # Re-seeds cached site files from visitor tabs
├── common.js                  # Trackers (own /_tracker first), MIME map, infohash parsing, share URLs
├── hud.js                     # Live seed-health HUD (peers, tracker status, upload, swarm)
├── wakelock.js                # Opt-in Screen Wake Lock with visibilitychange re-acquire
├── qr.js                      # Zero-dependency QR Code encoder (SVG output)
├── telemetry.js               # Client beacon batcher
├── examples/                  # Starter example sites (hello, paint, snake)
└── vendor/                    # Vendored WebTorrent v2 ESM bundle
test/
├── worker.test.ts             # Vitest suite covering routing, D1 registry/blocklist, telemetry, admin
├── tracker.test.ts            # Tracker protocol, Durable Object handlers, /_tracker routing
├── frontend.test.ts           # Own-tracker URLs, HUD, wake lock, CSP and page wiring
├── qr.test.ts                 # QR encoder (capacities, patterns, format/version info, RS ECC)
├── common.test.ts             # Shared browser helpers
└── helpers/                   # In-memory D1 & Assets harness, cloudflare:workers stub
scripts/
└── tracker-smoke.mjs          # Live WebSocket smoke test against wrangler dev
wrangler.jsonc                 # Cloudflare Workers, D1, Durable Objects, Static Assets, and routes config
package.json                   # Scripts and devDependencies
tsconfig.json                  # TypeScript configuration
vitest.config.ts               # Vitest configuration
```

## License

MIT — see [LICENSE](LICENSE).
