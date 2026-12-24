/**
 * Which address the TV should fetch from, and which network to look for TVs on.
 * Both come from the address the app is reached at, because inside a bridged
 * Docker container the server only sees its own private 172.x address.
 */

export function isPrivateIPv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)) {
    return false;
  }
  const [a, b] = parts.map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * Optional LAN origin for Cast devices to fetch from (e.g. when the app is on
 * HTTPS under a name the TV can't resolve). Ignored if it isn't a valid URL.
 */
export function castBaseUrl(): string | null {
  const raw = process.env.CAST_BASE_URL?.trim();
  if (!raw) return null;
  if (URL.canParse(raw) && /^https?:/i.test(raw)) return raw;
  console.warn(`[cast] ignoring invalid CAST_BASE_URL="${raw}" (expected http://host:port)`);
  return null;
}

/**
 * The origin a TV can fetch this server's files from: CAST_BASE_URL, or the
 * address this request used if that's a plain LAN IP. Null when neither works —
 * a TV can't resolve most local hostnames or trust a private certificate.
 */
export function mediaOrigin(request: Request): string | null {
  const configured = castBaseUrl();
  if (configured) return configured;
  const host = request.headers.get("host");
  if (!host || request.headers.get("x-forwarded-proto")?.startsWith("https")) return null;
  const url = `http://${host}`;
  return URL.canParse(url) && isPrivateIPv4(new URL(url).hostname) ? url : null;
}

/** An IP address of this server on the home network, for knowing where to look for TVs. */
export function lanAddress(request: Request): string | null {
  const urls = [castBaseUrl(), `http://${request.headers.get("host")}`];
  for (const url of urls) {
    if (!url || !URL.canParse(url)) continue;
    const { hostname } = new URL(url);
    if (isPrivateIPv4(hostname)) return hostname;
  }
  return null;
}
