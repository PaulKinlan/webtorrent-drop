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

/** Check whether a URL pathname contains path traversal segments or backslashes. */
export function hasPathTraversal(pathname: string): boolean {
  if (pathname.includes("..") || pathname.includes("\\")) return true;
  try {
    const decoded = decodeURIComponent(pathname);
    return decoded.includes("..") || decoded.includes("\\");
  } catch {
    return true;
  }
}
