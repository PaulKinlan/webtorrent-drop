import { escapeHtml, isInfoHash } from "./infohash";

// Client observability and registry/takedown storage backed by Cloudflare D1.
//
// Collects three things so we can inspect what actually happens in real browsers:
//   1. POST /_beacon   — app events (errors, WebTorrent failures, timings, lifecycle)
//   2. POST /_report   — browser Reporting API / CSP violation reports
//   3. GET  /_admin    — token-gated telemetry, blocklist, and filtering console
//   4. POST /_register — site registration gate at seed time
//   5. GET  /_site     — per-site owner activity log gated by SHA-256 owner key

export interface TelemetryEnv {
  DB: D1Database;
  ADMIN_TOKEN?: string;
  REPORT_ADMIN_TOKEN?: string;
}

const TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
const SESSION_MS = 12 * 60 * 60 * 1000; // 12h admin session
const MAX_BODY = 32 * 1024; // refuse oversized posts
const MAX_LIST = 500;
const MAX_SITE_FILES = 2000;
const MAX_SITE_BYTES = 500 * 1024 * 1024; // 500 MB — a static site, not an archive

const ALLOWED_EXT = new Set([
  "html",
  "htm",
  "css",
  "js",
  "mjs",
  "json",
  "map",
  "svg",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "avif",
  "ico",
  "bmp",
  "woff",
  "woff2",
  "ttf",
  "otf",
  "eot",
  "txt",
  "md",
  "xml",
  "webmanifest",
  "wasm",
  "mp3",
  "mp4",
  "webm",
  "ogg",
  "oga",
  "wav",
  "m4a",
  "pdf",
  "csv",
  "glb",
  "gltf",
  "vtt",
  "atom",
  "rss",
]);

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "content-type",
};

const SECURE_HTML_HEADERS: Record<string, string> = {
  "content-type": "text/html; charset=utf-8",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
};

export async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time string comparison by hashing both values to fixed-size SHA-256 digests. */
export async function verifySecret(provided: string, expected: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(provided)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (a: ArrayBufferView | ArrayBuffer, b: ArrayBufferView | ArrayBuffer) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(providedHash, expectedHash);
  }
  const a = new Uint8Array(providedHash);
  const b = new Uint8Array(expectedHash);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// --- Blocklist -----------------------------------------------------------------------------

type Blocked = { hash: string; at: number; reason: string };

/** Is this infohash on the takedown list? */
export async function isBlocked(db: D1Database, infoHash: string): Promise<boolean> {
  if (!isInfoHash(infoHash)) return false;
  const row = await db
    .prepare("SELECT 1 AS ok FROM blocked_sites WHERE info_hash = ? LIMIT 1")
    .bind(infoHash.toLowerCase())
    .first<{ ok: number }>();
  return Boolean(row);
}

async function blockedList(db: D1Database): Promise<Blocked[]> {
  const res = await db
    .prepare(
      "SELECT info_hash AS hash, blocked_at AS at, reason FROM blocked_sites ORDER BY blocked_at DESC LIMIT 500",
    )
    .all<Blocked>();
  return res.results ?? [];
}

// --- Registry gate -------------------------------------------------------------------------

/** Was this infohash registered through the drop page and still within TTL? */
export async function isRegistered(
  db: D1Database,
  infoHash: string,
  now = Date.now(),
): Promise<boolean> {
  if (!isInfoHash(infoHash)) return false;
  const row = await db
    .prepare("SELECT 1 AS ok FROM sites WHERE info_hash = ? AND expires_at > ? LIMIT 1")
    .bind(infoHash.toLowerCase(), now)
    .first<{ ok: number }>();
  return Boolean(row);
}

/** Validate the client-supplied site summary at registration. */
export function validateSite(meta: unknown): { ok: true } | { ok: false; reason: string } {
  const m = meta as {
    count?: unknown;
    bytes?: unknown;
    hasIndex?: unknown;
    exts?: unknown;
  };
  const count = Number(m?.count);
  if (!Number.isFinite(count) || count < 1) return { ok: false, reason: "no files" };
  if (count > MAX_SITE_FILES) return { ok: false, reason: "too many files" };
  const bytes = Number(m?.bytes);
  if (Number.isFinite(bytes) && bytes > MAX_SITE_BYTES) return { ok: false, reason: "too large" };
  if (!m?.hasIndex) return { ok: false, reason: "no index.html" };
  const exts = Array.isArray(m?.exts) ? m.exts.map((e) => String(e).toLowerCase()) : [];
  const bad = exts.find((e) => e && !ALLOWED_EXT.has(e));
  if (bad) return { ok: false, reason: `disallowed file type: .${bad}` };
  return { ok: true };
}

/** Truncate an IP so logs remain coarse: IPv4 -> /16, IPv6 -> /48. */
export function truncateIp(raw: string | null): string {
  if (!raw) return "";
  let ip = raw.split(",")[0].trim();
  const mapped = ip.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i);
  if (mapped) ip = mapped[1];
  if (ip.includes(":")) {
    const parts = ip.split(":");
    return parts.slice(0, 3).join(":") + "::/48";
  }
  const o = ip.split(".");
  if (o.length === 4) return `${o[0]}.${o[1]}.0.0/16`;
  return "";
}

function clientIp(req: Request): string {
  const raw =
    req.headers.get("cf-connecting-ip") ??
    req.headers.get("x-forwarded-for") ??
    req.headers.get("x-real-ip");
  return truncateIp(raw);
}

export interface StoredEvent {
  id: string;
  at: number;
  kind: "beacon" | "report";
  ipPrefix: string;
  ua: string;
  host: string;
  ref: string;
  data: unknown;
}

interface EventRow {
  id: string;
  created_at: number;
  kind: "beacon" | "report";
  event_type: string;
  info_hash: string | null;
  ip_prefix: string;
  ua: string;
  host: string;
  ref: string;
  data_json: string;
}

function rowToStoredEvent(r: EventRow): StoredEvent {
  let data: unknown = r.data_json;
  try {
    data = JSON.parse(r.data_json);
  } catch {
    // Keep raw text if somehow non-JSON.
  }
  return {
    id: r.id,
    at: r.created_at,
    kind: r.kind,
    ipPrefix: r.ip_prefix,
    ua: r.ua,
    host: r.host,
    ref: r.ref,
    data,
  };
}

function extractEventType(kind: "beacon" | "report", data: unknown): string {
  if (data && typeof data === "object") {
    const d = data as { event?: unknown; type?: unknown };
    const val = kind === "report" ? d.type : d.event;
    if (typeof val === "string") return val.slice(0, 80);
  }
  return kind;
}

async function storeBatch(
  db: D1Database,
  kind: "beacon" | "report",
  items: unknown[],
  req: Request,
  at: number,
): Promise<void> {
  if (!items.length) return;
  const expiresAt = at + TTL_MS;
  const ipPrefix = clientIp(req);
  const ua = (req.headers.get("user-agent") ?? "").slice(0, 300);
  const host = (req.headers.get("host") ?? "").slice(0, 200);
  const ref = (req.headers.get("referer") ?? "").split("?")[0].slice(0, 300);

  const stmt = db.prepare(
    `INSERT INTO events (id, created_at, expires_at, kind, event_type, info_hash, ip_prefix, ua, host, ref, data_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const statements = items.slice(0, 50).map((item) => {
    const ihRaw = (item as { infoHash?: unknown })?.infoHash;
    const infoHash = isInfoHash(ihRaw) ? ihRaw.toLowerCase() : null;
    const eventType = extractEventType(kind, item);
    return stmt.bind(
      crypto.randomUUID(),
      at,
      expiresAt,
      kind,
      eventType,
      infoHash,
      ipPrefix,
      ua,
      host,
      ref,
      JSON.stringify(item ?? null),
    );
  });

  await db.batch(statements);
}

/** Prune expired rows across events, sites, and admin_sessions. */
export async function pruneExpired(db: D1Database, now = Date.now()): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM events WHERE expires_at <= ?").bind(now),
    db.prepare("DELETE FROM sites WHERE expires_at <= ?").bind(now),
    db.prepare("DELETE FROM admin_sessions WHERE expires_at <= ?").bind(now),
  ]);
}

async function readBody(req: Request): Promise<unknown | null> {
  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > MAX_BODY) return null;
  const text = await req.text();
  if (text.length > MAX_BODY) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text.slice(0, 2000);
  }
}

/** Handle telemetry, registration, site-log, and admin routes. Returns null if unowned. */
export async function handleTelemetry(
  req: Request,
  path: string,
  env: TelemetryEnv,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<Response | null> {
  if ((path === "/_beacon" || path === "/_report" || path === "/_register") && req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (path === "/_beacon" && req.method === "POST") {
    const body = await readBody(req);
    if (body === null) return new Response("too large", { status: 413, headers: CORS_HEADERS });
    const now = Date.now();
    const events = Array.isArray(body) ? body : [body];
    await storeBatch(env.DB, "beacon", events, req, now);
    ctx?.waitUntil(pruneExpired(env.DB, now));
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (path === "/_report" && req.method === "POST") {
    const body = await readBody(req);
    if (body === null) return new Response("too large", { status: 413, headers: CORS_HEADERS });
    const now = Date.now();
    const reports = Array.isArray(body) ? body : [body];
    await storeBatch(env.DB, "report", reports, req, now);
    ctx?.waitUntil(pruneExpired(env.DB, now));
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (path === "/_register" && req.method === "POST") {
    const body = await readBody(req);
    if (body === null) return new Response("too large", { status: 413, headers: CORS_HEADERS });
    const b = body as { infoHash?: unknown; ownerKeyHash?: unknown; meta?: unknown };
    if (!isInfoHash(b?.infoHash) || typeof b?.ownerKeyHash !== "string" || !b.ownerKeyHash) {
      return new Response("bad request", { status: 400, headers: CORS_HEADERS });
    }
    const check = validateSite(b.meta);
    if (!check.ok) {
      return new Response(JSON.stringify({ error: check.reason }), {
        status: 422,
        headers: { ...CORS_HEADERS, "content-type": "application/json; charset=utf-8" },
      });
    }
    const ih = b.infoHash.toLowerCase();
    const now = Date.now();
    const expiresAt = now + TTL_MS;
    const ownerKeyHash = b.ownerKeyHash.slice(0, 64);
    const metaJson = JSON.stringify(b.meta ?? null);

    // First writer wins while the registration is active; allow re-registering once expired.
    await env.DB
      .prepare(
        `INSERT INTO sites (info_hash, created_at, expires_at, owner_key_hash, meta_json)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(info_hash) DO UPDATE SET
           created_at = excluded.created_at,
           expires_at = excluded.expires_at,
           owner_key_hash = excluded.owner_key_hash,
           meta_json = excluded.meta_json
         WHERE sites.expires_at <= excluded.created_at`,
      )
      .bind(ih, now, expiresAt, ownerKeyHash, metaJson)
      .run();

    ctx?.waitUntil(pruneExpired(env.DB, now));
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (path === "/_site" && req.method === "GET") {
    return await siteLog(req, env.DB);
  }

  if (path === "/_admin" && req.method === "POST") {
    const form = new URLSearchParams(await req.text());
    const action = form.get("action");
    if (action === "block" || action === "unblock") {
      return await adminBlock(req, env, form, action);
    }
    return await adminLogin(env, form);
  }

  if (path === "/_admin" && req.method === "GET") {
    return await admin(req, env, ctx);
  }

  return null;
}

function getAdminToken(env: TelemetryEnv): string | undefined {
  return env.ADMIN_TOKEN || env.REPORT_ADMIN_TOKEN || undefined;
}

function parseCookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

async function hasAdminSession(req: Request, db: D1Database): Promise<boolean> {
  const sid = parseCookies(req)["__Host-wtd_admin"];
  if (!sid) return false;
  const row = await db
    .prepare("SELECT 1 AS ok FROM admin_sessions WHERE sid = ? AND expires_at > ? LIMIT 1")
    .bind(sid, Date.now())
    .first<{ ok: number }>();
  return Boolean(row);
}

/** Admin auth: x-admin-token header, Bearer token, or valid cookie session. */
async function isAdmin(req: Request, db: D1Database, token: string): Promise<boolean> {
  const headerTok = req.headers.get("x-admin-token");
  if (headerTok && (await verifySecret(headerTok, token))) return true;
  const auth = req.headers.get("authorization");
  if (auth?.startsWith("Bearer ")) {
    const bearer = auth.slice(7).trim();
    if (bearer && (await verifySecret(bearer, token))) return true;
  }
  return await hasAdminSession(req, db);
}

async function adminBlock(
  req: Request,
  env: TelemetryEnv,
  form: URLSearchParams,
  action: "block" | "unblock",
): Promise<Response> {
  const token = getAdminToken(env);
  if (!token) return new Response("Admin disabled", { status: 503 });
  if (!(await isAdmin(req, env.DB, token))) {
    return new Response(loginForm("Sign in to manage the blocklist."), {
      status: 401,
      headers: SECURE_HTML_HEADERS,
    });
  }
  const ih = (form.get("infohash") ?? "").toLowerCase().trim();
  if (!isInfoHash(ih)) {
    return new Response(loginForm("That is not a valid infohash."), {
      status: 400,
      headers: SECURE_HTML_HEADERS,
    });
  }
  if (action === "block") {
    const reason = (form.get("reason") ?? "").slice(0, 200);
    await env.DB
      .prepare(
        `INSERT INTO blocked_sites (info_hash, blocked_at, reason)
         VALUES (?, ?, ?)
         ON CONFLICT(info_hash) DO UPDATE SET blocked_at = excluded.blocked_at, reason = excluded.reason`,
      )
      .bind(ih, Date.now(), reason)
      .run();
  } else {
    await env.DB.prepare("DELETE FROM blocked_sites WHERE info_hash = ?").bind(ih).run();
  }
  return new Response(null, {
    status: 303,
    headers: { location: "/_admin#blocklist", "referrer-policy": "no-referrer" },
  });
}

async function adminLogin(env: TelemetryEnv, form: URLSearchParams): Promise<Response> {
  const token = getAdminToken(env);
  if (!token) return new Response("Admin disabled", { status: 503 });

  const pw = form.get("password") ?? "";
  if (!pw || !(await verifySecret(pw, token))) {
    return new Response(loginForm("Wrong password."), {
      status: 401,
      headers: SECURE_HTML_HEADERS,
    });
  }

  const now = Date.now();
  const sid = crypto.randomUUID();
  await env.DB
    .prepare("INSERT INTO admin_sessions (sid, created_at, expires_at) VALUES (?, ?, ?)")
    .bind(sid, now, now + SESSION_MS)
    .run();

  return new Response(null, {
    status: 303,
    headers: {
      location: "/_admin",
      "set-cookie": `__Host-wtd_admin=${sid}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${
        SESSION_MS / 1000
      }`,
      "referrer-policy": "no-referrer",
    },
  });
}

async function siteLog(req: Request, db: D1Database): Promise<Response> {
  const url = new URL(req.url);
  const hash = (url.searchParams.get("hash") ?? "").toLowerCase();
  const key = url.searchParams.get("key") ?? "";
  if (!isInfoHash(hash) || !key) return new Response("bad request", { status: 400 });

  const now = Date.now();
  const site = await db
    .prepare("SELECT owner_key_hash, created_at FROM sites WHERE info_hash = ? AND expires_at > ?")
    .bind(hash, now)
    .first<{ owner_key_hash: string; created_at: number }>();

  if (!site) return new Response("Unknown site", { status: 404 });
  if (!(await verifySecret(await sha256Hex(key), site.owner_key_hash))) {
    return new Response("Forbidden", { status: 403 });
  }

  const rows = await db
    .prepare(
      `SELECT id, created_at, kind, event_type, info_hash, ip_prefix, ua, host, ref, data_json
       FROM events WHERE info_hash = ? AND expires_at > ? ORDER BY created_at DESC LIMIT ?`,
    )
    .bind(hash, now, MAX_LIST)
    .all<EventRow>();

  const events = (rows.results ?? []).map(rowToStoredEvent);

  if (url.searchParams.get("format") === "json") {
    return new Response(JSON.stringify({ hash, count: events.length, events }, null, 2), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "referrer-policy": "no-referrer",
        "cache-control": "no-store",
      },
    });
  }
  return new Response(siteHtml(hash, events), { headers: SECURE_HTML_HEADERS });
}

function adminHref(params: Record<string, string | undefined>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) u.set(k, v);
  const q = u.toString();
  return q ? `/_admin?${q}` : "/_admin";
}

interface SummaryBucket {
  kind: "beacon" | "report";
  event_type: string;
  cnt: number;
}

interface AdminNav {
  page: number;
  limit: number;
  total: number;
  kind: string | null;
  eventFilter: string | null;
  hashFilter: string | null;
  prev?: string;
  next?: string;
  newest: string;
}

async function admin(
  req: Request,
  env: TelemetryEnv,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<Response> {
  const token = getAdminToken(env);
  const url = new URL(req.url);

  if (!token) {
    return new Response(
      "Admin view is disabled: set the ADMIN_TOKEN secret.",
      { status: 503, headers: { "content-type": "text/plain; charset=utf-8" } },
    );
  }

  if (url.searchParams.get("logout") !== null) {
    const sid = parseCookies(req)["__Host-wtd_admin"];
    if (sid) {
      await env.DB.prepare("DELETE FROM admin_sessions WHERE sid = ?").bind(sid).run();
    }
    return new Response(loginForm("Signed out."), {
      headers: {
        ...SECURE_HTML_HEADERS,
        "set-cookie": "__Host-wtd_admin=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0",
      },
    });
  }

  if (!(await isAdmin(req, env.DB, token))) {
    if (url.searchParams.get("format") === "json") {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "referrer-policy": "no-referrer",
        },
      });
    }
    return new Response(loginForm(), { status: 401, headers: SECURE_HTML_HEADERS });
  }

  const now = Date.now();
  ctx?.waitUntil(pruneExpired(env.DB, now));

  const limitParam = url.searchParams.get("limit");
  const rawLimit = limitParam ? Number(limitParam) : 100;
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 10), 500) : 100;
  const pageParam = url.searchParams.get("page");
  const rawPage = pageParam ? Number(pageParam) : 1;
  const page = Number.isFinite(rawPage) ? Math.max(Math.trunc(rawPage), 1) : 1;
  const offset = (page - 1) * limit;

  const rawKind = url.searchParams.get("kind");
  const kindFilter = rawKind === "beacon" || rawKind === "report" ? rawKind : null;
  const eventFilter = url.searchParams.get("event")?.trim() || null;
  const rawHash = url.searchParams.get("hash")?.trim().toLowerCase() || "";
  const hashFilter = isInfoHash(rawHash) ? rawHash : null;

  const whereParts = ["expires_at > ?"];
  const whereBinds: Array<string | number> = [now];
  if (kindFilter) {
    whereParts.push("kind = ?");
    whereBinds.push(kindFilter);
  }
  if (eventFilter) {
    whereParts.push("event_type = ?");
    whereBinds.push(eventFilter);
  }
  if (hashFilter) {
    whereParts.push("info_hash = ?");
    whereBinds.push(hashFilter);
  }
  const whereSql = whereParts.join(" AND ");

  const [countRes, rowsRes, summaryRes, siteCountRes, blocked] = await Promise.all([
    env.DB
      .prepare(`SELECT COUNT(*) AS total FROM events WHERE ${whereSql}`)
      .bind(...whereBinds)
      .first<{ total: number }>(),
    env.DB
      .prepare(
        `SELECT id, created_at, kind, event_type, info_hash, ip_prefix, ua, host, ref, data_json
         FROM events WHERE ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      )
      .bind(...whereBinds, limit, offset)
      .all<EventRow>(),
    env.DB
      .prepare(
        `SELECT kind, event_type, COUNT(*) AS cnt
         FROM events WHERE expires_at > ?
         GROUP BY kind, event_type ORDER BY cnt DESC LIMIT 24`,
      )
      .bind(now)
      .all<SummaryBucket>(),
    env.DB
      .prepare("SELECT COUNT(*) AS cnt FROM sites WHERE expires_at > ?")
      .bind(now)
      .first<{ cnt: number }>(),
    blockedList(env.DB),
  ]);

  const total = Number(countRes?.total ?? 0);
  const events = (rowsRes.results ?? []).map(rowToStoredEvent);
  const hasMore = offset + events.length < total;

  if (url.searchParams.get("format") === "json") {
    return new Response(
      JSON.stringify(
        {
          count: events.length,
          total,
          page,
          limit,
          nextCursor: hasMore ? String(page + 1) : null,
          events,
        },
        null,
        2,
      ),
      {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "referrer-policy": "no-referrer",
          "cache-control": "no-store",
        },
      },
    );
  }

  const sharedParams = {
    limit: limit === 100 ? undefined : String(limit),
    kind: kindFilter ?? undefined,
    event: eventFilter ?? undefined,
    hash: hashFilter ?? undefined,
  };

  const nav: AdminNav = {
    page,
    limit,
    total,
    kind: kindFilter,
    eventFilter,
    hashFilter,
    newest: adminHref(sharedParams),
    prev: page > 1 ? adminHref({ ...sharedParams, page: page - 1 > 1 ? String(page - 1) : undefined }) : undefined,
    next: hasMore ? adminHref({ ...sharedParams, page: String(page + 1) }) : undefined,
  };

  return new Response(
    adminHtml(events, nav, blocked, summaryRes.results ?? [], Number(siteCountRes?.cnt ?? 0)),
    { headers: SECURE_HTML_HEADERS },
  );
}

const ADMIN_BASE_CSS = `
  :root {
    color-scheme: dark;
    --bg: #0d1016;
    --card: #151a23;
    --fg: #edf0f6;
    --muted: #a3adbd;
    --line: #28303d;
    --accent: #6ea8fe;
    --btn-bg: #1d4ed8;
    --btn-fg: #ffffff;
    --danger: #fca5a5;
    --danger-bg: #3b191d;
    --tag-beacon-bg: #123142;
    --tag-beacon-fg: #8ce0ff;
    --tag-report-bg: #3d1c22;
    --tag-report-fg: #feb2b2;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--fg);
    font: 0.9375rem/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  }
  a { color: var(--accent); }
  :where(a, button, input, select, summary):focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .skip-link {
    position: absolute;
    left: -9999px;
    top: 0.5rem;
    background: var(--btn-bg);
    color: var(--btn-fg);
    padding: 0.5rem 0.9rem;
    border-radius: 8px;
    font-weight: 600;
    text-decoration: none;
    z-index: 20;
  }
  .skip-link:focus { left: 0.75rem; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .small { color: var(--muted); font-size: 0.8125rem; }
`;

function loginForm(error = ""): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Admin sign in · unhosted.dev</title>
<style>${ADMIN_BASE_CSS}
  body { display: grid; place-items: center; min-height: 100dvh; padding: 1rem; }
  main { width: min(23rem, 100%); }
  form {
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 12px;
    padding: 1.5rem;
  }
  h1 { font-size: 1.1rem; margin: 0 0 1rem; }
  label { display: block; font-size: 0.85rem; color: var(--muted); margin-bottom: 0.35rem; }
  input {
    width: 100%;
    padding: 0.6rem 0.75rem;
    border-radius: 8px;
    border: 1px solid #475266;
    background: var(--bg);
    color: var(--fg);
    font: inherit;
  }
  button {
    margin-top: 0.9rem;
    width: 100%;
    padding: 0.65rem 1rem;
    border-radius: 8px;
    border: 0;
    background: var(--btn-bg);
    color: var(--btn-fg);
    font: inherit;
    font-weight: 600;
    cursor: pointer;
  }
  button:hover { filter: brightness(1.1); }
  .err { color: var(--danger); font-size: 0.85rem; margin: 0.75rem 0 0; }
</style></head><body>
<main>
  <form method="post" action="/_admin" autocomplete="off">
    <h1>unhosted.dev — telemetry</h1>
    <label for="admin-password">Admin token</label>
    <input id="admin-password" type="password" name="password" autocomplete="current-password" autofocus required>
    <button type="submit">Sign in</button>
    ${error ? `<p class="err" role="alert">${escapeHtml(error)}</p>` : ""}
  </form>
</main>
</body></html>`;
}

function siteHtml(hash: string, events: StoredEvent[]): string {
  const views = events.filter((e) => (e.data as { event?: string })?.event === "view-start" || (e.data as { event?: string })?.event === "shell-start");
  const rendered = events.filter((e) => (e.data as { event?: string })?.event === "view-rendered" || (e.data as { event?: string })?.event === "shell-cached");
  const noPeers = events.filter((e) => (e.data as { event?: string })?.event === "view-no-peers");
  const visitors = new Set(views.map((e) => e.ipPrefix).filter(Boolean)).size;

  const rows = events
    .map((e) => {
      const d = e.data as { event?: string; totalMs?: number; waitMs?: number };
      const when = new Date(e.at).toISOString().replace("T", " ").slice(0, 19);
      const detail =
        d.totalMs != null
          ? `${d.totalMs} ms`
          : d.waitMs != null
            ? `waited ${d.waitMs} ms`
            : "";
      return `<tr><td class="mono">${when}</td><td><span class="tag">${escapeHtml(
        d.event ?? e.kind,
      )}</span></td><td class="mono">${escapeHtml(e.ipPrefix || "—")}</td><td class="small">${escapeHtml(
        (e.ua.match(/(Chrome|Firefox|Safari|Edg)\/[\d.]+/) ?? [e.ua.slice(0, 24)])[0],
      )}</td><td class="mono small">${escapeHtml(detail)}</td></tr>`;
    })
    .join("\n");

  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Activity · ${escapeHtml(hash.slice(0, 8))}… · unhosted.dev</title>
<style>${ADMIN_BASE_CSS}
  header { padding: 1.25rem; border-bottom: 1px solid var(--line); background: var(--card); }
  h1 { font-size: 1.1rem; margin: 0 0 0.25rem; }
  .stats { display: flex; gap: 1.5rem; margin-top: 1rem; flex-wrap: wrap; }
  .stat b { display: block; font-size: 1.5rem; color: var(--accent); }
  .stat span { color: var(--muted); font-size: 0.8rem; }
  .table-wrap { overflow-x: auto; }
  table { border-collapse: collapse; width: 100%; }
  th, td { border-bottom: 1px solid var(--line); padding: 0.5rem 0.75rem; text-align: left; }
  th { font-size: 0.8rem; color: var(--muted); font-weight: 600; }
  .tag { font-size: 0.75rem; padding: 0.15rem 0.45rem; border-radius: 5px; background: var(--tag-beacon-bg); color: var(--tag-beacon-fg); }
  .empty { padding: 3rem 1.25rem; color: var(--muted); }
</style></head><body>
<a href="#main-content" class="skip-link">Skip to activity log</a>
<header>
  <h1>Activity for your share</h1>
  <p class="small mono" style="margin:0;word-break:break-all">${escapeHtml(hash)}</p>
  <div class="stats">
    <div class="stat"><b>${visitors}</b><span>visitors (by /16)</span></div>
    <div class="stat"><b>${views.length}</b><span>opens</span></div>
    <div class="stat"><b>${rendered.length}</b><span>loaded ok</span></div>
    <div class="stat"><b>${noPeers.length}</b><span>found no peers</span></div>
  </div>
</header>
<main id="main-content" tabindex="-1">
${
  events.length
    ? `<div class="table-wrap"><table><thead><tr><th scope="col">Time (UTC)</th><th scope="col">Event</th><th scope="col">Prefix</th><th scope="col">Client</th><th scope="col">Timing</th></tr></thead><tbody>${rows}</tbody></table></div>`
    : `<p class="empty">No requests yet. When someone opens your share link, it shows up here.</p>`
}
</main>
</body></html>`;
}

function adminHtml(
  events: StoredEvent[],
  nav: AdminNav,
  blocked: Blocked[],
  summaryBuckets: SummaryBucket[],
  activeSiteCount: number,
): string {
  const totalBeacons = summaryBuckets
    .filter((b) => b.kind === "beacon")
    .reduce((sum, b) => sum + Number(b.cnt), 0);
  const totalReports = summaryBuckets
    .filter((b) => b.kind === "report")
    .reduce((sum, b) => sum + Number(b.cnt), 0);

  const summaryChips = summaryBuckets
    .map((b) => {
      const label = `${b.kind}:${b.event_type || "?"}`;
      const isOn = nav.kind === b.kind && nav.eventFilter === b.event_type;
      const href = adminHref({
        kind: b.kind,
        event: b.event_type || undefined,
        limit: nav.limit === 100 ? undefined : String(nav.limit),
      });
      return `<a class="pill${isOn ? " on" : ""}" href="${href}">${escapeHtml(label)} <b>${Number(
        b.cnt,
      )}</b></a>`;
    })
    .join(" ");

  const filterChip = (label: string, kind: string | null) => {
    const href = adminHref({
      kind: kind ?? undefined,
      hash: nav.hashFilter ?? undefined,
      limit: nav.limit === 100 ? undefined : String(nav.limit),
    });
    const on = nav.kind === kind && !nav.eventFilter;
    return `<a class="chip${on ? " on" : ""}" href="${href}">${label}</a>`;
  };

  const rows = events
    .map((e) => {
      const when = new Date(e.at).toISOString().replace("T", " ").slice(0, 19);
      const label =
        e.kind === "report"
          ? (e.data as { type?: string })?.type ?? "report"
          : (e.data as { event?: string })?.event ?? "beacon";
      const ih = (e.data as { infoHash?: unknown })?.infoHash;
      const blockBtn = isInfoHash(ih)
        ? `<form method="post" action="/_admin" class="inline">
            <input type="hidden" name="action" value="block">
            <input type="hidden" name="infohash" value="${escapeHtml(ih)}">
            <button class="mini" type="submit" title="Block ${escapeHtml(ih)}">block</button>
          </form>`
        : "";
      const filterHashLink = isInfoHash(ih)
        ? `<a class="mini-link mono" href="${adminHref({
            hash: ih.toLowerCase(),
            kind: nav.kind ?? undefined,
          })}" title="Filter by infohash">${escapeHtml(ih.slice(0, 8))}…</a>`
        : "";
      return `<tr>
        <td class="mono">${when}</td>
        <td><span class="tag ${e.kind}">${escapeHtml(label)}</span></td>
        <td class="mono">${escapeHtml(e.ipPrefix || "—")}</td>
        <td class="mono small">${escapeHtml(e.host || "—")} ${filterHashLink} ${blockBtn}</td>
        <td><pre>${escapeHtml(JSON.stringify(e.data))}</pre></td>
      </tr>`;
    })
    .join("\n");

  const blockedRows = blocked
    .map((b) => {
      const when = new Date(b.at).toISOString().slice(0, 10);
      return `<li>
        <code>${escapeHtml(b.hash)}</code>
        <span class="small">${b.reason ? escapeHtml(b.reason) : "—"} · ${when}</span>
        <form method="post" action="/_admin" class="inline">
          <input type="hidden" name="action" value="unblock">
          <input type="hidden" name="infohash" value="${escapeHtml(b.hash)}">
          <button class="mini danger" type="submit">unblock</button>
        </form>
      </li>`;
    })
    .join("\n");

  const startItem = nav.total === 0 ? 0 : (nav.page - 1) * nav.limit + 1;
  const endItem = Math.min(nav.total, (nav.page - 1) * nav.limit + events.length);

  const pager = `<nav class="pager" aria-label="Events pagination">
    ${
      nav.prev
        ? `<a class="btn" href="${nav.prev}">‹ Prev</a>`
        : `<span class="btn off" aria-disabled="true">‹ Prev</span>`
    }
    <span class="small">Page ${nav.page} · ${startItem}–${endItem} of ${nav.total}</span>
    ${
      nav.next
        ? `<a class="btn" href="${nav.next}">Next ›</a>`
        : `<span class="btn off" aria-disabled="true">Next ›</span>`
    }
    ${nav.page > 1 ? `<a class="btn ghost" href="${nav.newest}">Newest</a>` : ""}
    <a class="btn ghost" href="${adminHref({
      kind: nav.kind ?? undefined,
      event: nav.eventFilter ?? undefined,
      hash: nav.hashFilter ?? undefined,
      limit: String(nav.limit),
      page: nav.page > 1 ? String(nav.page) : undefined,
      format: "json",
    })}">JSON</a>
  </nav>`;

  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Telemetry console · unhosted.dev</title>
<style>${ADMIN_BASE_CSS}
  header {
    padding: 1rem 1.25rem;
    border-bottom: 1px solid var(--line);
    background: var(--card);
  }
  .head-top { display: flex; align-items: center; gap: 1rem; flex-wrap: wrap; }
  h1 { font-size: 1.15rem; margin: 0; margin-right: auto; }
  .metrics { display: flex; gap: 1rem; flex-wrap: wrap; margin: 0.75rem 0; }
  .metric {
    background: var(--bg);
    border: 1px solid var(--line);
    border-radius: 8px;
    padding: 0.4rem 0.75rem;
    font-size: 0.8125rem;
  }
  .metric b { color: var(--accent); font-size: 1rem; margin-right: 0.3rem; }
  .summary { display: flex; flex-wrap: wrap; gap: 0.35rem; margin: 0.5rem 0; }
  .pill {
    display: inline-block;
    background: var(--bg);
    border: 1px solid var(--line);
    border-radius: 999px;
    padding: 0.15rem 0.6rem;
    font-size: 0.78rem;
    text-decoration: none;
    color: var(--fg);
  }
  .pill:hover, .pill.on { border-color: var(--accent); background: #142238; }
  .pill b { color: var(--accent); }
  .filters { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; margin-top: 0.75rem; }
  .chip {
    display: inline-block;
    padding: 0.2rem 0.65rem;
    border-radius: 999px;
    border: 1px solid var(--line);
    font-size: 0.8rem;
    text-decoration: none;
    color: var(--muted);
  }
  .chip.on { background: var(--tag-beacon-bg); color: var(--tag-beacon-fg); border-color: var(--tag-beacon-bg); }
  .filter-form { display: flex; flex-wrap: wrap; gap: 0.45rem; align-items: center; margin-left: auto; }
  .filter-form label { font-size: 0.78rem; color: var(--muted); }
  .filter-form input, .filter-form select {
    padding: 0.3rem 0.5rem;
    border-radius: 7px;
    border: 1px solid #475266;
    background: var(--bg);
    color: var(--fg);
    font: inherit;
    font-size: 0.8rem;
  }
  .filter-form button {
    padding: 0.32rem 0.7rem;
    border-radius: 7px;
    border: 0;
    background: var(--btn-bg);
    color: var(--btn-fg);
    font: inherit;
    font-size: 0.8rem;
    font-weight: 600;
    cursor: pointer;
  }
  section { padding: 1rem 1.25rem; border-bottom: 1px solid var(--line); }
  section h2 { font-size: 0.92rem; margin: 0 0 0.6rem; color: var(--muted); }
  .table-wrap { overflow-x: auto; }
  table { border-collapse: collapse; width: 100%; }
  th, td { border-bottom: 1px solid var(--line); padding: 0.45rem 0.6rem; vertical-align: top; text-align: left; }
  th { font-size: 0.78rem; color: var(--muted); font-weight: 600; background: var(--card); }
  pre { margin: 0; white-space: pre-wrap; word-break: break-word; font-size: 0.78rem; max-width: 60ch; color: #d1d9e6; }
  .tag { font-size: 0.75rem; padding: 0.1rem 0.45rem; border-radius: 5px; }
  .tag.report { background: var(--tag-report-bg); color: var(--tag-report-fg); }
  .tag.beacon { background: var(--tag-beacon-bg); color: var(--tag-beacon-fg); }
  .empty { padding: 3rem 1.25rem; color: var(--muted); }
  form.inline { display: inline; }
  .block-form { display: flex; gap: 0.5rem; flex-wrap: wrap; align-items: end; }
  .field { display: flex; flex-direction: column; gap: 0.25rem; flex: 1 1 16rem; }
  .field label { font-size: 0.78rem; color: var(--muted); }
  .block-form input[type=text] {
    padding: 0.45rem 0.6rem;
    border-radius: 7px;
    border: 1px solid #475266;
    background: var(--bg);
    color: var(--fg);
    font: inherit;
  }
  .block-form button {
    padding: 0.48rem 0.9rem;
    border-radius: 7px;
    border: 0;
    background: var(--btn-bg);
    color: var(--btn-fg);
    font: inherit;
    font-weight: 600;
    cursor: pointer;
  }
  .mini {
    font-size: 0.72rem;
    padding: 0.1rem 0.4rem;
    margin-left: 0.35rem;
    border-radius: 5px;
    border: 1px solid #6b2c32;
    background: transparent;
    color: var(--danger);
    cursor: pointer;
  }
  .mini:hover { background: var(--danger-bg); }
  .mini-link { font-size: 0.75rem; margin-left: 0.3rem; }
  ul.blocked { list-style: none; margin: 0.75rem 0 0; padding: 0; }
  ul.blocked li { display: flex; align-items: center; gap: 0.6rem; flex-wrap: wrap; padding: 0.4rem 0; border-bottom: 1px solid var(--line); }
  ul.blocked code { color: var(--danger); font-size: 0.8rem; }
  .danger { color: var(--danger); background: transparent; border: 1px solid #6b2c32; border-radius: 5px; padding: 0.15rem 0.5rem; }
  .pager { display: flex; align-items: center; gap: 0.65rem; flex-wrap: wrap; padding: 1rem 1.25rem; }
  .btn { padding: 0.38rem 0.75rem; border-radius: 7px; border: 1px solid var(--line); text-decoration: none; color: var(--fg); font-size: 0.85rem; }
  .btn.off { color: #64748b; border-color: #1f2530; cursor: default; }
  .btn.ghost { color: var(--muted); }
</style></head><body>
<a href="#events" class="skip-link">Skip to telemetry events</a>
<header>
  <div class="head-top">
    <h1>unhosted.dev telemetry</h1>
    <a href="/_admin?logout" class="small">Sign out</a>
  </div>
  <div class="metrics">
    <div class="metric"><b>${totalBeacons}</b>beacons (14d)</div>
    <div class="metric"><b>${totalReports}</b>reports (14d)</div>
    <div class="metric"><b>${activeSiteCount}</b>registered sites</div>
    <div class="metric"><b>${blocked.length}</b>blocked</div>
  </div>
  <div class="summary">${summaryChips || '<span class="small">No active events recorded yet.</span>'}</div>
  <div class="filters">
    <nav aria-label="Event kind filters">
      ${filterChip("All", null)} ${filterChip("Beacons", "beacon")} ${filterChip("Reports", "report")}
    </nav>
    <form class="filter-form" method="get" action="/_admin">
      ${nav.kind ? `<input type="hidden" name="kind" value="${escapeHtml(nav.kind)}">` : ""}
      <label for="f-event">Event</label>
      <input id="f-event" type="text" name="event" value="${escapeHtml(nav.eventFilter ?? "")}" placeholder="e.g. seed-ready">
      <label for="f-hash">Hash</label>
      <input id="f-hash" type="text" name="hash" value="${escapeHtml(nav.hashFilter ?? "")}" placeholder="40 hex / 32 base32">
      <label for="f-limit">Page size</label>
      <select id="f-limit" name="limit">
        ${[50, 100, 250, 500]
          .map((n) => `<option value="${n}"${n === nav.limit ? " selected" : ""}>${n}</option>`)
          .join("")}
      </select>
      <button type="submit">Filter</button>
      ${nav.eventFilter || nav.hashFilter || nav.kind ? `<a class="small" href="/_admin">Reset</a>` : ""}
    </form>
  </div>
</header>

<main id="main-content" tabindex="-1">
  <section id="blocklist" aria-labelledby="blocklist-heading">
    <h2 id="blocklist-heading">Blocklist — take a site down (${blocked.length})</h2>
    <form method="post" action="/_admin" class="block-form">
      <input type="hidden" name="action" value="block">
      <div class="field">
        <label for="block-infohash">Infohash (40 hex or 32 base32)</label>
        <input id="block-infohash" type="text" name="infohash" class="mono"
          pattern="[0-9a-fA-F]{40}|[A-Za-z2-7]{32}" required>
      </div>
      <div class="field">
        <label for="block-reason">Reason (optional)</label>
        <input id="block-reason" type="text" name="reason">
      </div>
      <button type="submit">Block</button>
    </form>
    ${
      blocked.length
        ? `<ul class="blocked">${blockedRows}</ul>`
        : `<p class="small" style="margin-top:0.75rem">Nothing blocked. Blocking an infohash makes this gateway return HTTP 451 instead of the viewer bootstrap.</p>`
    }
  </section>

  <section id="events" aria-labelledby="events-heading" style="padding:0;border-bottom:0">
    <h2 id="events-heading" style="padding:1rem 1.25rem 0.5rem;margin:0">Recent events</h2>
    ${
      events.length
        ? `<div class="table-wrap"><table><thead><tr><th scope="col">Time (UTC)</th><th scope="col">Type</th><th scope="col">Prefix</th><th scope="col">Host / Infohash</th><th scope="col">Payload</th></tr></thead><tbody>${rows}</tbody></table></div>${pager}`
        : `<p class="empty">No matching events on this page.</p>${pager}`
    }
  </section>
</main>
</body></html>`;
}
