/**
 * Resolve the public origin used for OAuth and email redirects.
 *
 * A request Host header is not an allowlist: anyone can send one. Only the
 * configured site, Vercel's current deployment/branch hosts, and loopback in
 * development are accepted. An unrecognised host falls back to the configured
 * site instead of being reflected into a Location header.
 */
function parsedOrigin(value: string | null | undefined, defaultProtocol = "https"): URL | null {
  if (!value) return null;
  try {
    const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `${defaultProtocol}://${value}`;
    const url = new URL(candidate);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
    return url;
  } catch {
    return null;
  }
}

function loopbackHost(host: string): boolean {
  try {
    const url = new URL(`http://${host}`);
    return url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  } catch {
    return false;
  }
}

export function getOrigin(headers: Headers, fallback: string): string {
  const configured = parsedOrigin(fallback, "https");
  const allowed = [
    configured,
    parsedOrigin(process.env.VERCEL_PROJECT_PRODUCTION_URL),
    parsedOrigin(process.env.VERCEL_URL),
    parsedOrigin(process.env.VERCEL_BRANCH_URL),
  ].filter((url): url is URL => Boolean(url));

  const requestHost = headers.get("x-forwarded-host") ?? headers.get("host");
  if (requestHost) {
    // Compare hosts, not just strings: this also normalises default ports and
    // case. The allowed URL supplies the protocol, so a hostile proto header
    // cannot turn an HTTPS allowlisted host into an arbitrary destination.
    const match = allowed.find((url) => url.host.toLowerCase() === requestHost.toLowerCase());
    if (match) return match.origin;

    if (process.env.NODE_ENV !== "production" && loopbackHost(requestHost)) {
      const requestedProto = headers.get("x-forwarded-proto");
      const proto = requestedProto === "https" ? "https" : "http";
      const local = parsedOrigin(`${proto}://${requestHost}`, proto);
      if (local) return local.origin;
    }
  }

  return configured?.origin ?? "http://localhost:3000";
}
