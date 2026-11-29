import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TRACKER_ROOM_HEADER, WebTorrentTracker } from "../src/tracker";
import {
  ANNOUNCE_INTERVAL_S,
  base32ToHex,
  binaryToHex,
  CLOSE_EXPIRED,
  CLOSE_POLICY,
  CLOSE_REPLACED,
  CLOSE_TOO_BIG,
  hexToBinary,
  MAX_MESSAGE_BYTES,
  MAX_OFFERS,
  normalizeInfoHash,
  parseTrackerMessage,
  type PeerRecord,
  type RoomHost,
  TrackerRoom,
} from "../src/tracker-protocol";
import worker from "../src/worker";
import { createTestEnv } from "./helpers/test-env";

const ROOM = "0123456789abcdef0123456789abcdef01234567";
const OTHER = "fedcba9876543210fedcba9876543210fedcba98";
const ROOM_BIN = hexToBinary(ROOM);
const PEER_A = "a".repeat(40);
const PEER_B = "b".repeat(40);
const PEER_C = "c".repeat(40);
const OFFER_1 = "1".repeat(40);
const OFFER_2 = "2".repeat(40);

/** A fake hibernatable socket: records sends/closes and stores a structured-clone attachment. */
class FakeSocket {
  sent: Array<Record<string, unknown>> = [];
  closed: { code?: number; reason?: string } | null = null;
  readyState = 1;
  failSends = false;
  private att: unknown = null;
  constructor(readonly name: string) {}
  send(msg: string) {
    if (this.failSends || this.readyState !== 1) throw new Error("socket closed");
    this.sent.push(JSON.parse(msg));
  }
  close(code?: number, reason?: string) {
    this.closed = { code, reason };
    this.readyState = 3;
  }
  serializeAttachment(v: unknown) {
    this.att = structuredClone(v);
  }
  deserializeAttachment() {
    return structuredClone(this.att);
  }
  last() {
    return this.sent[this.sent.length - 1];
  }
}

function makeRoom(opts: { maxPeers?: number; now?: () => number } = {}) {
  const sockets: FakeSocket[] = [];
  const peers = new Map<FakeSocket, PeerRecord | null>();
  let downloaded = 0;
  const host: RoomHost<FakeSocket> = {
    sockets: () => sockets.filter((s) => s.readyState === 1),
    getPeer: (ws) => peers.get(ws) ?? null,
    setPeer: (ws, p) => void peers.set(ws, p),
    downloaded: () => downloaded,
    recordCompleted: () => void downloaded++,
  };
  const room = new TrackerRoom(host, ROOM, { random: () => 0, ...opts });
  const connect = (name: string) => {
    const s = new FakeSocket(name);
    sockets.push(s);
    return s;
  };
  return { room, connect, peers };
}

function announce(fields: Record<string, unknown> = {}) {
  return JSON.stringify({
    action: "announce",
    info_hash: ROOM_BIN,
    peer_id: hexToBinary(PEER_A),
    event: "started",
    left: 100,
    uploaded: 0,
    downloaded: 0,
    numwant: 0,
    ...fields,
  });
}

const sdpOffer = (n: number) => ({ type: "offer", sdp: `v=0\r\no=- ${n} 2 IN IP4 127.0.0.1\r\n` });
const sdpAnswer = { type: "answer", sdp: "v=0\r\no=- answer 2 IN IP4 127.0.0.1\r\n" };

describe("tracker-protocol encoding helpers", () => {
  it("round-trips hex and 20-byte binary strings, including high and NUL bytes", () => {
    const hex = "00ff7f80" + "01".repeat(16);
    const bin = hexToBinary(hex);
    expect(bin).toHaveLength(20);
    expect(binaryToHex(bin)).toBe(hex);
    expect(binaryToHex("short")).toBeNull();
    expect(binaryToHex("\u0100".repeat(20))).toBeNull(); // code point > 0xff is not a byte
    expect(binaryToHex(42)).toBeNull();
  });

  it("normalizes hex and base32 infohashes to lowercase hex", () => {
    expect(normalizeInfoHash(ROOM.toUpperCase())).toBe(ROOM);
    // base32 "AAAA…" (32 chars) is twenty zero bytes; "7777…" is twenty 0xff bytes.
    expect(base32ToHex("a".repeat(32))).toBe("0".repeat(40));
    expect(normalizeInfoHash("7".repeat(32))).toBe("f".repeat(40));
    expect(normalizeInfoHash("not-a-hash")).toBeNull();
    expect(normalizeInfoHash(null)).toBeNull();
  });
});

describe("parseTrackerMessage bounds and validation", () => {
  it("parses a WebTorrent announce with offers", () => {
    const res = parseTrackerMessage(
      announce({ offers: [{ offer: sdpOffer(1), offer_id: hexToBinary(OFFER_1) }], numwant: 1 }),
    );
    expect(res.ok).toBe(true);
    if (!res.ok || res.msg.action !== "announce") throw new Error("expected announce");
    expect(res.msg.infoHash).toBe(ROOM);
    expect(res.msg.peerId).toBe(PEER_A);
    expect(res.msg.offers).toHaveLength(1);
    expect(res.msg.event).toBe("started");
  });

  it("accepts ArrayBuffer frames as UTF-8 JSON", () => {
    const buf = new TextEncoder().encode(announce()).buffer as ArrayBuffer;
    expect(parseTrackerMessage(buf).ok).toBe(true);
  });

  it("rejects oversized, non-JSON, non-object and unknown-action frames as fatal", () => {
    const big = parseTrackerMessage("x".repeat(MAX_MESSAGE_BYTES + 1));
    expect(big).toMatchObject({ ok: false, fatal: true });
    expect(parseTrackerMessage("{not json")).toMatchObject({ ok: false, fatal: true });
    expect(parseTrackerMessage("[1,2]")).toMatchObject({ ok: false, fatal: true });
    expect(parseTrackerMessage('"str"')).toMatchObject({ ok: false, fatal: true });
    expect(parseTrackerMessage('{"action":"nope"}')).toMatchObject({ ok: false, fatal: true });
    const badUtf8 = new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]).buffer as ArrayBuffer;
    expect(parseTrackerMessage(badUtf8)).toMatchObject({ ok: false, fatal: true });
  });

  it("rejects malformed announce fields without being fatal", () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ info_hash: "short" }, "invalid info_hash"],
      [{ peer_id: 7 }, "invalid peer_id"],
      [{ event: "explode" }, "invalid event"],
      [{ offers: "nope" }, "offers must be an array"],
      [{ offers: [{ offer: { type: "answer", sdp: "x" }, offer_id: hexToBinary(OFFER_1) }] }, "invalid offer"],
      [{ offers: [{ offer: sdpOffer(1), offer_id: "short" }] }, "invalid offer_id"],
      [{ offers: [{ offer: { type: "offer", sdp: "x".repeat(17 * 1024) }, offer_id: hexToBinary(OFFER_1) }] }, "invalid offer"],
      [{ answer: sdpAnswer, to_peer_id: "x", offer_id: hexToBinary(OFFER_1) }, "invalid to_peer_id"],
      [{ answer: { type: "offer", sdp: "x" }, to_peer_id: hexToBinary(PEER_B), offer_id: hexToBinary(OFFER_1) }, "invalid answer"],
      [{ answer: sdpAnswer, to_peer_id: hexToBinary(PEER_B), offer_id: 5 }, "invalid offer_id"],
    ];
    for (const [fields, error] of cases) {
      expect(parseTrackerMessage(announce(fields))).toMatchObject({ ok: false, fatal: false, error });
    }
  });

  it("caps relayed offers at MAX_OFFERS and treats a missing/NaN left as Infinity", () => {
    const offers = Array.from({ length: MAX_OFFERS + 5 }, (_, i) => ({
      offer: sdpOffer(i),
      offer_id: hexToBinary(i.toString(16).padStart(40, "0")),
    }));
    const res = parseTrackerMessage(announce({ offers, left: "nan" }));
    if (!res.ok || res.msg.action !== "announce") throw new Error("expected announce");
    expect(res.msg.offers).toHaveLength(MAX_OFFERS);
    expect(res.msg.left).toBe(Infinity);
  });

  it("parses scrape with a single, list, or missing info_hash", () => {
    expect(parseTrackerMessage(JSON.stringify({ action: "scrape" }))).toMatchObject({
      ok: true,
      msg: { infoHashes: [] },
    });
    const one = parseTrackerMessage(JSON.stringify({ action: "scrape", info_hash: ROOM_BIN }));
    expect(one).toMatchObject({ ok: true, msg: { infoHashes: [{ hex: ROOM }] } });
    const bad = parseTrackerMessage(JSON.stringify({ action: "scrape", info_hash: ["x"] }));
    expect(bad).toMatchObject({ ok: false, fatal: false });
    const many = parseTrackerMessage(
      JSON.stringify({ action: "scrape", info_hash: Array(51).fill(ROOM_BIN) }),
    );
    expect(many).toMatchObject({ ok: false, error: "too many info_hash values" });
  });
});

describe("TrackerRoom protocol", () => {
  it("answers an announce with interval, binary info_hash and swarm counts", () => {
    const { room, connect } = makeRoom();
    const a = connect("a");
    room.handleMessage(a, announce());
    expect(a.last()).toEqual({
      action: "announce",
      interval: ANNOUNCE_INTERVAL_S,
      info_hash: ROOM_BIN,
      complete: 0,
      incomplete: 1,
    });
  });

  it("relays a two-peer offer/answer SDP exchange with binary ids intact", () => {
    const { room, connect } = makeRoom();
    const seeder = connect("seeder");
    const leecher = connect("leecher");

    // Seeder announces first (left: 0 → complete), with no one to offer to yet.
    room.handleMessage(
      seeder,
      announce({
        peer_id: hexToBinary(PEER_A),
        left: 0,
        offers: [{ offer: sdpOffer(0), offer_id: hexToBinary(OFFER_1) }],
      }),
    );
    expect(seeder.sent).toHaveLength(1);
    expect(seeder.last()).toMatchObject({ complete: 1, incomplete: 0 });

    // Leecher announces with an offer: it is relayed to the seeder.
    room.handleMessage(
      leecher,
      announce({
        peer_id: hexToBinary(PEER_B),
        left: 100,
        numwant: 1,
        offers: [{ offer: sdpOffer(2), offer_id: hexToBinary(OFFER_2) }],
      }),
    );
    expect(leecher.last()).toMatchObject({ action: "announce", complete: 1, incomplete: 1 });
    expect(seeder.last()).toEqual({
      action: "announce",
      offer: sdpOffer(2),
      offer_id: hexToBinary(OFFER_2),
      peer_id: hexToBinary(PEER_B),
      info_hash: ROOM_BIN,
    });

    // Seeder answers: relayed to the leecher only, and no announce response to the seeder.
    const seederSends = seeder.sent.length;
    room.handleMessage(
      seeder,
      JSON.stringify({
        action: "announce",
        info_hash: ROOM_BIN,
        peer_id: hexToBinary(PEER_A),
        to_peer_id: hexToBinary(PEER_B),
        answer: sdpAnswer,
        offer_id: hexToBinary(OFFER_2),
      }),
    );
    expect(seeder.sent).toHaveLength(seederSends);
    expect(leecher.last()).toEqual({
      action: "announce",
      answer: sdpAnswer,
      offer_id: hexToBinary(OFFER_2),
      peer_id: hexToBinary(PEER_A),
      info_hash: ROOM_BIN,
    });
    // The answer did not flip the seeder to incomplete.
    expect(room.stats()).toMatchObject({ complete: 1, incomplete: 1 });
  });

  it("never relays an offer back to its sender and spreads offers across distinct peers", () => {
    const { room, connect } = makeRoom();
    const [a, b, c] = [connect("a"), connect("b"), connect("c")];
    room.handleMessage(a, announce({ peer_id: hexToBinary(PEER_A) }));
    room.handleMessage(b, announce({ peer_id: hexToBinary(PEER_B) }));
    const offers = [0, 1, 2, 3].map((i) => ({
      offer: sdpOffer(i),
      offer_id: hexToBinary(String(i).repeat(40)),
    }));
    room.handleMessage(c, announce({ peer_id: hexToBinary(PEER_C), offers }));
    const relayedTo = [a, b].map((s) => s.sent.filter((m) => m.offer).length);
    expect(relayedTo).toEqual([1, 1]); // 2 eligible peers, 4 offers → one each
    expect(c.sent.filter((m) => m.offer)).toHaveLength(0);
  });

  it("serves scrape for the room and zeros for other hashes", () => {
    const { room, connect } = makeRoom();
    const a = connect("a");
    room.handleMessage(a, announce({ left: 0 }));
    room.handleMessage(a, JSON.stringify({ action: "scrape" }));
    expect(a.last()).toEqual({
      action: "scrape",
      files: { [ROOM_BIN]: { complete: 1, incomplete: 0, downloaded: 0 } },
      flags: { min_request_interval: ANNOUNCE_INTERVAL_S },
    });
    room.handleMessage(
      a,
      JSON.stringify({ action: "scrape", info_hash: [ROOM_BIN, hexToBinary(OTHER)] }),
    );
    const files = a.last().files as Record<string, unknown>;
    expect(files[hexToBinary(OTHER)]).toEqual({ complete: 0, incomplete: 0, downloaded: 0 });
    expect(files[ROOM_BIN]).toMatchObject({ complete: 1 });
  });

  it("counts completed events once in the scrape downloaded total", () => {
    const { room, connect } = makeRoom();
    const a = connect("a");
    room.handleMessage(a, announce({ left: 50 }));
    room.handleMessage(a, announce({ event: "completed", left: 0 }));
    room.handleMessage(a, announce({ event: "completed", left: 0 }));
    expect(room.stats()).toEqual({ complete: 1, incomplete: 0, downloaded: 1 });
  });

  it("refuses announces for an info_hash this room does not serve", () => {
    const { room, connect } = makeRoom();
    const a = connect("a");
    room.handleMessage(a, announce({ info_hash: hexToBinary(OTHER) }));
    expect(a.last()).toEqual({
      action: "announce",
      "failure reason": "info_hash is not served by this tracker room",
      info_hash: hexToBinary(OTHER),
    });
    expect(room.stats().incomplete).toBe(0);
  });

  it("rejects peer_id changes on a connection and answers before announcing", () => {
    const { room, connect } = makeRoom();
    const a = connect("a");
    room.handleMessage(
      a,
      JSON.stringify({
        action: "announce",
        info_hash: ROOM_BIN,
        peer_id: hexToBinary(PEER_A),
        to_peer_id: hexToBinary(PEER_B),
        answer: sdpAnswer,
        offer_id: hexToBinary(OFFER_1),
      }),
    );
    expect(a.last()["failure reason"]).toBe("announce before answering offers");
    room.handleMessage(a, announce());
    room.handleMessage(a, announce({ peer_id: hexToBinary(PEER_B) }));
    expect(a.last()["failure reason"]).toBe("peer_id cannot change on an open connection");
  });

  it("sends a failure (and keeps the socket) for invalid fields; closes on fatal frames", () => {
    const { room, connect } = makeRoom();
    const a = connect("a");
    room.handleMessage(a, announce({ peer_id: "short" }));
    expect(a.last()).toEqual({
      "failure reason": "invalid peer_id",
      action: "announce",
      info_hash: ROOM_BIN,
    });
    expect(a.closed).toBeNull();

    room.handleMessage(a, "garbage");
    expect(a.last()).toEqual({ "failure reason": "invalid JSON" });
    expect(a.closed?.code).toBe(CLOSE_POLICY);

    const b = connect("b");
    room.handleMessage(b, "y".repeat(MAX_MESSAGE_BYTES + 10));
    expect(b.closed?.code).toBe(CLOSE_TOO_BIG);
  });

  it("enforces the per-room peer cap", () => {
    const { room, connect } = makeRoom({ maxPeers: 1 });
    const a = connect("a");
    const b = connect("b");
    room.handleMessage(a, announce({ peer_id: hexToBinary(PEER_A) }));
    room.handleMessage(b, announce({ peer_id: hexToBinary(PEER_B) }));
    expect(b.last()["failure reason"]).toBe("tracker room is full");
    expect(room.stats().incomplete).toBe(1);
  });

  it("removes a peer on stopped, close, and error, so it is never offered again", () => {
    const { room, connect } = makeRoom();
    const a = connect("a");
    const b = connect("b");
    room.handleMessage(a, announce({ peer_id: hexToBinary(PEER_A) }));
    room.handleMessage(b, announce({ peer_id: hexToBinary(PEER_B) }));
    expect(room.stats().incomplete).toBe(2);

    room.handleMessage(a, announce({ peer_id: hexToBinary(PEER_A), event: "stopped" }));
    expect(a.last()).toMatchObject({ action: "announce", incomplete: 1 });
    expect(room.stats().incomplete).toBe(1);

    room.handleClose(b);
    expect(room.stats().incomplete).toBe(0);

    // A new announcer with offers has nobody to offer to.
    const c = connect("c");
    room.handleMessage(
      c,
      announce({
        peer_id: hexToBinary(PEER_C),
        offers: [{ offer: sdpOffer(1), offer_id: hexToBinary(OFFER_1) }],
      }),
    );
    expect(a.sent.some((m) => m.offer)).toBe(false);
    expect(b.sent.some((m) => m.offer)).toBe(false);
  });

  it("replaces a stale socket when the same peer reconnects", () => {
    const { room, connect } = makeRoom();
    const old = connect("old");
    room.handleMessage(old, announce());
    const fresh = connect("fresh");
    room.handleMessage(fresh, announce());
    expect(old.closed?.code).toBe(CLOSE_REPLACED);
    expect(room.stats().incomplete).toBe(1);
  });

  it("evicts peers that stop re-announcing past the TTL", () => {
    let t = 1_000_000;
    const { room, connect } = makeRoom({ now: () => t });
    const a = connect("a");
    room.handleMessage(a, announce());
    t += ANNOUNCE_INTERVAL_S * 1000 * 3 + 1;
    expect(room.stats().incomplete).toBe(0);
    expect(a.closed?.code).toBe(CLOSE_EXPIRED);
  });

  it("drops a relay target whose send fails", () => {
    const { room, connect } = makeRoom();
    const a = connect("a");
    const b = connect("b");
    room.handleMessage(a, announce({ peer_id: hexToBinary(PEER_A) }));
    a.failSends = true;
    room.handleMessage(
      b,
      announce({
        peer_id: hexToBinary(PEER_B),
        offers: [{ offer: sdpOffer(1), offer_id: hexToBinary(OFFER_1) }],
      }),
    );
    expect(a.closed).not.toBeNull();
    expect(room.stats().incomplete).toBe(1);
  });
});

// ── The Durable Object itself, against a fake DurableObjectState ─────────────────────────

function fakeState() {
  const db = new DatabaseSync(":memory:");
  const sockets: FakeSocket[] = [];
  const state = {
    sockets,
    blockConcurrencyWhile: async (fn: () => Promise<unknown>) => fn(),
    acceptWebSocket: (ws: FakeSocket) => void sockets.push(ws),
    getWebSockets: () => sockets.filter((s) => s.readyState !== 3),
    storage: {
      sql: {
        exec(query: string, ...params: Array<string | number | null>) {
          const stmt = db.prepare(query);
          const isRead = /^\s*select/i.test(query);
          const rows = isRead ? stmt.all(...params) : (stmt.run(...params), []);
          return { toArray: () => rows };
        },
      },
    },
  };
  return state;
}

function makeDo() {
  const state = fakeState();
  const obj = new WebTorrentTracker(
    state as unknown as DurableObjectState,
    {} as Env,
  );
  /** Accept a socket the way fetch() does, without needing a real WebSocketPair. */
  const accept = (name: string) => {
    const ws = new FakeSocket(name);
    state.acceptWebSocket(ws);
    ws.serializeAttachment({ room: ROOM, peer: null });
    return ws as FakeSocket & WebSocket;
  };
  return { state, obj, accept };
}

describe("WebTorrentTracker Durable Object (hibernation handlers)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("upgrades via fetch(): accepts the server socket and stores the room attachment", async () => {
    const { state, obj } = makeDo();
    class FakePair {
      0 = new FakeSocket("client");
      1 = new FakeSocket("server");
    }
    class FakeResponse {
      status: number;
      webSocket: unknown;
      constructor(_body: unknown, init: { status: number; webSocket?: unknown }) {
        this.status = init.status;
        this.webSocket = init.webSocket;
      }
    }
    vi.stubGlobal("WebSocketPair", FakePair);
    vi.stubGlobal("Response", FakeResponse);
    const res = (await obj.fetch(
      new Request("https://x/_tracker", {
        headers: { upgrade: "websocket", [TRACKER_ROOM_HEADER]: ROOM.toUpperCase() },
      }),
    )) as unknown as FakeResponse;
    expect(res.status).toBe(101);
    expect((res.webSocket as FakeSocket).name).toBe("client");
    expect(state.sockets).toHaveLength(1);
    expect(state.sockets[0].name).toBe("server");
    expect(state.sockets[0].deserializeAttachment()).toEqual({ room: ROOM, peer: null });
  });

  it("rejects non-upgrade requests and missing rooms", async () => {
    const { obj } = makeDo();
    const plain = await obj.fetch(new Request("https://x/_tracker"));
    expect(plain.status).toBe(426);
    const noRoom = await obj.fetch(
      new Request("https://x/_tracker", { headers: { upgrade: "websocket" } }),
    );
    expect(noRoom.status).toBe(400);
  });

  it("runs announce → offer → answer → scrape through webSocketMessage", async () => {
    const { obj, accept } = makeDo();
    const a = accept("a");
    const b = accept("b");
    await obj.webSocketMessage(a, announce({ peer_id: hexToBinary(PEER_A), left: 0 }));
    await obj.webSocketMessage(
      b,
      announce({
        peer_id: hexToBinary(PEER_B),
        offers: [{ offer: sdpOffer(9), offer_id: hexToBinary(OFFER_1) }],
      }),
    );
    expect(a.last()).toMatchObject({ offer: sdpOffer(9), peer_id: hexToBinary(PEER_B) });
    await obj.webSocketMessage(
      a,
      JSON.stringify({
        action: "announce",
        info_hash: ROOM_BIN,
        peer_id: hexToBinary(PEER_A),
        to_peer_id: hexToBinary(PEER_B),
        answer: sdpAnswer,
        offer_id: hexToBinary(OFFER_1),
      }),
    );
    expect(b.last()).toMatchObject({ answer: sdpAnswer, peer_id: hexToBinary(PEER_A) });

    // The announced peer is persisted in the socket attachment (survives hibernation).
    expect((b.deserializeAttachment() as { peer: PeerRecord }).peer.id).toBe(PEER_B);

    await obj.webSocketMessage(b, announce({ peer_id: hexToBinary(PEER_B), event: "completed", left: 0 }));
    await obj.webSocketMessage(b, JSON.stringify({ action: "scrape" }));
    expect(b.last()).toMatchObject({
      action: "scrape",
      files: { [ROOM_BIN]: { complete: 2, incomplete: 0, downloaded: 1 } },
    });
    expect(await obj.getStats()).toEqual({ complete: 2, incomplete: 0, downloaded: 1 });
  });

  it("rebuilds state from attachments after a simulated hibernation wake", async () => {
    const first = makeDo();
    const a = first.accept("a");
    await first.obj.webSocketMessage(a, announce({ left: 0 }));
    // A brand-new instance over the same sockets/storage = the object woke from hibernation.
    const woke = new WebTorrentTracker(first.state as unknown as DurableObjectState, {} as Env);
    expect(await woke.getStats()).toMatchObject({ complete: 1, incomplete: 0 });
  });

  it("cleans up the peer on webSocketClose (echoing the close) and webSocketError", async () => {
    const { obj, accept } = makeDo();
    const a = accept("a");
    const b = accept("b");
    await obj.webSocketMessage(a, announce({ peer_id: hexToBinary(PEER_A) }));
    await obj.webSocketMessage(b, announce({ peer_id: hexToBinary(PEER_B) }));
    expect(await obj.getStats()).toMatchObject({ incomplete: 2 });

    await obj.webSocketClose(a, 1001, "going away");
    expect(a.closed).toEqual({ code: 1001, reason: "going away" });
    expect(await obj.getStats()).toMatchObject({ incomplete: 1 });

    const errSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    await obj.webSocketError(b, new Error("boom"));
    errSpy.mockRestore();
    expect((b.deserializeAttachment() as { peer: unknown }).peer).toBeNull();

    // 1006 has no close frame to echo: reply without a code.
    const c = accept("c");
    await obj.webSocketClose(c, 1006, "");
    expect(c.closed).toEqual({ code: undefined, reason: undefined });
  });

  it("closes sockets that carry no room attachment", async () => {
    const { obj, state } = makeDo();
    const ws = new FakeSocket("orphan");
    state.acceptWebSocket(ws);
    await obj.webSocketMessage(ws as FakeSocket & WebSocket, announce());
    expect(ws.closed?.code).toBe(1011);
  });
});

// ── Worker routing for /_tracker ──────────────────────────────────────────────────────────

function trackerEnv() {
  const base = createTestEnv();
  const forwarded: Array<{ name: string; request: Request }> = [];
  const TRACKER = {
    getByName(name: string) {
      return {
        fetch: async (request: Request) => {
          forwarded.push({ name, request });
          return new Response("forwarded", { status: 200 });
        },
      };
    },
  };
  (base.env as unknown as { TRACKER: unknown }).TRACKER = TRACKER;
  return { ...base, forwarded };
}

const WS_HEADERS = { upgrade: "websocket", connection: "Upgrade" };

describe("Worker /_tracker routing", () => {
  it("forwards apex /_tracker/<infohash> upgrades to the DO named by the hex hash", async () => {
    const { env, ctx, forwarded } = trackerEnv();
    const res = await worker.fetch(
      new Request(`https://unhosted.dev/_tracker/${ROOM.toUpperCase()}`, {
        headers: { ...WS_HEADERS, origin: "https://unhosted.dev" },
      }),
      env,
      ctx,
    );
    expect(res.status).toBe(200);
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0].name).toBe(ROOM);
    expect(forwarded[0].request.headers.get(TRACKER_ROOM_HEADER)).toBe(ROOM);
    expect(forwarded[0].request.headers.get("upgrade")).toBe("websocket");
  });

  it("uses the host infohash for bare /_tracker on an <infohash>. origin, and maps base32", async () => {
    const { env, ctx, forwarded } = trackerEnv();
    await worker.fetch(
      new Request(`https://${ROOM}.unhosted.dev/_tracker`, {
        headers: { ...WS_HEADERS, origin: `https://${ROOM}.unhosted.dev` },
      }),
      env,
      ctx,
    );
    const b32 = "a".repeat(32);
    await worker.fetch(
      new Request(`https://unhosted.dev/_tracker/${b32}`, { headers: WS_HEADERS }),
      env,
      ctx,
    );
    expect(forwarded.map((f) => f.name)).toEqual([ROOM, "0".repeat(40)]);
  });

  it("rejects missing/invalid rooms, non-upgrades, foreign origins and blocked hashes", async () => {
    const { env, ctx, forwarded } = trackerEnv();
    const call = (url: string, headers: Record<string, string> = WS_HEADERS) =>
      worker.fetch(new Request(url, { headers }), env, ctx);

    expect((await call("https://unhosted.dev/_tracker")).status).toBe(400);
    expect((await call("https://unhosted.dev/_tracker/nothex")).status).toBe(400);
    expect((await call(`https://unhosted.dev/_tracker/${ROOM}/extra`)).status).toBe(404);
    const plain = await call(`https://unhosted.dev/_tracker/${ROOM}`, {});
    expect(plain.status).toBe(426);
    expect(plain.headers.get("upgrade")).toBe("websocket");
    const foreign = await call(`https://unhosted.dev/_tracker/${ROOM}`, {
      ...WS_HEADERS,
      origin: "https://evil.example",
    });
    expect(foreign.status).toBe(403);
    const lookalike = await call(`https://unhosted.dev/_tracker/${ROOM}`, {
      ...WS_HEADERS,
      origin: "https://notunhosted.dev",
    });
    expect(lookalike.status).toBe(403);

    await env.DB.prepare("INSERT INTO blocked_sites (info_hash, blocked_at, reason) VALUES (?, ?, ?)")
      .bind(OTHER, Date.now(), "test")
      .run();
    expect((await call(`https://unhosted.dev/_tracker/${OTHER}`)).status).toBe(451);
    expect(forwarded).toHaveLength(0);
  });

  it("allows a sibling <infohash>. site origin to reach the apex tracker", async () => {
    const { env, ctx, forwarded } = trackerEnv();
    const res = await worker.fetch(
      new Request(`https://unhosted.dev/_tracker/${ROOM}`, {
        headers: { ...WS_HEADERS, origin: `https://${ROOM}.unhosted.dev` },
      }),
      env,
      ctx,
    );
    expect(res.status).toBe(200);
    expect(forwarded).toHaveLength(1);
  });
});
