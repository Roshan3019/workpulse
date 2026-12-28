/**
 * Return a same-origin, relative redirect path.
 *
 * Browsers treat backslashes as slashes while parsing URLs. Checking only for
 * `//` therefore misses `/\evil.example`, including its percent-encoded forms.
 * Decode repeatedly as well, so an encoded delimiter cannot become dangerous
 * after the first validation pass.
 */
export function safeNext(value: unknown, fallback = "/app"): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return fallback;
  if (!value.startsWith("/") || value.startsWith("//")) return fallback;

  let candidate = value;
  for (let pass = 0; pass < 10; pass += 1) {
    if (/[\\\u0000-\u001f\u007f]/.test(candidate) || candidate.startsWith("//")) return fallback;
    let decoded: string;
    try {
      decoded = decodeURIComponent(candidate);
    } catch {
      return fallback;
    }
    if (decoded === candidate) break;
    candidate = decoded;
    if (pass === 9) return fallback;
  }
  if (/[\\\u0000-\u001f\u007f]/.test(candidate) || candidate.startsWith("//")) return fallback;

  try {
    const base = "https://workpulse.invalid";
    const parsed = new URL(value, base);
    const decodedParsed = new URL(candidate, base);
    if (
      parsed.origin !== base ||
      decodedParsed.origin !== base ||
      parsed.username ||
      parsed.password ||
      !parsed.pathname.startsWith("/") ||
      parsed.pathname.startsWith("//") ||
      decodedParsed.pathname.startsWith("//")
    ) {
      return fallback;
    }
  } catch {
    return fallback;
  }

  return value;
}
