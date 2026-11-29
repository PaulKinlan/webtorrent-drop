// Live seed-health HUD for the drop page: connected peers, tracker reachability (our built-in
// /_tracker first, public trackers as fallback), bytes uploaded, upload rate and swarm size.
//
// Dependency-free so the pure parts can be unit-tested in Node; the DOM/WebTorrent binding is
// isolated in bindSeedHud().

/** How long to wait for a tracker's first response before calling it unreachable. */
export const TRACKER_GRACE_MS = 15000;

/**
 * "1 peer" / "3 peers".
 * @param {number} n
 * @param {string} word
 */
export function plural(n, word) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/**
 * Human-readable transfer rate, e.g. "1.5 MB/s".
 * @param {number} bytesPerSecond
 * @param {(n: number) => string} formatBytes
 */
export function formatRate(bytesPerSecond, formatBytes) {
  const n = Number.isFinite(bytesPerSecond) && bytesPerSecond > 0 ? bytesPerSecond : 0;
  return `${formatBytes(Math.round(n))}/s`;
}

/**
 * Short display name for a tracker URL ("built-in" for ours, else the hostname).
 * @param {string} url
 * @param {string | null} ownUrl
 */
export function trackerLabel(url, ownUrl) {
  if (url === ownUrl) return "built-in";
  try {
    return new URL(url).hostname;
  } catch {
    return String(url);
  }
}

/**
 * Tracker reachability book-keeping. `record(update)` takes the `update` events the
 * bittorrent-tracker client emits ({announce, complete, incomplete}) after each successful
 * announce response.
 */
/**
 * @param {string | null} ownUrl
 * @param {() => number} [now]
 */
export function createTrackerBook(ownUrl, now = Date.now) {
  const startedAt = now();
  /** @type {Map<string, TrackerView>} url → last swarm view */
  const seen = new Map();
  return {
    ownUrl,
    startedAt,
    seen,
    /** @param {any} update */
    record(update) {
      if (!update || typeof update.announce !== "string") return;
      seen.set(update.announce, {
        complete: Number(update.complete) || 0,
        incomplete: Number(update.incomplete) || 0,
        at: now(),
      });
    },
    summary() {
      return summarizeTrackers(seen, ownUrl, now() - startedAt);
    },
  };
}

/** @typedef {{ complete: number, incomplete: number, at: number }} TrackerView */
/** @typedef {{ complete: number, incomplete: number }} SwarmCounts */

/**
 * Collapse tracker state into one status line plus swarm counts.
 * state: "ok" (built-in tracker answering), "fallback" (only public trackers answering),
 * "connecting" (nothing yet, still within the grace period), "down" (nothing answered).
 * @param {Map<string, TrackerView>} seen
 * @param {string | null} ownUrl
 * @param {number} elapsedMs
 * @returns {{ state: "ok" | "fallback" | "connecting" | "down", text: string,
 *   swarm: SwarmCounts | null }}
 */
export function summarizeTrackers(seen, ownUrl, elapsedMs) {
  const own = ownUrl ? seen.get(ownUrl) : undefined;
  const publicCount = [...seen.keys()].filter((u) => u !== ownUrl).length;
  // Prefer our own tracker's swarm view; otherwise the largest view any tracker reports.
  /** @type {TrackerView | null} */
  let swarm = own ?? null;
  if (!swarm) {
    for (const s of seen.values()) {
      if (!swarm || s.complete + s.incomplete > swarm.complete + swarm.incomplete) swarm = s;
    }
  }
  const counts = swarm ? { complete: swarm.complete, incomplete: swarm.incomplete } : null;
  const extra = publicCount ? ` + ${plural(publicCount, "public tracker")}` : "";

  if (own) return { state: "ok", text: `Built-in tracker connected${extra}`, swarm: counts };
  if (publicCount) {
    const why = elapsedMs >= TRACKER_GRACE_MS ? "built-in unreachable" : "built-in connecting";
    return {
      state: elapsedMs >= TRACKER_GRACE_MS ? "fallback" : "connecting",
      text: `${plural(publicCount, "public tracker")} (${why})`,
      swarm: counts,
    };
  }
  if (elapsedMs >= TRACKER_GRACE_MS) {
    return { state: "down", text: "No tracker reachable yet", swarm: null };
  }
  return { state: "connecting", text: "Connecting to trackers…", swarm: null };
}

/**
 * "2 seeding · 5 downloading", or an em dash before any tracker has answered.
 * @param {SwarmCounts | null} swarm
 */
export function formatSwarm(swarm) {
  if (!swarm) return "—";
  return `${swarm.complete} seeding · ${swarm.incomplete} downloading`;
}

/**
 * Wire the HUD elements to a seeding WebTorrent torrent. Returns a stop() function; call it
 * before binding a new torrent.
 *
 * @param {Record<"root"|"peers"|"tracker"|"uploaded"|"rate"|"swarm",
 *   { textContent: string | null, dataset: Record<string, string | undefined>, hidden: boolean }>} els
 * @param {any} torrent  A WebTorrent Torrent (or a stand-in with the same events/fields).
 * @param {{ ownUrl?: string | null, formatBytes: (n: number) => string, intervalMs?: number }} opts
 * @returns {() => void}
 */
export function bindSeedHud(els, torrent, { ownUrl = null, formatBytes, intervalMs = 1000 }) {
  const book = createTrackerBook(ownUrl);
  /** @param {any} data */
  const onUpdate = (data) => {
    book.record(data);
    render();
  };
  /** @type {any} */
  let tracker = null;
  const attachTracker = () => {
    const t = torrent.discovery?.tracker;
    if (t && t !== tracker && typeof t.on === "function") {
      tracker?.removeListener?.("update", onUpdate);
      tracker = t;
      tracker.on("update", onUpdate);
    }
  };

  function render() {
    attachTracker();
    const s = book.summary();
    els.peers.textContent = String(torrent.numPeers ?? 0);
    els.uploaded.textContent = formatBytes(torrent.uploaded || 0);
    els.rate.textContent = formatRate(torrent.uploadSpeed, formatBytes);
    els.swarm.textContent = formatSwarm(s.swarm);
    els.tracker.textContent = s.text;
    els.tracker.dataset.state = s.state;
    els.root.dataset.trackerState = s.state;
  }

  els.root.hidden = false;
  render();
  torrent.on?.("wire", render);
  torrent.on?.("upload", render);
  const timer = setInterval(render, intervalMs);
  return function stop() {
    clearInterval(timer);
    torrent.removeListener?.("wire", render);
    torrent.removeListener?.("upload", render);
    tracker?.removeListener?.("update", onUpdate);
  };
}
