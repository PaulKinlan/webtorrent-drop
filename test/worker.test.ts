import { describe, expect, it } from "vitest";
import { sha256Hex, truncateIp, validateSite } from "../src/telemetry";
import worker from "../src/worker";
import { createTestEnv } from "./helpers/test-env";

const HEX_HASH = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const BASE32_HASH = "abcdefghijklmnopqrstuvwxyz234567";

async function registerTestSite(
  env: Env,
  ctx: ExecutionContext,
  hash = HEX_HASH,
  ownerKey = "owner-secret-key",
) {
  const ownerKeyHash = await sha256Hex(ownerKey);
  const req = new Request("https://webtorrent-drop.kinlan-test.workers.dev/_register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      infoHash: hash,
      ownerKeyHash,
      meta: {
        name: "my-site",
        count: 2,
        bytes: 1024,
        hasIndex: true,
        exts: ["html", "css"],
      },
    }),
  });
  return worker.fetch(req, env, ctx);
}

describe("webtorrent-drop Worker", () => {
  it("returns 200 on /api/health when D1 is reachable and 503 on DB error", async () => {
    const { env, ctx } = createTestEnv();
    const res = await worker.fetch(
      new Request("https://webtorrent-drop.kinlan-test.workers.dev/api/health"),
      env,
      ctx,
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { ok: boolean; db: string; service: string };
    expect(json.ok).toBe(true);
    expect(json.db).toBe("ok");
    expect(json.service).toBe("webtorrent-drop");

    const brokenDb = {
      prepare() {
        return {
          async first() {
            throw new Error("D1 down");
          },
        };
      },
    } as unknown as D1Database;
    const broken = createTestEnv({ DB: brokenDb });
    const badRes = await worker.fetch(
      new Request("https://webtorrent-drop.kinlan-test.workers.dev/api/health"),
      broken.env,
      broken.ctx,
    );
    expect(badRes.status).toBe(503);
  });

  it("serves / and /index.html with Reporting-Endpoints and CSP-Report-Only headers", async () => {
    const { env, ctx } = createTestEnv();
    for (const path of ["/", "/index.html"]) {
      const res = await worker.fetch(
        new Request(`https://webtorrent-drop.kinlan-test.workers.dev${path}`),
        env,
        ctx,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("reporting-endpoints")).toBe('default="/_report"');
      expect(res.headers.get("content-security-policy-report-only")).toContain("report-uri /_report");
      expect(res.headers.get("cache-control")).toBe("no-cache");
      const html = await res.text();
      expect(html).toContain("Skip to main content");
    }
  });

  it("serves /sw.js with Service-Worker-Allowed: / and Cache-Control: no-cache", async () => {
    const { env, ctx } = createTestEnv();
    const res = await worker.fetch(
      new Request("https://webtorrent-drop.kinlan-test.workers.dev/sw.js"),
      env,
      ctx,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("service-worker-allowed")).toBe("/");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(res.headers.get("content-type")).toContain("javascript");
  });

  it("redirects /favicon.ico to /favicon.svg with 301 and guards /examples traversal", async () => {
    const { env, ctx } = createTestEnv();
    const fav = await worker.fetch(
      new Request("https://webtorrent-drop.kinlan-test.workers.dev/favicon.ico"),
      env,
      ctx,
    );
    expect(fav.status).toBe(301);
    expect(fav.headers.get("location")).toBe(
      "https://webtorrent-drop.kinlan-test.workers.dev/favicon.svg",
    );

    const ex = await worker.fetch(
      new Request("https://webtorrent-drop.kinlan-test.workers.dev/examples/manifest.json"),
      env,
      ctx,
    );
    expect(ex.status).toBe(200);

    const traversal = await worker.fetch(
      new Request("https://webtorrent-drop.kinlan-test.workers.dev/examples/%2e%2e/worker.ts"),
      env,
      ctx,
    );
    expect(traversal.status).toBe(404);
  });

  it("gates host-mode infohash requests: 404 unregistered -> 200 registered -> 451 blocked", async () => {
    const { env, ctx } = createTestEnv();
    const hostUrl = `https://${HEX_HASH}.unhosted.dev/`;

    // Unregistered -> 404
    const unreg = await worker.fetch(new Request(hostUrl), env, ctx);
    expect(unreg.status).toBe(404);
    expect(await unreg.text()).toContain("Nothing is hosted at this address");

    // Register -> 200 viewer.html
    const regRes = await registerTestSite(env, ctx, HEX_HASH);
    expect(regRes.status).toBe(204);

    const ok = await worker.fetch(new Request(hostUrl), env, ctx);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("reporting-endpoints")).toBe('default="/_report"');
    expect(ok.headers.get("content-security-policy-report-only")).toContain("report-to default");
    expect(await ok.text()).toContain("Connecting to the swarm");

    // Block via /_admin -> 451
    const blockRes = await worker.fetch(
      new Request("https://unhosted.dev/_admin", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-admin-token": "test-admin-secret-token",
        },
        body: new URLSearchParams({
          action: "block",
          infohash: HEX_HASH,
          reason: "test takedown",
        }),
      }),
      env,
      ctx,
    );
    expect(blockRes.status).toBe(303);

    const blocked = await worker.fetch(new Request(hostUrl), env, ctx);
    expect(blocked.status).toBe(451);
    expect(await blocked.text()).toContain("This site has been taken down");
  });

  it("gates path-mode infohash requests (hex & base32): 404 -> 200 -> 451", async () => {
    const { env, ctx } = createTestEnv();
    const pathUrl = `https://webtorrent-drop.kinlan-test.workers.dev/${BASE32_HASH}/sub/page.html`;

    const unreg = await worker.fetch(new Request(pathUrl), env, ctx);
    expect(unreg.status).toBe(404);

    const reg = await registerTestSite(env, ctx, BASE32_HASH);
    expect(reg.status).toBe(204);

    const ok = await worker.fetch(new Request(pathUrl), env, ctx);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain("overlay__box");

    // Block and verify 451
    await worker.fetch(
      new Request("https://webtorrent-drop.kinlan-test.workers.dev/_admin", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-admin-token": "test-admin-secret-token",
        },
        body: new URLSearchParams({ action: "block", infohash: BASE32_HASH }),
      }),
      env,
      ctx,
    );
    const blocked = await worker.fetch(new Request(pathUrl), env, ctx);
    expect(blocked.status).toBe(451);

    // Unblock and verify 200 returns
    await worker.fetch(
      new Request("https://webtorrent-drop.kinlan-test.workers.dev/_admin", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-admin-token": "test-admin-secret-token",
        },
        body: new URLSearchParams({ action: "unblock", infohash: BASE32_HASH }),
      }),
      env,
      ctx,
    );
    const unblocked = await worker.fetch(new Request(pathUrl), env, ctx);
    expect(unblocked.status).toBe(200);
  });

  it("validates /_register payloads and enforces first-writer-wins owner key", async () => {
    const { env, ctx } = createTestEnv();

    // Bad infohash -> 400
    const badHash = await worker.fetch(
      new Request("https://webtorrent-drop.kinlan-test.workers.dev/_register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ infoHash: "not-a-hash", ownerKeyHash: "abc", meta: {} }),
      }),
      env,
      ctx,
    );
    expect(badHash.status).toBe(400);

    // Disallowed extension -> 422
    const badMeta = await worker.fetch(
      new Request("https://webtorrent-drop.kinlan-test.workers.dev/_register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          infoHash: HEX_HASH,
          ownerKeyHash: await sha256Hex("key-1"),
          meta: { count: 1, bytes: 100, hasIndex: true, exts: ["html", "mkv"] },
        }),
      }),
      env,
      ctx,
    );
    expect(badMeta.status).toBe(422);

    // First registration wins
    expect((await registerTestSite(env, ctx, HEX_HASH, "key-1")).status).toBe(204);
    expect((await registerTestSite(env, ctx, HEX_HASH, "attacker-key")).status).toBe(204);

    // Original key can access /_site, attacker key gets 403
    const okLog = await worker.fetch(
      new Request(
        `https://webtorrent-drop.kinlan-test.workers.dev/_site?hash=${HEX_HASH}&key=key-1`,
      ),
      env,
      ctx,
    );
    expect(okLog.status).toBe(200);

    const deniedLog = await worker.fetch(
      new Request(
        `https://webtorrent-drop.kinlan-test.workers.dev/_site?hash=${HEX_HASH}&key=attacker-key`,
      ),
      env,
      ctx,
    );
    expect(deniedLog.status).toBe(403);
  });

  it("ingests /_beacon and /_report, truncates IPs, and enforces /_admin auth (401/200)", async () => {
    const { env, ctx, flushWaitUntil } = createTestEnv();
    await registerTestSite(env, ctx, HEX_HASH, "owner-1");

    // Unauthenticated /_admin -> 401
    const unauthHtml = await worker.fetch(
      new Request("https://webtorrent-drop.kinlan-test.workers.dev/_admin"),
      env,
      ctx,
    );
    expect(unauthHtml.status).toBe(401);

    const unauthJson = await worker.fetch(
      new Request("https://webtorrent-drop.kinlan-test.workers.dev/_admin?format=json"),
      env,
      ctx,
    );
    expect(unauthJson.status).toBe(401);

    // Wrong token -> 401
    const wrongTok = await worker.fetch(
      new Request("https://webtorrent-drop.kinlan-test.workers.dev/_admin", {
        headers: { "x-admin-token": "wrong-token" },
      }),
      env,
      ctx,
    );
    expect(wrongTok.status).toBe(401);

    // POST /_beacon
    const beaconRes = await worker.fetch(
      new Request("https://webtorrent-drop.kinlan-test.workers.dev/_beacon", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "203.0.113.42",
          referer: "https://webtorrent-drop.kinlan-test.workers.dev/?secret=leak",
        },
        body: JSON.stringify([
          { event: "seed-ready", infoHash: HEX_HASH, files: 3 },
          { event: "view-start", infoHash: HEX_HASH },
        ]),
      }),
      env,
      ctx,
    );
    expect(beaconRes.status).toBe(204);

    // POST /_report
    const reportRes = await worker.fetch(
      new Request("https://webtorrent-drop.kinlan-test.workers.dev/_report", {
        method: "POST",
        headers: {
          "content-type": "application/reports+json",
          "cf-connecting-ip": "2001:db8:85a3::8a2e:370:7334",
        },
        body: JSON.stringify([{ type: "csp-violation", body: { blockedURL: "https://evil.test" } }]),
      }),
      env,
      ctx,
    );
    expect(reportRes.status).toBe(204);
    await flushWaitUntil();

    // Oversized body -> 413
    const bigRes = await worker.fetch(
      new Request("https://webtorrent-drop.kinlan-test.workers.dev/_beacon", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "x".repeat(40 * 1024),
      }),
      env,
      ctx,
    );
    expect(bigRes.status).toBe(413);

    // Authenticated /_admin JSON -> 200
    const authJsonRes = await worker.fetch(
      new Request("https://webtorrent-drop.kinlan-test.workers.dev/_admin?format=json", {
        headers: { "x-admin-token": "test-admin-secret-token" },
      }),
      env,
      ctx,
    );
    expect(authJsonRes.status).toBe(200);
    const data = (await authJsonRes.json()) as {
      count: number;
      total: number;
      events: Array<{ kind: string; ipPrefix: string; ref: string }>;
    };
    expect(data.total).toBe(3);
    expect(data.events.some((e) => e.ipPrefix === "203.0.0.0/16" && e.ref.endsWith("/"))).toBe(
      true,
    );
    expect(data.events.some((e) => e.ipPrefix === "2001:db8:85a3::/48")).toBe(true);

    // Filter by kind=report
    const reportOnly = await worker.fetch(
      new Request(
        "https://webtorrent-drop.kinlan-test.workers.dev/_admin?kind=report&format=json",
        { headers: { authorization: "Bearer test-admin-secret-token" } },
      ),
      env,
      ctx,
    );
    expect(reportOnly.status).toBe(200);
    const repData = (await reportOnly.json()) as { total: number; events: Array<{ kind: string }> };
    expect(repData.total).toBe(1);
    expect(repData.events[0].kind).toBe("report");

    // Cookie login flow
    const loginRes = await worker.fetch(
      new Request("https://webtorrent-drop.kinlan-test.workers.dev/_admin", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ password: "test-admin-secret-token" }),
      }),
      env,
      ctx,
    );
    expect(loginRes.status).toBe(303);
    const cookie = loginRes.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("__Host-wtd_admin=");
    const sidPair = cookie.split(";")[0];

    const adminHtmlRes = await worker.fetch(
      new Request("https://webtorrent-drop.kinlan-test.workers.dev/_admin", {
        headers: { cookie: sidPair },
      }),
      env,
      ctx,
    );
    expect(adminHtmlRes.status).toBe(200);
    expect(await adminHtmlRes.text()).toContain("unhosted.dev telemetry");
  });

  it("checks helper utilities (truncateIp and validateSite)", () => {
    expect(truncateIp("192.168.12.34")).toBe("192.168.0.0/16");
    expect(truncateIp("::ffff:10.20.30.40")).toBe("10.20.0.0/16");
    expect(truncateIp("2a00:1450:4009:81f::200e")).toBe("2a00:1450:4009::/48");
    expect(validateSite({ count: 0, hasIndex: true })).toEqual({ ok: false, reason: "no files" });
    expect(validateSite({ count: 5, hasIndex: false })).toEqual({
      ok: false,
      reason: "no index.html",
    });
    expect(validateSite({ count: 5, bytes: 1000, hasIndex: true, exts: ["html", "js"] })).toEqual({
      ok: true,
    });
  });
});
