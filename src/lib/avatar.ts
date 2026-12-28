const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const APP_AVATAR = new RegExp(`^/api/avatars/${UUID}(?:/[A-Za-z0-9._-]+)+$`, "i");
const SAFE_DATA_IMAGE = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/i;

/** Only image sources that cannot become script URLs or traversal paths. */
export function safeAvatarSrc(value: unknown): string | null {
  if (typeof value !== "string" || !value || value.length > 4_000_000) return null;
  if (APP_AVATAR.test(value) && !value.includes("..") && !/[\\\u0000-\u001f\u007f]/.test(value)) return value;
  if (SAFE_DATA_IMAGE.test(value)) return value;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password && url.hostname) return url.toString();
  } catch {
    // Relative URLs other than the authenticated avatar route are not allowed.
  }
  return null;
}
