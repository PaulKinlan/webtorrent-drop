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
5. **Serve natively & reseed**: On reload, `sw.js` serves every page and asset directly from the Cache API at real URLs — no iframe wrapper, working navigation and deep links. The Service Worker enforces a strict same-origin Content Security Policy on hosted content (restricting `connect-src` to `'self'` plus the WebTorrent `wss://` trackers so hosted pages cannot exfiltrate data) and injects `reseed.js` into HTML responses so visitors' open tabs keep feeding the swarm.

## Architecture

Powered by **Cloudflare Workers**, **Cloudflare D1**, and **Workers Static Assets** (`wrangler.jsonc`):

- **Edge Worker (`src/worker.ts`, `src/infohash.ts`)**: Runs ahead of static assets (`run_worker_first: true`) to route apex vs. wildcard infohash subdomains, enforce path-traversal checks, apply `Service-Worker-Allowed: /` and `Reporting-Endpoints` / `Content-Security-Policy-Report-Only` headers, gate site requests against D1, and serve `./static` via `env.ASSETS`.
- **Cloudflare D1 (`DB` → `webtorrent-drop-db`, `migrations/0001_init.sql`)**:
  - `sites` — Registry gate for active infohashes, owner key SHA-256 hashes, and validated site metadata (14-day TTL).
  - `blocked_sites` — Persistent takedown blocklist enforced on every site request (no expiry).
  - `events` — Batched client telemetry beacons and browser Reporting API / CSP reports (14-day TTL).
  - `admin_sessions` — Server-side sessions for the `/_admin` console (12-hour TTL).
  - Expired rows across `sites`, `events`, and `admin_sessions` are pruned opportunistically via `ctx.waitUntil(...)`.
- **Browser Runtime (`static/`)**: Drop page + examples gallery + inline IDE (`index.html`, `app.js`, `ide.js`), P2P bootstrap shell (`viewer.html`, `viewer.js`), Cache API Service Worker (`sw.js`), automatic visitor reseeder (`reseed.js`), shared helpers (`common.js`), telemetry batcher (`telemetry.js`), and vendored WebTorrent v2 ESM bundle (`vendor/`).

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
- **WebRTC `wss://` signalling trackers**, so browser peers can exchange SDP offers and discover each other. This currently uses WebTorrent's public default trackers (`wss://tracker.openwebtorrent.com`, `wss://tracker.webtorrent.dev`, `wss://tracker.btorrent.xyz`), which are community-run and occasionally flaky. Self-hosting a WebSocket tracker (e.g., via Cloudflare Durable Objects) is the biggest available reliability upgrade.

## Endpoints

| Method & Path | Purpose |
| --- | --- |
| `GET /` | Drop page, example sites gallery, and inline live IDE. |
| `GET /<infohash>` or `https://<infohash>.unhosted.dev/*` | Registry- and blocklist-gated viewer bootstrap (`200`, `404` if unregistered/expired, `451` if blocked). |
| `GET /sw.js` | Root-scoped Service Worker (`Service-Worker-Allowed: /`). |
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

- Node.js 20+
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
- **Public trackers can be flaky.** Cold swarms or tracker outages increase time-to-first-paint compared to a CDN.
- **Mobile browsers suspend background tabs aggressively**, making them unreliable long-lived seeders.

## Project Layout

```text
src/
├── worker.ts                  # Cloudflare Worker entrypoint, routing, headers, /api/health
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
├── common.js                  # Trackers, MIME map, infohash parsing, share URLs
├── telemetry.js               # Client beacon batcher
├── examples/                  # Starter example sites (hello, paint, snake)
└── vendor/                    # Vendored WebTorrent v2 ESM bundle
test/
├── worker.test.ts             # Vitest suite covering routing, D1 registry/blocklist, telemetry, admin
└── helpers/test-env.ts        # In-memory D1 & Assets harness for Worker tests
wrangler.jsonc                 # Cloudflare Workers, D1, Static Assets, and wildcard routes config
package.json                   # Scripts and devDependencies
tsconfig.json                  # TypeScript configuration
vitest.config.ts               # Vitest configuration
```

## License

MIT — see [LICENSE](LICENSE).
