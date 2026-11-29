// qr.js — zero-dependency QR Code (Model 2) encoder, ISO/IEC 18004.
//
// Works in browsers, workers and Node (no DOM needed). Encodes text as UTF-8
// in byte mode, auto-selects the smallest version (1–40) that fits, adds
// Reed–Solomon error correction, and evaluates all 8 masks with the standard
// penalty rules, keeping the lowest-scoring one.
//
//   import { encodeQR, qrToSvg } from "./qr.js";
//   const qr = encodeQR("https://example.com/", { ecc: "M" });
//   el.innerHTML = qrToSvg(qr); // output is self-generated and escaped
//
// Coordinates: `modules[row][col]`, i.e. `modules[y][x]`, true = dark.

/** @typedef {"L" | "M" | "Q" | "H"} QrEcc */
/**
 * @typedef {object} QrCode
 * @property {number} size     Modules per side (4 * version + 17).
 * @property {number} version  1–40.
 * @property {QrEcc} ecc       Error-correction level.
 * @property {number} mask     Mask pattern 0–7 that was applied.
 * @property {boolean[][]} modules `size` rows of `size` booleans, true = dark.
 */

// --- Tables (index 0 unused; indexed by version 1–40) ----------------------

/** Error-correction codewords per block. */
const ECC_PER_BLOCK = {
  L: [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  M: [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
  Q: [-1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  H: [-1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
};

/** Number of Reed–Solomon blocks the codewords are split into. */
const NUM_BLOCKS = {
  L: [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
  M: [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
  Q: [-1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
  H: [-1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81],
};

/** 2-bit ECC indicator used in the format information. */
const ECC_FORMAT_BITS = { L: 1, M: 0, Q: 3, H: 2 };

// --- Geometry helpers -------------------------------------------------------

/** Data + ECC modules available after function patterns are placed. */
function numRawDataModules(ver) {
  let n = (16 * ver + 128) * ver + 64;
  if (ver >= 2) {
    const align = Math.floor(ver / 7) + 2;
    n -= (25 * align - 10) * align - 55;
    if (ver >= 7) n -= 36; // two 6x3 version-info blocks
  }
  return n;
}

/** Data codewords (excluding ECC) for a version/level. */
function numDataCodewords(ver, ecc) {
  return Math.floor(numRawDataModules(ver) / 8) - ECC_PER_BLOCK[ecc][ver] * NUM_BLOCKS[ecc][ver];
}

/** Centre coordinates of alignment patterns (same list for rows and cols). */
function alignmentPositions(ver) {
  if (ver === 1) return [];
  const count = Math.floor(ver / 7) + 2;
  const step = Math.floor((ver * 8 + count * 3 + 5) / (count * 4 - 4)) * 2;
  const out = [6];
  for (let pos = ver * 4 + 17 - 7; out.length < count; pos -= step) out.splice(1, 0, pos);
  return out;
}

// --- Reed–Solomon over GF(256), primitive polynomial 0x11D -------------------

function gfMul(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

/** Generator polynomial of the given degree (leading 1 coefficient omitted). */
function rsGenerator(degree) {
  const g = new Array(degree).fill(0);
  g[degree - 1] = 1;
  let root = 1; // α^0
  for (let i = 0; i < degree; i++) {
    // Multiply g by (x - α^i).
    for (let j = 0; j < degree; j++) {
      g[j] = gfMul(g[j], root);
      if (j + 1 < degree) g[j] ^= g[j + 1];
    }
    root = gfMul(root, 0x02);
  }
  return g;
}

/**
 * Reed–Solomon ECC codewords for `data` (the remainder of data·x^degree
 * divided by the generator polynomial).
 * @param {ArrayLike<number>} data
 * @param {number} degree
 * @returns {number[]}
 */
export function rsEncode(data, degree) {
  const gen = rsGenerator(degree);
  const rem = new Array(degree).fill(0);
  for (let k = 0; k < data.length; k++) {
    const factor = data[k] ^ /** @type {number} */ (rem.shift());
    rem.push(0);
    for (let i = 0; i < degree; i++) rem[i] ^= gfMul(gen[i], factor);
  }
  return rem;
}

// --- Data encoding ----------------------------------------------------------

/** Byte-mode bitstream → padded data codewords → interleaved data+ECC. */
function buildCodewords(bytes, ver, ecc) {
  const bits = [];
  const put = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  put(0b0100, 4); // byte mode indicator
  put(bytes.length, ver <= 9 ? 8 : 16); // character count
  for (const b of bytes) put(b, 8);

  const capacityBits = numDataCodewords(ver, ecc) * 8;
  put(0, Math.min(4, capacityBits - bits.length)); // terminator
  put(0, (8 - (bits.length % 8)) % 8); // byte-align
  for (let pad = 0xec; bits.length < capacityBits; pad ^= 0xec ^ 0x11) put(pad, 8);

  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    data.push(b);
  }

  // Split into blocks: the first `numShort` blocks hold one fewer data byte.
  const numBlocks = NUM_BLOCKS[ecc][ver];
  const eccLen = ECC_PER_BLOCK[ecc][ver];
  const raw = Math.floor(numRawDataModules(ver) / 8);
  const numShort = numBlocks - (raw % numBlocks);
  const shortLen = Math.floor(raw / numBlocks); // data + ecc of a short block
  const blocks = [];
  for (let i = 0, k = 0; i < numBlocks; i++) {
    const dat = data.slice(k, k + shortLen - eccLen + (i < numShort ? 0 : 1));
    k += dat.length;
    blocks.push({ dat, ecc: rsEncode(dat, eccLen) });
  }

  // Interleave: column-wise over data bytes, then column-wise over ECC bytes.
  const out = [];
  const maxData = shortLen - eccLen + 1;
  for (let i = 0; i < maxData; i++) for (const b of blocks) if (i < b.dat.length) out.push(b.dat[i]);
  for (let i = 0; i < eccLen; i++) for (const b of blocks) out.push(b.ecc[i]);
  return out;
}

// --- Matrix construction ----------------------------------------------------

const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x, _y) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/** 15-bit format info: 2 ECC bits + 3 mask bits, BCH(15,5), XOR 0x5412. */
function formatBits(ecc, mask) {
  const data = (ECC_FORMAT_BITS[ecc] << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

/** 18-bit version info: 6 version bits + BCH(18,6) remainder. */
function versionBits(ver) {
  let rem = ver;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (ver << 12) | rem;
}

/** Build the unmasked matrix with all function patterns and data placed. */
function buildBase(ver, codewords) {
  const size = ver * 4 + 17;
  const grid = Array.from({ length: size }, () => new Array(size).fill(false));
  const isFn = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (x, y, dark) => { grid[y][x] = dark; isFn[y][x] = true; };

  // Timing patterns (row 6 and column 6); finders overwrite their ends.
  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }

  // Finder patterns + separators: 9x9 area centred on each 7x7 finder.
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const x = cx + dx, y = cy + dy;
      if (x < 0 || y < 0 || x >= size || y >= size) continue;
      const d = Math.max(Math.abs(dx), Math.abs(dy));
      set(x, y, d !== 2 && d !== 4);
    }
  }

  // Alignment patterns, skipping the three that would overlap finders.
  const pos = alignmentPositions(ver);
  const last = pos.length - 1;
  for (let i = 0; i <= last; i++) for (let j = 0; j <= last; j++) {
    if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      set(pos[i] + dx, pos[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }

  // Reserve format areas (real bits written per mask later) + dark module.
  drawFormat(set, size, 0);

  // Version information blocks (v7+): 6x3 near top-right and bottom-left.
  if (ver >= 7) {
    const v = versionBits(ver);
    for (let i = 0; i < 18; i++) {
      const bit = ((v >>> i) & 1) === 1;
      const a = size - 11 + (i % 3), b = Math.floor(i / 3);
      set(a, b, bit);
      set(b, a, bit);
    }
  }

  // Data: zig-zag in 2-column strips from the bottom-right, skipping col 6.
  let i = 0;
  const totalBits = codewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let vert = 0; vert < size; vert++) {
      const y = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        if (isFn[y][x] || i >= totalBits) continue; // remainder bits stay light
        grid[y][x] = ((codewords[i >>> 3] >>> (7 - (i & 7))) & 1) === 1;
        i++;
      }
    }
  }
  return { size, grid, isFn };
}

/** Write both copies of the format info, plus the dark module. */
function drawFormat(set, size, bits) {
  const bit = (i) => ((bits >>> i) & 1) === 1;
  for (let i = 0; i <= 5; i++) set(8, i, bit(i));
  set(8, 7, bit(6));
  set(8, 8, bit(7));
  set(7, 8, bit(8));
  for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
  for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
  set(8, size - 8, true); // dark module at (row 4v+9, col 8)
}

// --- Mask penalty (ISO/IEC 18004 §7.8.3) ------------------------------------

const N1 = 3, N2 = 3, N3 = 40, N4 = 10;

/** Penalty for one line (row or column): runs (N1) and finder-like (N3). */
function linePenalty(line) {
  let score = 0;
  const n = line.length;
  for (let i = 0; i < n;) {
    let j = i;
    while (j < n && line[j] === line[i]) j++;
    if (j - i >= 5) score += N1 + (j - i - 5);
    i = j;
  }
  // 1:1:3:1:1 dark pattern with 4 light modules on either side. Modules
  // outside the symbol count as light (quiet zone).
  const at = (k) => k >= 0 && k < n && line[k];
  const core = [1, 0, 1, 1, 1, 0, 1];
  for (let s = 0; s + 7 <= n; s++) {
    let ok = true;
    for (let k = 0; k < 7 && ok; k++) ok = at(s + k) === (core[k] === 1);
    if (!ok) continue;
    const lightRun = (from) => { for (let k = 0; k < 4; k++) if (at(from + k)) return false; return true; };
    if (lightRun(s - 4)) score += N3;
    if (lightRun(s + 7)) score += N3;
  }
  return score;
}

function penalty(grid) {
  const size = grid.length;
  let score = 0, dark = 0;
  for (let y = 0; y < size; y++) {
    score += linePenalty(grid[y]);
    score += linePenalty(grid.map((row) => row[y]));
    for (let x = 0; x < size; x++) {
      if (grid[y][x]) dark++;
      if (x < size - 1 && y < size - 1) {
        const c = grid[y][x];
        if (grid[y][x + 1] === c && grid[y + 1][x] === c && grid[y + 1][x + 1] === c) score += N2;
      }
    }
  }
  const total = size * size;
  score += (Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * N4;
  return score;
}

// --- Public API -------------------------------------------------------------

/**
 * Encode text (UTF-8, byte mode) or raw bytes as a QR Code.
 * `mask` forces a specific mask pattern (0–7); by default all 8 are scored
 * and the lowest-penalty one is used.
 * @param {string | Uint8Array} text
 * @param {{ ecc?: QrEcc, mask?: number }} [options]
 * @returns {QrCode}
 */
export function encodeQR(text, { ecc = "M", mask: forcedMask } = {}) {
  if (!(ecc in ECC_FORMAT_BITS)) throw new TypeError(`Invalid ecc level: ${String(ecc)}`);
  if (forcedMask !== undefined && !(Number.isInteger(forcedMask) && forcedMask >= 0 && forcedMask < 8)) {
    throw new TypeError(`Invalid mask: ${String(forcedMask)}`);
  }
  const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;

  let ver = 1;
  for (; ver <= 40; ver++) {
    const need = 4 + (ver <= 9 ? 8 : 16) + bytes.length * 8;
    if (need <= numDataCodewords(ver, ecc) * 8) break;
  }
  if (ver > 40) {
    const max = Math.floor((numDataCodewords(40, ecc) * 8 - 20) / 8);
    throw new RangeError(`QR data too long: ${bytes.length} bytes (max ${max} at ecc ${ecc})`);
  }

  const base = buildBase(ver, buildCodewords(bytes, ver, ecc));
  let best = null;
  for (let mask = 0; mask < 8; mask++) {
    if (forcedMask !== undefined && mask !== forcedMask) continue;
    const fn = MASKS[mask];
    const grid = base.grid.map((row, y) => row.map((v, x) => (base.isFn[y][x] ? v : v !== fn(x, y))));
    drawFormat((x, y, d) => { grid[y][x] = d; }, base.size, formatBits(ecc, mask));
    const score = penalty(grid);
    if (!best || score < best.score) best = { score, mask, grid };
  }
  const chosen = /** @type {{ score: number, mask: number, grid: boolean[][] }} */ (best);
  return { size: base.size, version: ver, ecc, mask: chosen.mask, modules: chosen.grid };
}

/**
 * SVG path data with one unit square per dark module.
 * @param {QrCode} qr
 * @param {{ border?: number }} [options]
 * @returns {string}
 */
export function qrToSvgPath(qr, { border = 4 } = {}) {
  const b = Math.max(0, Math.floor(border));
  const parts = [];
  for (let y = 0; y < qr.size; y++) {
    for (let x = 0; x < qr.size; x++) if (qr.modules[y][x]) parts.push(`M${x + b} ${y + b}h1v1h-1z`);
  }
  return parts.join("");
}

const escapeAttr = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);

/**
 * Standalone SVG document for the code (no external references).
 * @param {QrCode} qr
 * @param {{ border?: number, dark?: string, light?: string, label?: string }} [options]
 * @returns {string}
 */
export function qrToSvg(qr, { border = 4, dark = "#000", light = "#fff", label = "QR code" } = {}) {
  const b = Math.max(0, Math.floor(border));
  const n = qr.size + b * 2;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" shape-rendering="crispEdges" role="img" aria-label="${escapeAttr(label)}">` +
    `<path fill="${escapeAttr(light)}" d="M0 0h${n}v${n}H0z"/>` +
    `<path fill="${escapeAttr(dark)}" d="${qrToSvgPath(qr, { border: b })}"/>` +
    `</svg>`
  );
}
