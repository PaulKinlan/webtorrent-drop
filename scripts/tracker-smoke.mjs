#!/usr/bin/env node
// Live smoke test for the built-in WebTorrent tracker (/_tracker/<infohash>).
//
//   npx wrangler dev --port 8799 --ip 127.0.0.1     (in another terminal)
//   node scripts/tracker-smoke.mjs ws://127.0.0.1:8799
//
// Opens two real WebSockets to the Worker → Durable Object, then checks the full WebTorrent
// wire protocol: announce responses, offer relay, answer relay, scrape counts, malformed-frame
// handling, and that a closed peer is cleaned up. Exits non-zero on any failure.

const base = (process.argv[2] || "ws://127.0.0.1:8787").replace(/\/+$/, "");
const HASH = Array.from({ length: 20 }, (_, i) => ((i * 37 + 11) & 0xff).toString(16).padStart(2, "0")).join("");
const bin = (hex) => hex.match(/../g).map((h) => String.fromCharCode(parseInt(h, 16))).join("");
const INFO = bin(HASH);
const PEER_A = bin("a1".repeat(20));
const PEER_B = bin("b2".repeat(20));
const OFFER_ID = bin("ff00".repeat(10)); // includes high and NUL bytes
const url = `${base}/_tracker/${HASH}`;

function open(name) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const inbox = [];
    const waiters = [];
    ws.addEventListener("message", (e) => {
      const msg = JSON.parse(e.data);
      const w = waiters.findIndex((x) => x.pred(msg));
      if (w >= 0) waiters.splice(w, 1)[0].resolve(msg);
      else inbox.push(msg);
    });
    ws.addEventListener("open", () =>
      resolve({
        name,
        ws,
        send: (o) => ws.send(typeof o === "string" ? o : JSON.stringify(o)),
        next(pred = () => true, ms = 5000) {
          const i = inbox.findIndex(pred);
          if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
          return new Promise((res, rej) => {
            const t = setTimeout(() => rej(new Error(`${name}: timed out waiting`)), ms);
            waiters.push({ pred, resolve: (m) => (clearTimeout(t), res(m)) });
          });
        },
        closed: new Promise((res) => ws.addEventListener("close", (e) => res(e))),
      }),
    );
    ws.addEventListener("error", () => reject(new Error(`${name}: could not connect to ${url}`)));
  });
}

function check(cond, label) {
  if (!cond) throw new Error(`FAIL: ${label}`);
  console.log(`  ok  ${label}`);
}

const offer = { type: "offer", sdp: "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\n" };
const answer = { type: "answer", sdp: "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\ns=-\r\n" };

console.log(`tracker smoke → ${url}`);
const a = await open("seeder");
const b = await open("leecher");
check(true, "two WebSocket handshakes upgraded (101)");

a.send({ action: "announce", info_hash: INFO, peer_id: PEER_A, event: "started", left: 0, numwant: 0, offers: [] });
const ra = await a.next((m) => m.action === "announce" && m.interval);
check(ra.info_hash === INFO, "announce response echoes the binary info_hash byte-for-byte");
check(ra.complete === 1 && ra.incomplete === 0, `seeder counted (complete=${ra.complete})`);

b.send({
  action: "announce",
  info_hash: INFO,
  peer_id: PEER_B,
  event: "started",
  left: 1000,
  numwant: 1,
  offers: [{ offer, offer_id: OFFER_ID }],
});
const rb = await b.next((m) => m.interval);
check(rb.complete === 1 && rb.incomplete === 1, "leecher counted (1 seeding, 1 downloading)");
const relayed = await a.next((m) => m.offer);
check(relayed.peer_id === PEER_B && relayed.offer_id === OFFER_ID, "offer relayed to seeder with binary ids intact");
check(relayed.offer.sdp === offer.sdp, "offer SDP relayed verbatim");

a.send({ action: "announce", info_hash: INFO, peer_id: PEER_A, to_peer_id: PEER_B, answer, offer_id: OFFER_ID });
const ans = await b.next((m) => m.answer);
check(ans.peer_id === PEER_A && ans.offer_id === OFFER_ID && ans.answer.sdp === answer.sdp, "answer relayed back to leecher");

b.send({ action: "scrape", info_hash: INFO });
const sc = await b.next((m) => m.action === "scrape");
const f = sc.files[INFO];
check(f && f.complete === 1 && f.incomplete === 1, "scrape reports the swarm");

b.send({ action: "announce", info_hash: INFO, peer_id: "short" });
const bad = await b.next((m) => m["failure reason"]);
check(bad["failure reason"] === "invalid peer_id", "malformed announce → failure reason, socket kept");

b.ws.close(1000, "bye");
await b.closed;
await new Promise((r) => setTimeout(r, 300));
a.send({ action: "scrape" });
const sc2 = await a.next((m) => m.action === "scrape");
check(sc2.files[INFO].incomplete === 0, "closed peer removed from the swarm");

a.send("not json");
const closeEvt = await a.closed;
check(closeEvt.code === 1008, `garbage frame closes the socket with 1008 (got ${closeEvt.code})`);

console.log("tracker smoke: all checks passed");
process.exit(0);
