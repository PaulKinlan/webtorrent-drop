import { escapeHtml, infoHashFromHost, infoHashFromPath, safeStaticPath } from "./infohash";
import { handleTelemetry, isBlocked, isRegistered } from "./telemetry";
import { TRACKER_ROOM_HEADER } from "./tracker";
import { normalizeInfoHash } from "./tracker-protocol";

export { WebTorrentTracker } from "./tracker";

// webtorrent-drop — an ephemeral, peer-to-peer static site host on Cloudflare Workers.
//
// Drop a folder in the browser. It is turned into a torrent, seeded from your tab over
// WebTorrent, and you get a link. A visitor opening that link gets a bootstrap page from
// this Worker, which registers a service worker and pulls the site out of the swarm. This
// Worker never sees, stores, or serves the dropped files.

const COMMON_HTML_HEADERS: Record<string, string> = {
  "reporting-endpoints": 'default="/_report"',
  "content-security-policy-report-only":
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; " +
    "script-src 'self'; connect-src 'self' wss: https:; frame-src 'self' blob:; " +
    "object-src 'none'; base-uri 'none'; report-to default; report-uri /_report",
  "x-content-type-options": "nosniff",
};

const INDEX_HTML_HEADERS: Record<string, string> = {
  ...COMMON_HTML_HEADERS,
  "referrer-policy": "strict-origin-when-cross-origin",
};

const VIEWER_HTML_HEADERS: Record<string, string> = {
  ...COMMON_HTML_HEADERS,
  "referrer-policy": "same-origin",
};

const STATIC_ASSETS = new Set([
  "/styles.css",
  "/app.js",
  "/viewer.js",
  "/reseed.js",
  "/common.js",
  "/telemetry.js",
  "/ide.js",
  "/hud.js",
  "/qr.js",
  "/wakelock.js",
  "/favicon.svg",
]);

function homeHref(url: URL, hostHash: string | null): string {
  if (!hostHash) return `${url.origin}/`;
  const parts = url.hostname.split(".");
  parts.shift();
  const apex = parts.join(".");
  if (!apex) return `${url.origin}/`;
  const port = url.port ? `:${url.port}` : "";
  return `${url.protocol}//${apex}${port}/`;
}

function noticePage(opts: {
  status: 404 | 451;
  title: string;
  heading: string;
  bodyHtml: string;
  hash: string;
}): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(opts.title)}</title>
<style>
  :root { color-scheme: dark light; }
  body {
    font: 1rem/1.6 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    background: #0f1115;
    color: #e6e9ef;
    display: grid;
    place-items: center;
    min-height: 100dvh;
    margin: 0;
    padding: 1.5rem;
  }
  main {
    max-width: 34rem;
    text-align: center;
    background: #161a20;
    border: 1px solid #28303d;
    border-radius: 14px;
    padding: 1.75rem 1.5rem;
  }
  h1 { font-size: 1.2rem; margin: 0 0 0.75rem; }
  p { margin: 0.65rem 0; color: #c7d0dd; }
  code {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 0.85rem;
    color: #9fb0c7;
    word-break: break-all;
    background: #0f1115;
    padding: 0.25rem 0.5rem;
    border-radius: 6px;
    display: inline-block;
  }
  a { color: #7cb2ff; font-weight: 600; }
  a:focus-visible { outline: 2px solid #7cb2ff; outline-offset: 2px; border-radius: 3px; }
</style></head><body><main>
  <h1>${escapeHtml(opts.heading)}</h1>
  ${opts.bodyHtml}
  <p><code>${escapeHtml(opts.hash)}</code></p>
</main></body></html>`;

  return new Response(html, {
    status: opts.status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    },
  });
}

function blockedResponse(hash: string, url: URL, hostHash: string | null): Response {
  const home = escapeHtml(homeHref(url, hostHash));
  return noticePage({
    status: 451,
    title: "unavailable · unhosted.dev",
    heading: "This site has been taken down",
    bodyHtml: `<p>The content at this address was removed from this gateway for violating its terms. It is no longer served here.</p>
<p><a href="${home}">Return to drop page</a></p>`,
    hash,
  });
}

function notHostedResponse(hash: string, url: URL, hostHash: string | null): Response {
  const home = escapeHtml(homeHref(url, hostHash));
  return noticePage({
    status: 404,
    title: "not hosted here · unhosted.dev",
    heading: "Nothing is hosted at this address",
    bodyHtml: `<p>This gateway only serves sites created through its own drop page. This infohash is not registered here. To share a site, drop a folder at <a href="${home}">the drop page</a>.</p>`,
    hash,
  });
}

function notFound(): Response {
  return new Response("Not found", {
    status: 404,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "x-content-type-options": "nosniff",
    },
  });
}

async function serveAsset(
  assets: Fetcher,
  request: Request,
  assetPath: string,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  const assetUrl = new URL(assetPath, request.url);
  const assetRequest = new Request(assetUrl.toString(), {
    method: request.method === "HEAD" ? "HEAD" : "GET",
    headers: request.headers,
  });
  const res = await assets.fetch(assetRequest);
  if (res.status === 404) {
    return notFound();
  }
  const headers = new Headers(res.headers);
  headers.set("cache-control", "no-cache");
  headers.set("x-content-type-options", "nosniff");
  for (const [k, v] of Object.entries(extraHeaders)) {
    headers.set(k, v);
  }
  return new Response(request.method === "HEAD" ? null : res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

async function gateInfoHash(
  env: Env,
  hash: string,
  request: Request,
  url: URL,
  hostHash: string | null,
): Promise<Response> {
  if (await isBlocked(env.DB, hash)) {
    return blockedResponse(hash, url, hostHash);
  }
  if (!(await isRegistered(env.DB, hash))) {
    return notHostedResponse(hash, url, hostHash);
  }
  return serveAsset(env.ASSETS, request, "/viewer.html", VIEWER_HTML_HEADERS);
}

/** Strip a leading `<infohash>.` label so apex and per-site origins share one site identity. */
function apexHostname(hostname: string): string {
  const parts = hostname.toLowerCase().split(".");
  if (parts.length > 1 && infoHashFromHost(parts[0])) parts.shift();
  return parts.join(".");
}

/**
 * Browsers always send Origin on a WebSocket handshake. Only our own pages (the apex drop page
 * and `<infohash>.` site origins) may use the tracker, so third-party sites cannot freeload on
 * it. Non-browser clients send no Origin; they could forge one anyway, so we let them through.
 */
function trackerOriginAllowed(request: Request, url: URL): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  let originHost: string;
  try {
    originHost = new URL(origin).hostname.toLowerCase();
  } catch {
    return false;
  }
  const apex = apexHostname(url.hostname);
  return originHost === apex || originHost.endsWith(`.${apex}`);
}

function trackerError(status: number, error: string, extra: Record<string, string> = {}): Response {
  return Response.json({ error }, { status, headers: { "cache-control": "no-store", ...extra } });
}

/**
 * `GET /_tracker/<infohash>` (or `/_tracker` on an `<infohash>.` origin) with
 * `Upgrade: websocket` → the WebTorrent tracker Durable Object for that swarm.
 */
async function handleTracker(
  request: Request,
  env: Env,
  url: URL,
  hostHash: string | null,
): Promise<Response> {
  const rest = url.pathname.slice("/_tracker".length).replace(/^\/+|\/+$/g, "");
  if (rest.includes("/")) return trackerError(404, "Not found");
  const rawHash = rest || hostHash;
  if (!rawHash) {
    return trackerError(400, "Tracker room required: connect to /_tracker/<infohash>");
  }
  const room = normalizeInfoHash(rawHash);
  if (!room) return trackerError(400, "Invalid infohash");

  if (request.method !== "GET" || request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    return trackerError(426, "This is a WebTorrent WebSocket tracker; connect with wss://", {
      upgrade: "websocket",
    });
  }
  if (!trackerOriginAllowed(request, url)) return trackerError(403, "Origin not allowed");

  // Taken-down sites lose signalling too, not just their bootstrap page.
  if ((await isBlocked(env.DB, room)) || (rawHash !== room && (await isBlocked(env.DB, rawHash)))) {
    return trackerError(451, "This site has been taken down");
  }

  const headers = new Headers(request.headers);
  headers.set(TRACKER_ROOM_HEADER, room);
  const stub = env.TRACKER.getByName(room);
  return stub.fetch(new Request(url.toString(), { method: "GET", headers }));
}

async function handleRequest(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const host = request.headers.get("host") ?? url.hostname;
  const hostHash = infoHashFromHost(host);

  if (path === "/_tracker" || path.startsWith("/_tracker/")) {
    return handleTracker(request, env, url, hostHash);
  }

  if (path === "/api/health" && (request.method === "GET" || request.method === "HEAD")) {
    try {
      await env.DB.prepare("SELECT 1 AS ok").first();
      return Response.json(
        {
          ok: true,
          service: "webtorrent-drop",
          db: "ok",
          timestamp: new Date().toISOString(),
        },
        {
          status: 200,
          headers: { "cache-control": "no-store" },
        },
      );
    } catch (err) {
      console.error(
        JSON.stringify({
          message: "healthcheck failed",
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return Response.json(
        { ok: false, service: "webtorrent-drop", db: "error" },
        { status: 503, headers: { "cache-control": "no-store" } },
      );
    }
  }

  // Telemetry, registration, site-log, and admin endpoints come first.
  const tele = await handleTelemetry(request, path, env, ctx);
  if (tele) return tele;

  // Our own service worker, at the origin root so its scope covers the whole site.
  if (path === "/sw.js") {
    return serveAsset(env.ASSETS, request, "/sw.js", {
      "service-worker-allowed": "/",
      "x-content-type-options": "nosniff",
    });
  }

  // Browsers request /favicon.ico by default; point them at our SVG icon.
  if (path === "/favicon.ico") {
    return Response.redirect(new URL("/favicon.svg", url).toString(), 301);
  }

  // App assets and vendored WebTorrent bundles, always served from the origin.
  if (STATIC_ASSETS.has(path)) {
    return serveAsset(env.ASSETS, request, path, { "x-content-type-options": "nosniff" });
  }
  if (path.startsWith("/vendor/")) {
    const safe = safeStaticPath(path, "/vendor/");
    if (!safe) return notFound();
    return serveAsset(env.ASSETS, request, safe, { "x-content-type-options": "nosniff" });
  }

  // Example site sources (templates for the gallery + IDE).
  if (path.startsWith("/examples/")) {
    const safe = safeStaticPath(path, "/examples/", { allowTrailingSlash: true });
    if (!safe) return notFound();
    const target = safe.endsWith("/") ? `${safe}index.html` : safe;
    return serveAsset(env.ASSETS, request, target, { "x-content-type-options": "nosniff" });
  }

  // Wildcard host-label mode: <infohash>.<domain>
  if (hostHash) {
    return gateInfoHash(env, hostHash, request, url, hostHash);
  }

  // Path mode: /<infohash> or /<infohash>/...
  const pathHash = infoHashFromPath(path);
  if (pathHash) {
    return gateInfoHash(env, pathHash, request, url, null);
  }

  if (path === "/" || path === "/index.html") {
    return serveAsset(env.ASSETS, request, "/index.html", INDEX_HTML_HEADERS);
  }

  return notFound();
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await handleRequest(request, env, ctx);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(
        JSON.stringify({
          message: "unhandled worker error",
          method: request.method,
          path: new URL(request.url).pathname,
          error: message,
        }),
      );
      return Response.json({ error: "Internal server error" }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;
