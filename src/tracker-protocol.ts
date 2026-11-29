// WebTorrent WebSocket tracker protocol, as a pure (runtime-agnostic) state machine.
//
// This mirrors the wire format of `bittorrent-tracker`'s WebSocket server, which is what the
// vendored WebTorrent v2 client (`static/vendor/webtorrent.v2.min.js`) speaks:
//
//   client → tracker  {action:"announce", info_hash, peer_id, event?, left?, uploaded?,
//                      downloaded?, numwant, offers:[{offer:{type,sdp}, offer_id}]}
//   tracker → client  {action:"announce", interval, info_hash, complete, incomplete}
//   tracker → peer    {action:"announce", offer, offer_id, peer_id, info_hash}      (relay)
//   client → tracker  {action:"announce", info_hash, peer_id, to_peer_id, answer, offer_id}
//   tracker → peer    {action:"announce", answer, offer_id, peer_id, info_hash}     (relay)
//   client → tracker  {action:"scrape", info_hash: bin | bin[]}
//   tracker → client  {action:"scrape", files:{[bin]:{complete,incomplete,downloaded}},
//                      flags:{min_request_interval}}
//
// `info_hash`, `peer_id`, `to_peer_id` and `offer_id` are 20-byte *binary strings* (one char per
// byte, code points 0–255), not hex. The client drops any announce response whose `info_hash`
// is not byte-identical to its own, so we always echo the binary form back.
//
// The Durable Object (src/tracker.ts) owns the sockets; this module only needs a small host
// interface so it can be unit-tested with fake sockets in Node.

/** Largest single frame we will parse. Five full (non-trickle) SDP offers fit comfortably. */
export const MAX_MESSAGE_BYTES = 64 * 1024;
/** Largest number of offers relayed per announce (the WebTorrent client sends at most 5). */
export const MAX_OFFERS = 10;
/** Largest number of info hashes accepted in one scrape. */
export const MAX_SCRAPE_HASHES = 50;
/** Hard cap on concurrently announced peers in one room (one room = one info hash). */
export const MAX_PEERS_PER_ROOM = 2000;
/** Re-announce interval handed to clients, in seconds (bittorrent-tracker's WS default). */
export const ANNOUNCE_INTERVAL_S = 120;
/** A peer that has not announced for this long is considered gone and is evicted lazily. */
export const PEER_TTL_MS = ANNOUNCE_INTERVAL_S * 3 * 1000;
/** Largest SDP string accepted in one offer/answer. */
export const MAX_SDP_LENGTH = 16 * 1024;

const HEX40 = /^[0-9a-f]{40}$/i;
const BASE32_32 = /^[a-z2-7]{32}$/i;
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** Convert a 20-char binary string to 40-char lowercase hex, or null if it is not one. */
export function binaryToHex(bin: unknown): string | null {
  if (typeof bin !== "string" || bin.length !== 20) return null;
  let out = "";
  for (let i = 0; i < bin.length; i++) {
    const c = bin.charCodeAt(i);
    if (c > 0xff) return null;
    out += c.toString(16).padStart(2, "0");
  }
  return out;
}

/** Convert hex to a binary string (one char per byte). */
export function hexToBinary(hex: string): string {
  let out = "";
  for (let i = 0; i + 1 < hex.length; i += 2) {
    out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  }
  return out;
}

/** Decode a 32-char RFC 4648 base32 infohash (as used in magnet links) to 40-char hex. */
export function base32ToHex(b32: string): string | null {
  if (!BASE32_32.test(b32)) return null;
  let bits = 0;
  let value = 0;
  let out = "";
  for (const ch of b32.toLowerCase()) {
    value = (value << 5) | BASE32_ALPHABET.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out += ((value >>> bits) & 0xff).toString(16).padStart(2, "0");
    }
  }
  return out.length === 40 ? out : null;
}

/** Normalize a hex or base32 infohash to lowercase 40-char hex, or null when invalid. */
export function normalizeInfoHash(s: unknown): string | null {
  if (typeof s !== "string") return null;
  if (HEX40.test(s)) return s.toLowerCase();
  return base32ToHex(s);
}

export interface SessionDescription {
  type: string;
  sdp: string;
}

export interface Offer {
  offer: SessionDescription;
  offer_id: string; // binary
}

export interface AnnounceMessage {
  action: "announce";
  infoHash: string; // hex
  infoHashBin: string;
  peerId: string; // hex
  peerIdBin: string;
  event: "started" | "stopped" | "completed" | "update";
  left: number;
  offers: Offer[];
  answer: null | {
    answer: SessionDescription;
    toPeerId: string; // hex
    offerId: string; // binary
  };
}

export interface ScrapeMessage {
  action: "scrape";
  infoHashes: Array<{ hex: string; bin: string }>; // empty = "this room"
}

export type TrackerMessage = AnnounceMessage | ScrapeMessage;

export type ParseResult =
  | { ok: true; msg: TrackerMessage }
  | {
    ok: false;
    error: string;
    /** Set when the frame is so broken (not JSON, unknown action, oversized) the socket should close. */
    fatal: boolean;
    action?: "announce" | "scrape";
    infoHashBin?: string;
  };

function isSessionDescription(v: unknown, type: "offer" | "answer"): v is SessionDescription {
  if (!v || typeof v !== "object") return false;
  const d = v as Record<string, unknown>;
  return d.type === type && typeof d.sdp === "string" && d.sdp.length > 0 &&
    d.sdp.length <= MAX_SDP_LENGTH;
}

const EVENTS = new Set(["started", "stopped", "completed", "update"]);

/** Byte length of a frame without allocating for the common (ASCII) case. */
function frameSize(raw: string | ArrayBuffer): number {
  return typeof raw === "string" ? raw.length : raw.byteLength;
}

/** Parse and validate one tracker frame. Never throws. */
export function parseTrackerMessage(
  raw: string | ArrayBuffer,
  maxBytes = MAX_MESSAGE_BYTES,
): ParseResult {
  if (frameSize(raw) > maxBytes) {
    return { ok: false, fatal: true, error: `message exceeds ${maxBytes} bytes` };
  }
  let text: string;
  try {
    text = typeof raw === "string" ? raw : new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(raw);
  } catch {
    return { ok: false, fatal: true, error: "message is not valid UTF-8" };
  }
  if (text.length > maxBytes) {
    return { ok: false, fatal: true, error: `message exceeds ${maxBytes} bytes` };
  }

  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, fatal: true, error: "invalid JSON" };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { ok: false, fatal: true, error: "message must be a JSON object" };
  }
  const d = data as Record<string, unknown>;

  if (d.action === "announce") {
    const infoHash = binaryToHex(d.info_hash);
    if (!infoHash) return { ok: false, fatal: false, action: "announce", error: "invalid info_hash" };
    const infoHashBin = d.info_hash as string;
    const fail = (error: string): ParseResult => ({
      ok: false,
      fatal: false,
      action: "announce",
      infoHashBin,
      error,
    });

    const peerId = binaryToHex(d.peer_id);
    if (!peerId) return fail("invalid peer_id");

    let event: AnnounceMessage["event"] = "update";
    if (d.event !== undefined && d.event !== null && d.event !== "") {
      if (typeof d.event !== "string" || !EVENTS.has(d.event)) return fail("invalid event");
      event = d.event as AnnounceMessage["event"];
    }

    let left = Number(d.left);
    if (d.left === undefined || d.left === null || Number.isNaN(left) || left < 0) left = Infinity;

    let answer: AnnounceMessage["answer"] = null;
    if (d.answer !== undefined) {
      if (!isSessionDescription(d.answer, "answer")) return fail("invalid answer");
      const toPeerId = binaryToHex(d.to_peer_id);
      if (!toPeerId) return fail("invalid to_peer_id");
      if (binaryToHex(d.offer_id) === null) return fail("invalid offer_id");
      answer = { answer: d.answer, toPeerId, offerId: d.offer_id as string };
    }

    const offers: Offer[] = [];
    if (d.offers !== undefined) {
      if (!Array.isArray(d.offers)) return fail("offers must be an array");
      for (const o of d.offers.slice(0, MAX_OFFERS)) {
        if (!o || typeof o !== "object") return fail("invalid offer");
        const rec = o as Record<string, unknown>;
        if (!isSessionDescription(rec.offer, "offer")) return fail("invalid offer");
        if (binaryToHex(rec.offer_id) === null) return fail("invalid offer_id");
        offers.push({ offer: rec.offer, offer_id: rec.offer_id as string });
      }
    }

    return {
      ok: true,
      msg: {
        action: "announce",
        infoHash,
        infoHashBin,
        peerId,
        peerIdBin: d.peer_id as string,
        event,
        left,
        offers,
        answer,
      },
    };
  }

  if (d.action === "scrape") {
    const raw = d.info_hash;
    const list = raw === undefined || raw === null ? [] : Array.isArray(raw) ? raw : [raw];
    if (list.length > MAX_SCRAPE_HASHES) {
      return { ok: false, fatal: false, action: "scrape", error: "too many info_hash values" };
    }
    const infoHashes: ScrapeMessage["infoHashes"] = [];
    for (const bin of list) {
      const hex = binaryToHex(bin);
      if (!hex) return { ok: false, fatal: false, action: "scrape", error: "invalid info_hash" };
      infoHashes.push({ hex, bin: bin as string });
    }
    return { ok: true, msg: { action: "scrape", infoHashes } };
  }

  return { ok: false, fatal: true, error: `invalid action: ${String(d.action).slice(0, 32)}` };
}

/** What we remember about an announced peer. Stored as the socket's hibernation attachment. */
export interface PeerRecord {
  id: string; // hex peer_id
  idBin: string;
  complete: boolean;
  joinedAt: number;
  lastSeen: number;
}

/** Socket abstraction: the Workers `WebSocket` satisfies this. */
export interface PeerSocket {
  send(message: string): void;
  close(code?: number, reason?: string): void;
}

/** The handful of things the room needs from its owner (the Durable Object). */
export interface RoomHost<S extends PeerSocket> {
  /** Every currently open socket in this room. */
  sockets(): S[];
  /** The peer announced on this socket, or null if it has not announced (or has stopped). */
  getPeer(ws: S): PeerRecord | null;
  setPeer(ws: S, peer: PeerRecord | null): void;
  /** Lifetime count of `completed` events (the scrape `downloaded` field). */
  downloaded(): number;
  /** Persist one more `completed` event. */
  recordCompleted(): void;
}

export interface RoomOptions {
  now?: () => number;
  random?: () => number;
  maxPeers?: number;
  intervalS?: number;
  peerTtlMs?: number;
}

export interface RoomStats {
  complete: number;
  incomplete: number;
  downloaded: number;
}

/** Close codes used by the tracker. */
export const CLOSE_POLICY = 1008;
export const CLOSE_TOO_BIG = 1009;
export const CLOSE_REPLACED = 4000;
export const CLOSE_EXPIRED = 4001;

/**
 * One swarm's signalling room. Bound to a single info hash: the Worker routes
 * `/_tracker/<infohash>` to a Durable Object named by that hash, so announces for any other
 * info hash on that socket are refused.
 */
export class TrackerRoom<S extends PeerSocket> {
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly maxPeers: number;
  private readonly intervalS: number;
  private readonly peerTtlMs: number;

  constructor(
    private readonly host: RoomHost<S>,
    private readonly roomHash: string,
    opts: RoomOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
    this.maxPeers = opts.maxPeers ?? MAX_PEERS_PER_ROOM;
    this.intervalS = opts.intervalS ?? ANNOUNCE_INTERVAL_S;
    this.peerTtlMs = opts.peerTtlMs ?? PEER_TTL_MS;
  }

  /** Live, announced peers (evicting any that went silent past the TTL). */
  peers(except?: S): Array<{ ws: S; peer: PeerRecord }> {
    const cutoff = this.now() - this.peerTtlMs;
    const out: Array<{ ws: S; peer: PeerRecord }> = [];
    for (const ws of this.host.sockets()) {
      const peer = this.host.getPeer(ws);
      if (!peer) continue;
      if (peer.lastSeen < cutoff) {
        this.evict(ws, CLOSE_EXPIRED, "peer expired");
        continue;
      }
      if (ws !== except) out.push({ ws, peer });
    }
    return out;
  }

  stats(): RoomStats {
    let complete = 0;
    let incomplete = 0;
    for (const { peer } of this.peers()) {
      if (peer.complete) complete++;
      else incomplete++;
    }
    return { complete, incomplete, downloaded: this.host.downloaded() };
  }

  /** Handle one inbound frame from `ws`. Never throws. */
  handleMessage(ws: S, raw: string | ArrayBuffer): void {
    const parsed = parseTrackerMessage(raw);
    if (!parsed.ok) {
      const reply: Record<string, unknown> = { "failure reason": parsed.error };
      if (parsed.action) reply.action = parsed.action;
      if (parsed.infoHashBin) reply.info_hash = parsed.infoHashBin;
      this.safeSend(ws, reply);
      if (parsed.fatal) {
        const code = parsed.error.startsWith("message exceeds") ? CLOSE_TOO_BIG : CLOSE_POLICY;
        this.evict(ws, code, parsed.error.slice(0, 120));
      }
      return;
    }
    if (parsed.msg.action === "announce") this.onAnnounce(ws, parsed.msg);
    else this.onScrape(ws, parsed.msg);
  }

  /** The socket closed or errored: forget its peer so nobody is offered a dead peer. */
  handleClose(ws: S): void {
    try {
      this.host.setPeer(ws, null);
    } catch {
      // The socket may already be fully torn down; nothing to clean up.
    }
  }

  private onAnnounce(ws: S, msg: AnnounceMessage): void {
    const fail = (reason: string): void => {
      this.safeSend(ws, {
        action: "announce",
        "failure reason": reason,
        info_hash: msg.infoHashBin,
      });
    };

    if (msg.infoHash !== this.roomHash) {
      return fail("info_hash is not served by this tracker room");
    }

    const existing = this.host.getPeer(ws);
    if (existing && existing.id !== msg.peerId) {
      return fail("peer_id cannot change on an open connection");
    }

    // An answer is a pure relay: the client sends it without event/left, so it must not touch
    // the peer's swarm state. The answering peer must have announced on this socket already.
    if (msg.answer) {
      if (!existing) return fail("announce before answering offers");
      const target = this.findPeer(msg.answer.toPeerId, ws);
      if (target) {
        this.relay(target, {
          action: "announce",
          answer: msg.answer.answer,
          offer_id: msg.answer.offerId,
          peer_id: msg.peerIdBin,
          info_hash: msg.infoHashBin,
        });
      }
      return; // bittorrent-tracker sends no announce response for answers
    }

    if (msg.event === "stopped") {
      this.host.setPeer(ws, null);
      const s = this.stats();
      this.safeSend(ws, this.announceResponse(msg.infoHashBin, s));
      return;
    }

    const now = this.now();
    if (!existing) {
      // Same peer reconnecting on a fresh socket: the new socket wins, the stale one goes.
      const dup = this.findPeer(msg.peerId, ws);
      if (dup) this.evict(dup, CLOSE_REPLACED, "replaced by a newer connection");
      else if (this.peers(ws).length >= this.maxPeers) {
        return fail("tracker room is full");
      }
    }

    const complete = msg.left === 0 || msg.event === "completed" ? true : existing?.complete ?? false;
    if (msg.event === "completed" && !existing?.complete) this.host.recordCompleted();
    this.host.setPeer(ws, {
      id: msg.peerId,
      idBin: msg.peerIdBin,
      complete,
      joinedAt: existing?.joinedAt ?? now,
      lastSeen: now,
    });

    this.safeSend(ws, this.announceResponse(msg.infoHashBin, this.stats()));

    if (msg.offers.length) {
      const targets = this.pickRandom(this.peers(ws), msg.offers.length);
      targets.forEach((t, i) => {
        const offer = msg.offers[i];
        this.relay(t.ws, {
          action: "announce",
          offer: offer.offer,
          offer_id: offer.offer_id,
          peer_id: msg.peerIdBin,
          info_hash: msg.infoHashBin,
        });
      });
    }
  }

  private onScrape(ws: S, msg: ScrapeMessage): void {
    const s = this.stats();
    const files: Record<string, RoomStats> = {};
    const hashes = msg.infoHashes.length
      ? msg.infoHashes
      : [{ hex: this.roomHash, bin: hexToBinary(this.roomHash) }];
    for (const h of hashes) {
      files[h.bin] = h.hex === this.roomHash ? s : { complete: 0, incomplete: 0, downloaded: 0 };
    }
    this.safeSend(ws, {
      action: "scrape",
      files,
      flags: { min_request_interval: this.intervalS },
    });
  }

  private announceResponse(infoHashBin: string, s: RoomStats) {
    return {
      action: "announce",
      interval: this.intervalS,
      info_hash: infoHashBin,
      complete: s.complete,
      incomplete: s.incomplete,
    };
  }

  private findPeer(peerIdHex: string, except: S): S | null {
    for (const ws of this.host.sockets()) {
      if (ws === except) continue;
      const p = this.host.getPeer(ws);
      if (p && p.id === peerIdHex) return ws;
    }
    return null;
  }

  /** Fisher–Yates partial shuffle: `n` distinct random entries. */
  private pickRandom<T>(arr: T[], n: number): T[] {
    const a = arr.slice();
    const k = Math.min(n, a.length);
    for (let i = 0; i < k; i++) {
      const j = i + Math.floor(this.random() * (a.length - i));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a.slice(0, k);
  }

  /** Send to another peer; a failed send means that peer is gone, so drop it. */
  private relay(target: S, payload: unknown): void {
    if (!this.safeSend(target, payload)) this.evict(target, CLOSE_POLICY, "send failed");
  }

  private safeSend(ws: S, payload: unknown): boolean {
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  private evict(ws: S, code: number, reason: string): void {
    this.handleClose(ws);
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
  }
}
