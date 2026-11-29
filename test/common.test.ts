import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  commonRoot,
  currentInfoHash,
  escapeHtml,
  findEntryFile,
  formatBytes,
  generateIndexHtml,
  isInfoHash,
  mimeFor,
  randomKey,
  relPath,
  sha256Hex,
  shareUrl,
  shareUrls,
  siteCacheName,
} from "../static/common.js";

const VALID_HEX = "0123456789abcdef0123456789abcdef01234567";
const VALID_B32 = "abcdefghijklmnopqrstuvwxyz234567";

describe("static/common.js", () => {
  it("validates 40-char hex and 32-char base32 infohashes", () => {
    expect(isInfoHash(VALID_HEX)).toBe(true);
    expect(isInfoHash(VALID_HEX.toUpperCase())).toBe(true);
    expect(isInfoHash(VALID_B32)).toBe(true);
    expect(isInfoHash("short")).toBe(false);
    expect(isInfoHash("z".repeat(40))).toBe(false);
    expect(isInfoHash("1".repeat(32))).toBe(false);
  });

  it("returns accurate MIME types and defaults safely for extensionless or hidden files", () => {
    expect(mimeFor("index.html")).toBe("text/html; charset=utf-8");
    expect(mimeFor("assets/app.MJS")).toBe("text/javascript; charset=utf-8");
    expect(mimeFor("img/logo.svg")).toBe("image/svg+xml");
    expect(mimeFor("README")).toBe("application/octet-stream");
    expect(mimeFor("dir/html")).toBe("application/octet-stream");
    expect(mimeFor(".hidden")).toBe("application/octet-stream");
    expect(mimeFor(".html")).toBe("application/octet-stream");
  });

  it("strips a single shared folder prefix via commonRoot and relPath", () => {
    const files = [
      { fullPath: "my-site/index.html" },
      { fullPath: "my-site/assets/app.js" },
    ];
    expect(commonRoot(files)).toBe("my-site");
    expect(relPath("my-site/assets/app.js", "my-site")).toBe("assets/app.js");
    expect(commonRoot([{ fullPath: "index.html" }, { fullPath: "a/b.js" }])).toBe("");
  });

  it("escapes HTML special characters in escapeHtml and generateIndexHtml", () => {
    expect(escapeHtml(`<script>"'&</script>`)).toBe(
      "&lt;script&gt;&quot;&#39;&amp;&lt;/script&gt;",
    );
    const html = generateIndexHtml(
      [{ fullPath: 'bad&folder/a"b<c>.txt', size: 1024 }],
      'bad&folder"x',
    );
    expect(html).toContain("<title>bad&amp;folder&quot;x</title>");
    expect(html).toContain("<h1>bad&amp;folder&quot;x</h1>");
    expect(html).toContain("a&quot;b&lt;c&gt;.txt");
    expect(html).not.toContain("<c>");
  });

  it("prefers root index.html over nested index.html or other html in findEntryFile", () => {
    const entry = findEntryFile({
      files: [
        { name: "about.html", path: "about.html" },
        { name: "index.html", path: "sub/index.html" },
        { name: "index.html", path: "index.html" },
      ],
    });
    expect(entry?.path).toBe("index.html");
    expect(findEntryFile({ files: [{ name: "style.css", path: "style.css" }] })).toBeNull();
  });

  it("resolves currentInfoHash and shareUrls in both wildcard-subdomain and path modes", () => {
    const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, "location");
    try {
      Object.defineProperty(globalThis, "location", {
        configurable: true,
        value: {
          protocol: "https:",
          hostname: `${VALID_HEX.toUpperCase()}.unhosted.dev`,
          port: "",
          origin: `https://${VALID_HEX}.unhosted.dev`,
          pathname: "/docs/page",
        },
      });
      expect(currentInfoHash()).toBe(VALID_HEX);
      expect(shareUrl(VALID_HEX)).toBe(`https://${VALID_HEX}.unhosted.dev/`);
      expect(shareUrls(VALID_HEX).wildcardCapable).toBe(true);

      Object.defineProperty(globalThis, "location", {
        configurable: true,
        value: {
          protocol: "http:",
          hostname: "localhost",
          port: "8787",
          origin: "http://localhost:8787",
          pathname: `/${VALID_HEX.toUpperCase()}/about`,
        },
      });
      expect(currentInfoHash()).toBe(VALID_HEX);
      expect(shareUrl(VALID_HEX)).toBe(`http://localhost:8787/${VALID_HEX}`);
      expect(shareUrls(VALID_HEX).wildcardCapable).toBe(false);
    } finally {
      if (prevDescriptor) {
        Object.defineProperty(globalThis, "location", prevDescriptor);
      } else {
        delete (globalThis as { location?: unknown }).location;
      }
    }
  });

  it("formats bytes, cache names, random keys, and SHA-256 digests deterministically", async () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 kB");
    expect(siteCacheName(VALID_HEX)).toBe(`wtd-site-${VALID_HEX}`);

    const key = randomKey();
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    expect(await sha256Hex("hello")).toBe(
      "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    );
  });

  it("preserves static HTML, CSS, and service worker security/accessibility invariants", () => {
    const staticDir = resolve(process.cwd(), "static");
    const indexHtml = readFileSync(resolve(staticDir, "index.html"), "utf8");
    const viewerHtml = readFileSync(resolve(staticDir, "viewer.html"), "utf8");
    const swJs = readFileSync(resolve(staticDir, "sw.js"), "utf8");
    const stylesCss = readFileSync(resolve(staticDir, "styles.css"), "utf8");

    expect(indexHtml).toMatch(/id="activity"[\s\S]*rel="noopener noreferrer"/);
    expect(indexHtml).toMatch(/id="error"[^>]*role="alert"/);
    expect(indexHtml).toMatch(/id="state"[^>]*aria-live="polite"/);
    expect(viewerHtml).toMatch(/id="error"[^>]*role="alert"/);
    expect(viewerHtml).toMatch(/id="state"[^>]*aria-live="polite"/);
    expect(swJs).toContain("x-content-type-options");
    expect(swJs).toContain("frame-ancestors 'self'");
    expect(stylesCss).toContain("@media (prefers-reduced-motion: no-preference)");
  });
});
