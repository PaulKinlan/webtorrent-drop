import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addOwnTracker, formatBytes, ownTrackerUrl, TRACKERS, trackersFor } from "../static/common.js";
import {
  bindSeedHud,
  createTrackerBook,
  formatRate,
  formatSwarm,
  plural,
  summarizeTrackers,
  TRACKER_GRACE_MS,
  trackerLabel,
} from "../static/hud.js";
import { encodeQR, qrToSvgPath } from "../static/qr.js";
import { createWakeLock, wakeLockSupported } from "../static/wakelock.js";

const HASH = "0123456789abcdef0123456789abcdef01234567";
// Node has no DOM lib types; these stand in for Location / Document / Navigator.
type Location = { protocol: string; host: string };
type Document = EventTarget & { visibilityState?: string };
type Navigator = Record<string, unknown>;
const APEX = { protocol: "https:", host: "unhosted.dev" } as Location;
const SUB = { protocol: "https:", host: `${HASH}.unhosted.dev` } as Location;
const DEV = { protocol: "http:", host: "localhost:8787" } as Location;
const OWN = `wss://unhosted.dev/_tracker/${HASH}`;

describe("own tracker URLs (static/common.js)", () => {
  it("builds wss://<host>/_tracker/<infohash> (ws: on plain-http dev) and rejects bad hashes", () => {
    expect(ownTrackerUrl(HASH.toUpperCase(), APEX)).toBe(OWN);
    expect(ownTrackerUrl(HASH, SUB)).toBe(`wss://${HASH}.unhosted.dev/_tracker/${HASH}`);
    expect(ownTrackerUrl(HASH, DEV)).toBe(`ws://localhost:8787/_tracker/${HASH}`);
    expect(ownTrackerUrl("nope", APEX)).toBeNull();
    expect(ownTrackerUrl(HASH, undefined as unknown as Location)).toBeNull();
  });

  it("puts the built-in tracker FIRST with the public trackers as fallback", () => {
    expect(trackersFor(HASH, APEX)).toEqual([OWN, ...TRACKERS]);
    expect(trackersFor("bad", APEX)).toEqual(TRACKERS);
    expect(TRACKERS.every((t: string) => t.startsWith("wss://"))).toBe(true);
  });

  it("prepends the own tracker on the torrent's infoHash event, before discovery", () => {
    const torrent = Object.assign(new EventEmitter(), {
      infoHash: undefined as string | undefined,
      announce: [] as string[],
      discovery: null,
    });
    expect(addOwnTracker(torrent, APEX)).toBe(torrent);
    // WebTorrent builds `announce` from opts, then emits infoHash, then starts discovery.
    torrent.announce = [...TRACKERS];
    torrent.infoHash = HASH;
    torrent.emit("infoHash", HASH);
    expect(torrent.announce).toEqual([OWN, ...TRACKERS]);
    // Idempotent when the hash is already known and discovery has not started.
    addOwnTracker(torrent, APEX);
    expect(torrent.announce.filter((u) => u === OWN)).toHaveLength(1);
  });

  it("is a no-op once discovery has already started", () => {
    const torrent = Object.assign(new EventEmitter(), {
      infoHash: HASH,
      announce: [...TRACKERS],
      discovery: {},
    });
    addOwnTracker(torrent, APEX);
    expect(torrent.announce).toEqual(TRACKERS);
    expect(addOwnTracker(null, APEX)).toBeNull();
  });
});

describe("seed health HUD (static/hud.js)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("formats counts, rates, labels and swarm", () => {
    expect(plural(1, "peer")).toBe("1 peer");
    expect(plural(3, "peer")).toBe("3 peers");
    expect(formatRate(2048, formatBytes)).toBe("2.0 kB/s");
    expect(formatRate(NaN, formatBytes)).toBe("0 B/s");
    expect(formatRate(-5, formatBytes)).toBe("0 B/s");
    expect(trackerLabel(OWN, OWN)).toBe("built-in");
    expect(trackerLabel("wss://tracker.webtorrent.dev", OWN)).toBe("tracker.webtorrent.dev");
    expect(trackerLabel("::bad::", OWN)).toBe("::bad::");
    expect(formatSwarm(null)).toBe("—");
    expect(formatSwarm({ complete: 2, incomplete: 5 })).toBe("2 seeding · 5 downloading");
  });

  it("summarizes tracker reachability: connecting → fallback/down → ok", () => {
    const seen = new Map();
    expect(summarizeTrackers(seen, OWN, 0).state).toBe("connecting");
    expect(summarizeTrackers(seen, OWN, TRACKER_GRACE_MS).state).toBe("down");

    seen.set("wss://tracker.webtorrent.dev", { complete: 1, incomplete: 4, at: 0 });
    expect(summarizeTrackers(seen, OWN, 10)).toMatchObject({
      state: "connecting",
      text: "1 public tracker (built-in connecting)",
    });
    expect(summarizeTrackers(seen, OWN, TRACKER_GRACE_MS)).toMatchObject({
      state: "fallback",
      text: "1 public tracker (built-in unreachable)",
      swarm: { complete: 1, incomplete: 4 },
    });

    seen.set(OWN, { complete: 2, incomplete: 1, at: 0 });
    expect(summarizeTrackers(seen, OWN, 1)).toEqual({
      state: "ok",
      text: "Built-in tracker connected + 1 public tracker",
      swarm: { complete: 2, incomplete: 1 }, // own tracker's view wins
    });
  });

  it("records only well-formed tracker updates", () => {
    let t = 0;
    const book = createTrackerBook(OWN, () => t);
    book.record(null);
    book.record({ complete: 1 });
    expect(book.seen.size).toBe(0);
    book.record({ announce: OWN, complete: "3", incomplete: undefined });
    t = 5;
    expect(book.summary()).toMatchObject({ state: "ok", swarm: { complete: 3, incomplete: 0 } });
  });

  it("binds to a seeding torrent and its tracker client, and unbinds cleanly", () => {
    vi.useFakeTimers();
    const el = () => ({ textContent: "", dataset: {} as Record<string, string>, hidden: true });
    const els = {
      root: el(),
      peers: el(),
      tracker: el(),
      uploaded: el(),
      rate: el(),
      swarm: el(),
    };
    const trackerClient = new EventEmitter();
    const torrent = Object.assign(new EventEmitter(), {
      numPeers: 0,
      uploaded: 0,
      uploadSpeed: 0,
      discovery: { tracker: trackerClient },
    });
    const stop = bindSeedHud(els as never, torrent, { ownUrl: OWN, formatBytes });
    expect(els.root.hidden).toBe(false);
    expect(els.tracker.dataset.state).toBe("connecting");

    trackerClient.emit("update", { announce: OWN, complete: 1, incomplete: 2 });
    expect(els.tracker.textContent).toBe("Built-in tracker connected");
    expect(els.tracker.dataset.state).toBe("ok");
    expect(els.swarm.textContent).toBe("1 seeding · 2 downloading");

    torrent.numPeers = 2;
    torrent.uploaded = 4096;
    torrent.uploadSpeed = 1024;
    torrent.emit("upload");
    expect(els.peers.textContent).toBe("2");
    expect(els.uploaded.textContent).toBe("4.0 kB");
    expect(els.rate.textContent).toBe("1.0 kB/s");

    torrent.numPeers = 3;
    vi.advanceTimersByTime(1000);
    expect(els.peers.textContent).toBe("3");

    stop();
    expect(torrent.listenerCount("wire")).toBe(0);
    expect(torrent.listenerCount("upload")).toBe(0);
    expect(trackerClient.listenerCount("update")).toBe(0);
  });
});

/** Fake Screen Wake Lock API + document visibility. */
function fakeWakeEnv({ deny = false } = {}) {
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const sentinels: Array<EventTarget & { released: boolean; release(): Promise<void> }> = [];
  const nav = {
    wakeLock: {
      request: vi.fn(async (type: string) => {
        expect(type).toBe("screen");
        if (deny) throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
        const s = Object.assign(new EventTarget(), {
          released: false,
          async release() {
            if (s.released) return;
            s.released = true;
            s.dispatchEvent(new Event("release"));
          },
        });
        sentinels.push(s);
        return s;
      }),
    },
  };
  const hide = () => {
    doc.visibilityState = "hidden";
    // Browsers release screen locks when the page is hidden.
    for (const s of sentinels) void s.release();
    doc.dispatchEvent(new Event("visibilitychange"));
  };
  const show = () => {
    doc.visibilityState = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));
  };
  return { doc, nav, sentinels, hide, show };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("keep tab awake (static/wakelock.js)", () => {
  it("reports unsupported environments and refuses to enable", async () => {
    expect(wakeLockSupported({} as Navigator)).toBe(false);
    expect(wakeLockSupported(undefined)).toBe(false);
    const wl = createWakeLock({ nav: {} as Navigator, doc: new EventTarget() as Document });
    expect(wl.supported).toBe(false);
    expect(await wl.enable()).toBe(false);
    expect(wl.enabled).toBe(false);
  });

  it("acquires on enable, re-acquires on visibilitychange, and releases on disable", async () => {
    const env = fakeWakeEnv();
    const changes: Array<{ enabled: boolean; active: boolean }> = [];
    const wl = createWakeLock({
      nav: env.nav as unknown as Navigator,
      doc: env.doc as unknown as Document,
      onChange: (s: { enabled: boolean; active: boolean }) => changes.push(s),
    });
    expect(wl.supported).toBe(true);
    expect(await wl.enable()).toBe(true);
    expect(wl.active).toBe(true);
    expect(env.nav.wakeLock.request).toHaveBeenCalledTimes(1);

    env.hide();
    await tick();
    expect(wl.active).toBe(false);
    expect(wl.enabled).toBe(true); // still opted in
    expect(env.nav.wakeLock.request).toHaveBeenCalledTimes(1); // not while hidden

    env.show();
    await tick();
    expect(wl.active).toBe(true);
    expect(env.nav.wakeLock.request).toHaveBeenCalledTimes(2);

    await wl.disable();
    expect(wl.active).toBe(false);
    expect(env.sentinels.every((s) => s.released)).toBe(true);
    env.show();
    await tick();
    expect(env.nav.wakeLock.request).toHaveBeenCalledTimes(2); // opted out: no re-acquire
    expect(changes.at(-1)).toMatchObject({ enabled: false, active: false });
  });

  it("surfaces a denied request and turns itself off", async () => {
    const env = fakeWakeEnv({ deny: true });
    let last: { enabled: boolean; error: Error | null } | null = null;
    const wl = createWakeLock({
      nav: env.nav as unknown as Navigator,
      doc: env.doc as unknown as Document,
      onChange: (s: { enabled: boolean; error: Error | null }) => (last = s),
    });
    expect(await wl.enable()).toBe(false);
    expect(wl.enabled).toBe(false);
    expect(last!.error?.name).toBe("NotAllowedError");
  });

  it("stops listening for visibility changes after destroy()", async () => {
    const env = fakeWakeEnv();
    const wl = createWakeLock({
      nav: env.nav as unknown as Navigator,
      doc: env.doc as unknown as Document,
    });
    await wl.enable();
    await wl.destroy();
    env.show();
    await tick();
    expect(env.nav.wakeLock.request).toHaveBeenCalledTimes(1);
  });
});

describe("static wiring invariants", () => {
  const staticDir = resolve(process.cwd(), "static");
  const read = (f: string) => readFileSync(resolve(staticDir, f), "utf8");

  it("service worker CSP allows the site's own wss:// tracker origin (ws:// on http dev)", () => {
    const evalCsp = (href: string) => {
      const ctx = vm.createContext({
        self: { location: new URL(href), addEventListener() {}, skipWaiting() {} },
        console: { log() {} },
        URL,
      });
      return vm.runInContext(`${read("sw.js")}\n;SERVED_CSP`, ctx) as string;
    };
    const csp = evalCsp(`https://${HASH}.unhosted.dev/`);
    const connect = csp.split("; ").find((d) => d.startsWith("connect-src"))!;
    expect(connect.split(" ")).toEqual([
      "connect-src",
      "'self'",
      `wss://${HASH}.unhosted.dev`,
      ...TRACKERS,
    ]);
    expect(evalCsp("http://localhost:8787/")).toContain("connect-src 'self' ws://localhost:8787 ");
  });

  it("viewer and reseed announce to trackersFor(hash); the drop page adds its own tracker", () => {
    expect(read("viewer.js")).toContain("announce: trackersFor(hash)");
    expect(read("reseed.js")).toContain("announce: trackersFor(hash)");
    const app = read("app.js");
    expect(app.match(/addOwnTracker\(/g)?.length).toBe(2); // drop seed + __wtdSeed
    expect(app).toContain("announce: trackersFor(infoHash)");
  });

  it("drop page has the HUD, a hidden-by-default wake toggle, and an accessible QR dialog", () => {
    const html = read("index.html");
    expect(html).toMatch(/<section id="hud"[^>]*hidden/);
    expect(html).toMatch(/<label class="toggle" id="wakeToggle" hidden>/);
    expect(html).toMatch(/id="wakeLock"[^>]*role="switch"/);
    // QR button sits right after Copy, and controls a labelled modal dialog.
    expect(html).toMatch(/id="copy"[\s\S]*?<\/button>\s*<button[\s\S]*?id="qrBtn"/);
    expect(html).toMatch(/id="qrBtn"[\s\S]*?aria-haspopup="dialog"[\s\S]*?aria-controls="qrDialog"/);
    expect(html).toMatch(/<dialog id="qrDialog"[^>]*aria-labelledby="qrTitle"/);
    expect(html).toMatch(/id="qrClose"[^>]*autofocus/);
    // No third-party script/CDN.
    expect(html).not.toMatch(/<script[^>]+src="https?:/);
  });

  it("renders a scannable-size QR for a real share URL with zero dependencies", () => {
    const url = `https://${HASH}.unhosted.dev/`;
    const qr = encodeQR(url, { ecc: "M" });
    expect(qr.version).toBeLessThanOrEqual(4);
    expect(qrToSvgPath(qr)).toMatch(/^M\d+ \d+h1v1h-1z/);
    expect(read("qr.js")).not.toMatch(/^\s*import\s/m);
  });
});
