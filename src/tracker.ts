import { DurableObject } from "cloudflare:workers";
import { normalizeInfoHash, type PeerRecord, type RoomHost, TrackerRoom } from "./tracker-protocol";

// Built-in WebTorrent WebSocket tracker, one Durable Object per swarm.
//
// Browser peers cannot find each other without a signalling channel: WebRTC needs SDP offers
// and answers swapped out of band before any data flows. Community `wss://` trackers do that,
// but they are periodically flaky, and when they are down every unhosted.dev site is dark.
// This class is our own tracker, served at `wss://<host>/_tracker/<infohash>`.
//
// Sharding: the Worker names the object by the (hex) info hash, so each swarm is its own
// coordination atom: no global bottleneck, and every peer of a swarm, whichever origin it
// loaded from (apex drop page or `<infohash>.` subdomain), lands in the same room.
//
// Hibernation: sockets are accepted with `ctx.acceptWebSocket`, so an idle swarm costs no
// duration while peers stay connected. Everything we need to survive eviction (the room hash
// and the announced peer) lives in each socket's serialized attachment, never only in memory.

/** Header the Worker uses to tell the object which info hash a socket belongs to. */
export const TRACKER_ROOM_HEADER = "x-wtd-tracker-room";

interface Attachment {
  room: string;
  peer: PeerRecord | null;
}

const OPEN = 1; // WebSocket.READY_STATE_OPEN

export class WebTorrentTracker extends DurableObject<Env> {
  // Read-through cache of socket attachments; rebuilt lazily after the object wakes.
  private readonly attachments = new WeakMap<WebSocket, Attachment>();
  private room: TrackerRoom<WebSocket> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Schema setup only: cheap and idempotent, runs on every wake from hibernation.
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS tracker_stats (key TEXT PRIMARY KEY, value INTEGER NOT NULL)",
      );
    });
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket upgrade", {
        status: 426,
        headers: { upgrade: "websocket" },
      });
    }
    const room = normalizeInfoHash(request.headers.get(TRACKER_ROOM_HEADER));
    if (!room) return new Response("Missing tracker room", { status: 400 });

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    const attachment: Attachment = { room, peer: null };
    server.serializeAttachment(attachment);
    this.attachments.set(server, attachment);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const room = this.roomFor(ws);
    if (!room) {
      ws.close(1011, "socket has no tracker room");
      return;
    }
    room.handleMessage(ws, message);
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    this.roomFor(ws)?.handleClose(ws);
    // Complete the closing handshake, echoing sendable codes.
    try {
      if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) {
        ws.close(code, reason);
      } else {
        ws.close();
      }
    } catch {
      // already closed
    }
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    console.warn(
      JSON.stringify({
        message: "tracker socket error",
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    this.roomFor(ws)?.handleClose(ws);
  }

  /** Snapshot of the swarm, for diagnostics and tests. */
  async getStats(): Promise<{ complete: number; incomplete: number; downloaded: number }> {
    const ws = this.ctx.getWebSockets()[0];
    const room = ws ? this.roomFor(ws) : null;
    return room ? room.stats() : { complete: 0, incomplete: 0, downloaded: this.downloaded() };
  }

  private attachment(ws: WebSocket): Attachment | null {
    let a = this.attachments.get(ws);
    if (!a) {
      const raw = ws.deserializeAttachment() as Attachment | null;
      if (!raw || typeof raw.room !== "string") return null;
      a = { room: raw.room, peer: raw.peer ?? null };
      this.attachments.set(ws, a);
    }
    return a;
  }

  private roomFor(ws: WebSocket): TrackerRoom<WebSocket> | null {
    const a = this.attachment(ws);
    if (!a) return null;
    if (!this.room) this.room = new TrackerRoom(this.host(), a.room);
    return this.room;
  }

  private downloaded(): number {
    const row = this.ctx.storage.sql
      .exec<{ value: number }>("SELECT value FROM tracker_stats WHERE key = 'downloaded'")
      .toArray()[0];
    return row ? Number(row.value) : 0;
  }

  private host(): RoomHost<WebSocket> {
    return {
      sockets: () => this.ctx.getWebSockets().filter((ws) => ws.readyState === OPEN),
      getPeer: (ws) => this.attachment(ws)?.peer ?? null,
      setPeer: (ws, peer) => {
        const a = this.attachment(ws);
        if (!a) return;
        const next: Attachment = { room: a.room, peer };
        ws.serializeAttachment(next); // persist first…
        this.attachments.set(ws, next); // …then cache
      },
      downloaded: () => this.downloaded(),
      recordCompleted: () => {
        this.ctx.storage.sql.exec(
          "INSERT INTO tracker_stats (key, value) VALUES ('downloaded', 1) " +
            "ON CONFLICT(key) DO UPDATE SET value = value + 1",
        );
      },
    };
  }
}
