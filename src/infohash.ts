/** A v1 infohash is 40 hex chars; a base32 one is 32 chars. Both are legal DNS labels. */
const HEX40 = /^[0-9a-f]{40}$/i;
const BASE32 = /^[a-z2-7]{32}$/i;

export function isInfoHash(s: unknown): s is string {
  return typeof s === "string" && (HEX40.test(s) || BASE32.test(s));
}

/** Pull an infohash out of the hostname's first label, if it looks like one. */
export function infoHashFromHost(host: string): string | null {
  const label = host.split(":")[0].split(".")[0];
  return isInfoHash(label) ? label.toLowerCase() : null;
}

/** Pull an infohash out of the first URL path segment, if it looks like one. */
export function infoHashFromPath(pathname: string): string | null {
  const first = pathname.slice(1).split("/")[0];
  return first && isInfoHash(first) ? first.toLowerCase() : null;
}

/** Escape untrusted text for safe HTML interpolation. */
export function escapeHtml(s: unknown): string {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Check whether a URL pathname contains path traversal segments, backslashes, or null bytes. */
export function hasPathTraversal(pathname: string): boolean {
  if (pathname.includes("\0") || pathname.includes("\\")) return true;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return true;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return true;
  return decoded.split("/").some((seg) => seg === "." || seg === "..");
}

/**
 * Validate and normalize a request pathname under an allowed static prefix (e.g. "/vendor/" or
 * "/examples/"), rejecting percent-encoded traversal, dot segments, empty segments, backslashes,
 * or null bytes.
 */
export function safeStaticPath(
  pathname: string,
  allowedPrefix: string,
  opts: { allowTrailingSlash?: boolean } = {},
): string | null {
  if (pathname.includes("\0") || pathname.includes("\\")) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (!decoded.startsWith(allowedPrefix)) return null;
  if (decoded.includes("\0") || decoded.includes("\\")) return null;

  const hasTrailingSlash = decoded.length > 1 && decoded.endsWith("/");
  if (hasTrailingSlash && !opts.allowTrailingSlash) return null;

  const rest = decoded.slice(allowedPrefix.length);
  const trimmedRest = hasTrailingSlash ? rest.slice(0, -1) : rest;
  if (!trimmedRest) return null;

  const segments = trimmedRest.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) return null;

  const encoded = segments.map(encodeURIComponent).join("/");
  const normalized = `${allowedPrefix}${encoded}${hasTrailingSlash ? "/" : ""}`;
  const base = "https://assets.invalid";
  const prefixUrl = new URL(allowedPrefix, base);
  const resolved = new URL(normalized, base);
  if (!resolved.href.startsWith(prefixUrl.href)) return null;
  return normalized;
}
