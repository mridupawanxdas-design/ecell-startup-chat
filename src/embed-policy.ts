// Exact origins only. Never put raw environment text into a CSP header.
export function parseEmbedOrigins(value: string | undefined): string[] {
  if (!value?.trim()) return [];
  const origins = new Set<string>();
  for (const entry of value.split(",")) {
    const token = entry.trim();
    let url: URL;
    try {
      url = new URL(token);
    } catch {
      throw new Error("ECELL_EMBED_ORIGINS must contain comma-separated HTTP(S) origins.");
    }
    const isLocal = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (
      url.username || url.password || url.hostname.includes("*") ||
      url.pathname !== "/" || url.search || url.hash ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && isLocal)) ||
      ![url.origin, url.origin + "/"].includes(token)
    ) {
      throw new Error("ECELL_EMBED_ORIGINS accepts exact HTTPS origins (HTTP only for loopback).");
    }
    origins.add(url.origin);
  }
  return [...origins];
}
