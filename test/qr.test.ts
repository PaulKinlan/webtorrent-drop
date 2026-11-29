import { describe, expect, it } from "vitest";
import { encodeQR, qrToSvg, qrToSvgPath, rsEncode } from "../static/qr.js";

type Ecc = "L" | "M" | "Q" | "H";
const ECC_LEVELS: Ecc[] = ["L", "M", "Q", "H"];
const ECC_FROM_BITS: Record<number, Ecc> = { 1: "L", 0: "M", 3: "Q", 2: "H" };
const UNHOSTED = "https://0123456789abcdef0123456789abcdef01234567.unhosted.dev/";

/** Remainder of a GF(2) polynomial division (bit i = coefficient of x^i). */
function gf2Mod(value: number, divisor: number): number {
  const dlen = 31 - Math.clz32(divisor);
  for (let i = 31 - Math.clz32(value); i >= dlen; i--) {
    if ((value >>> i) & 1) value ^= divisor << (i - dlen);
  }
  return value;
}

/** Read the two 15-bit format info copies (bit 14 = MSB) from the matrix. */
function readFormat(m: boolean[][]): [number, number] {
  const size = m.length;
  const b = (row: number, col: number) => (m[row][col] ? 1 : 0);
  let a = 0;
  let c = 0;
  // Copy 1 around the top-left finder ([row, col], ISO/IEC 18004 Figure 25):
  // bit 0 at the top of column 8, bit 14 (MSB) at the left of row 8.
  const copy1: [number, number][] = [
    [0, 8], [1, 8], [2, 8], [3, 8], [4, 8], [5, 8], [7, 8], [8, 8],
    [8, 7], [8, 5], [8, 4], [8, 3], [8, 2], [8, 1], [8, 0],
  ];
  // Copy 2: bits 0–7 along row 8 at the right, bits 8–14 down column 8.
  const copy2: [number, number][] = [];
  for (let i = 0; i < 8; i++) copy2.push([8, size - 1 - i]);
  for (let i = 8; i < 15; i++) copy2.push([size - 15 + i, 8]);
  copy1.forEach(([r, col], i) => (a |= b(r, col) << i));
  copy2.forEach(([r, col], i) => (c |= b(r, col) << i));
  return [a, c];
}

function finderAt(m: boolean[][], top: number, left: number): boolean {
  for (let y = 0; y < 7; y++) {
    for (let x = 0; x < 7; x++) {
      const d = Math.max(Math.abs(x - 3), Math.abs(y - 3));
      if (m[top + y][left + x] !== (d !== 2)) return false;
    }
  }
  return true;
}

const darkCount = (m: boolean[][]) => m.flat().filter(Boolean).length;
const fingerprint = (m: boolean[][]) => m.map((r) => r.map((v) => (v ? "1" : "0")).join("")).join("\n");

describe("version selection", () => {
  // ISO/IEC 18004 Table 7 byte-mode capacities.
  const capacity: [number, Record<Ecc, number>][] = [
    [1, { L: 17, M: 14, Q: 11, H: 7 }],
    [2, { L: 32, M: 26, Q: 20, H: 14 }],
    [7, { L: 154, M: 122, Q: 86, H: 64 }],
    [10, { L: 271, M: 213, Q: 151, H: 119 }],
    [40, { L: 2953, M: 2331, Q: 1663, H: 1273 }],
  ];
  for (const [ver, caps] of capacity) {
    for (const ecc of ECC_LEVELS) {
      it(`v${ver}-${ecc} holds exactly ${caps[ecc]} bytes`, () => {
        const qr = encodeQR("a".repeat(caps[ecc]), { ecc });
        expect(qr.version).toBe(ver);
        expect(qr.size).toBe(ver * 4 + 17);
        expect(qr.modules).toHaveLength(qr.size);
        for (const row of qr.modules) expect(row).toHaveLength(qr.size);
        if (ver < 40) expect(encodeQR("a".repeat(caps[ecc] + 1), { ecc }).version).toBe(ver + 1);
      });
    }
  }

  it("defaults to ecc M: 14 bytes → v1, 15 bytes → v2", () => {
    expect(encodeQR("x".repeat(14))).toMatchObject({ version: 1, ecc: "M", size: 21 });
    expect(encodeQR("x".repeat(15))).toMatchObject({ version: 2, ecc: "M", size: 25 });
  });

  it("counts UTF-8 bytes, not characters", () => {
    // "é" is 2 bytes in UTF-8: 7 chars = 14 bytes fits v1-M, 8 does not.
    expect(encodeQR("é".repeat(7)).version).toBe(1);
    expect(encodeQR("é".repeat(8)).version).toBe(2);
  });

  it("accepts raw bytes", () => {
    expect(encodeQR(new Uint8Array(14)).version).toBe(1);
  });

  it("throws RangeError when too long, TypeError on bad ecc", () => {
    expect(() => encodeQR("a".repeat(2954), { ecc: "L" })).toThrow(RangeError);
    expect(() => encodeQR("a".repeat(1274), { ecc: "H" })).toThrow(/max 1273/);
    expect(() => encodeQR("a", { ecc: "X" as Ecc })).toThrow(TypeError);
  });

  it("fits the unhosted.dev URL (62 bytes) exactly in v4-M", () => {
    expect(new TextEncoder().encode(UNHOSTED)).toHaveLength(62);
    const qr = encodeQR(UNHOSTED);
    expect(qr.version).toBe(4);
    expect(encodeQR(UNHOSTED + "x").version).toBe(5);
  });
});

describe("function patterns", () => {
  for (const [label, text] of [["v1", "hi"], ["v4 URL", UNHOSTED], ["v10", "z".repeat(200)]] as const) {
    it(`${label}: finders at three corners only, with light separators`, () => {
      const { modules: m, size } = encodeQR(text);
      expect(finderAt(m, 0, 0)).toBe(true);
      expect(finderAt(m, 0, size - 7)).toBe(true);
      expect(finderAt(m, size - 7, 0)).toBe(true);
      expect(finderAt(m, size - 7, size - 7)).toBe(false);
      for (let i = 0; i < 8; i++) {
        expect(m[7][i]).toBe(false); // below top-left
        expect(m[i][7]).toBe(false);
        expect(m[7][size - 1 - i]).toBe(false); // below top-right
        expect(m[i][size - 8]).toBe(false);
        expect(m[size - 8][i]).toBe(false); // above bottom-left
        expect(m[size - 1 - i][7]).toBe(false);
      }
    });

    it(`${label}: alternating timing patterns on row 6 and column 6`, () => {
      const { modules: m, size } = encodeQR(text);
      for (let i = 8; i < size - 8; i++) {
        expect(m[6][i]).toBe(i % 2 === 0);
        expect(m[i][6]).toBe(i % 2 === 0);
      }
    });

    it(`${label}: dark module at (4v+9, 8)`, () => {
      const qr = encodeQR(text);
      expect(qr.modules[4 * qr.version + 9][8]).toBe(true);
    });
  }

  it("v2 alignment pattern centred at (18, 18)", () => {
    const { modules: m, version } = encodeQR("x".repeat(20));
    expect(version).toBe(2);
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        expect(m[18 + dy][18 + dx]).toBe(Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }
  });

  it("v7 alignment patterns at 6/22/38 (incl. on timing lines)", () => {
    const { modules: m, version } = encodeQR("x".repeat(120));
    expect(version).toBe(7);
    for (const [r, c] of [[6, 22], [22, 6], [22, 22], [22, 38], [38, 22], [38, 38]]) {
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          expect(m[r + dy][c + dx]).toBe(Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  });
});

describe("format and version information", () => {
  for (const ecc of ECC_LEVELS) {
    for (const text of ["hello", UNHOSTED, "y".repeat(300)]) {
      it(`ecc ${ecc}, ${text.length} chars: both format copies decode with valid BCH`, () => {
        const qr = encodeQR(text, { ecc });
        const [a, b] = readFormat(qr.modules);
        expect(a).toBe(b);
        const raw = a ^ 0x5412;
        expect(gf2Mod(raw, 0x537)).toBe(0); // valid BCH(15,5) codeword
        expect(ECC_FROM_BITS[raw >>> 13]).toBe(ecc);
        expect((raw >>> 10) & 7).toBe(qr.mask);
        expect(qr.mask).toBeGreaterThanOrEqual(0);
        expect(qr.mask).toBeLessThan(8);
      });
    }
  }

  it("format bits match ISO Annex C reference strings", () => {
    // Known (ecc, mask 0) format strings from ISO/IEC 18004 Annex C.
    const ref: Record<Ecc, number> = { L: 0b111011111000100, M: 0b101010000010010, Q: 0b011010101011111, H: 0b001011010001001 };
    const bits = (eccBits: number, mask: number) => {
      const data = ((eccBits << 3) | mask) << 10;
      return (data | gf2Mod(data, 0x537)) ^ 0x5412;
    };
    const eccBits: Record<Ecc, number> = { L: 1, M: 0, Q: 3, H: 2 };
    for (const ecc of ECC_LEVELS) {
      expect(bits(eccBits[ecc], 0)).toBe(ref[ecc]);
      const qr = encodeQR("format", { ecc });
      expect(readFormat(qr.modules)[0]).toBe(bits(eccBits[ecc], qr.mask));
    }
  });

  it("v7+ carries version info in both 6x3 blocks", () => {
    const qr = encodeQR("x".repeat(120));
    expect(qr.version).toBe(7);
    let tr = 0;
    let bl = 0;
    for (let i = 0; i < 18; i++) {
      const a = qr.size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      tr |= (qr.modules[b][a] ? 1 : 0) << i;
      bl |= (qr.modules[a][b] ? 1 : 0) << i;
    }
    expect(tr).toBe(0b000111110010010100); // ISO Annex D: version 7
    expect(bl).toBe(tr);
    expect(tr >>> 12).toBe(7);
    expect(gf2Mod(tr, 0x1f25)).toBe(0);
  });

  it("version info decodes for every v7–v40 (BCH valid)", () => {
    for (const [len, ver] of [[200, 10], [1000, 22], [2900, 40]] as const) {
      const qr = encodeQR("q".repeat(len), { ecc: "L" });
      expect(qr.version).toBeGreaterThanOrEqual(7);
      if (ver === 40) expect(qr.version).toBe(40);
      let v = 0;
      for (let i = 0; i < 18; i++) v |= (qr.modules[Math.floor(i / 3)][qr.size - 11 + (i % 3)] ? 1 : 0) << i;
      expect(v >>> 12).toBe(qr.version);
      expect(gf2Mod(v, 0x1f25)).toBe(0);
    }
  });
});

describe("Reed–Solomon", () => {
  it('matches ISO/IEC 18004 Annex I: "01234567" 1-M', () => {
    const data = [0x10, 0x20, 0x0c, 0x56, 0x61, 0x80, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11];
    expect(rsEncode(data, 10)).toEqual([0xa5, 0x24, 0xd4, 0xc1, 0xed, 0x36, 0xc7, 0x87, 0x2c, 0x55]);
  });

  it('matches the "HELLO WORLD" 1-M worked example', () => {
    const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
    expect(rsEncode(data, 10)).toEqual([196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
  });

  it("codeword + remainder evaluates to zero at generator roots", () => {
    const mul = (x: number, y: number) => {
      let z = 0;
      for (let i = 7; i >= 0; i--) {
        z = (z << 1) ^ ((z >>> 7) * 0x11d);
        z ^= ((y >>> i) & 1) * x;
      }
      return z;
    };
    const data = Array.from({ length: 40 }, (_, i) => (i * 37 + 11) & 0xff);
    const cw = [...data, ...rsEncode(data, 22)];
    let root = 1;
    for (let r = 0; r < 22; r++) {
      let acc = 0;
      for (const c of cw) acc = mul(acc, root) ^ c; // Horner
      expect(acc).toBe(0);
      root = mul(root, 2);
    }
  });
});

describe("SVG output", () => {
  const qr = encodeQR(UNHOSTED);

  it("path has one unit square per dark module, offset by border", () => {
    const d = qrToSvgPath(qr);
    const squares = d.match(/M\d+ \d+h1v1h-1z/g) ?? [];
    expect(squares.join("")).toBe(d);
    expect(squares).toHaveLength(darkCount(qr.modules));
    // Top-left finder corner lands at (border, border).
    expect(d.startsWith("M4 4h1v1h-1z")).toBe(true);
    expect(qrToSvgPath(qr, { border: 0 }).startsWith("M0 0h1v1h-1z")).toBe(true);
  });

  it("produces a well-formed standalone SVG", () => {
    const svg = qrToSvg(qr);
    const n = qr.size + 8;
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" [^>]*>.*<\/svg>$/);
    expect(svg).toContain(`viewBox="0 0 ${n} ${n}"`);
    expect(svg).toContain('shape-rendering="crispEdges"');
    expect(svg).toContain('role="img"');
    expect(svg).toContain(`d="M0 0h${n}v${n}H0z"`);
    expect(svg).not.toMatch(/href|<script|url\(/i);
    // Tags balance: one <svg>…</svg> wrapping two self-closing <path/>s.
    expect(svg.match(/<path [^>]*\/>/g)).toHaveLength(2);
    expect(svg.match(/</g)).toHaveLength(4);
  });

  it("escapes colours and label", () => {
    const svg = qrToSvg(qr, { dark: '"/><script>x</script>', light: "#fff&", label: "a<b>" });
    expect(svg).not.toContain("<script");
    expect(svg).toContain("&quot;/&gt;&lt;script&gt;");
    expect(svg).toContain('fill="#fff&amp;"');
    expect(svg).toContain('aria-label="a&lt;b&gt;"');
  });
});

describe("masks", () => {
  it("forced masks 0–7 are applied and recorded in the format info", () => {
    const auto = encodeQR(UNHOSTED);
    const prints = new Set<string>();
    for (let mask = 0; mask < 8; mask++) {
      const qr = encodeQR(UNHOSTED, { mask });
      expect(qr.mask).toBe(mask);
      expect(((readFormat(qr.modules)[0] ^ 0x5412) >>> 10) & 7).toBe(mask);
      prints.add(fingerprint(qr.modules));
      if (mask === auto.mask) expect(qr.modules).toEqual(auto.modules);
    }
    expect(prints.size).toBe(8);
  });

  it("masks never touch function patterns", () => {
    const a = encodeQR("x".repeat(120), { mask: 0 }).modules;
    const b = encodeQR("x".repeat(120), { mask: 5 }).modules;
    expect(finderAt(a, 0, 0) && finderAt(b, 0, 0)).toBe(true);
    for (let i = 8; i < a.length - 8; i++) expect(a[6][i]).toBe(b[6][i]);
  });

  it("rejects invalid masks", () => {
    expect(() => encodeQR("a", { mask: 8 })).toThrow(TypeError);
    expect(() => encodeQR("a", { mask: 1.5 })).toThrow(TypeError);
  });
});

describe("determinism", () => {
  it("same input → identical matrix and mask", () => {
    for (const ecc of ECC_LEVELS) {
      const a = encodeQR(UNHOSTED, { ecc });
      const b = encodeQR(UNHOSTED, { ecc });
      expect(a).toEqual(b);
      expect(fingerprint(a.modules)).toBe(fingerprint(b.modules));
    }
  });

  it("different ecc levels give different symbols", () => {
    const prints = new Set(ECC_LEVELS.map((ecc) => fingerprint(encodeQR("same", { ecc }).modules)));
    expect(prints.size).toBe(4);
  });
});
