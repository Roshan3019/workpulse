/**
 * One colour per client (item 22).
 *
 * Tasks carry the client as plain text, so the colour is derived from the
 * name — deterministic, no table, and stable across screens and deploys.
 * Every solid in the palette is dark enough for white text at ≥ 4.5:1
 * (checked by tests/design-tokens.test.cjs); `soft` is the same colour mixed
 * with white for chips, with `text` readable on it at ≥ 4.5:1.
 */

export interface ClientColors {
  /** Block/bar background — carries white text. */
  solid: string;
  /** Chip background (light tint). */
  soft: string;
  /** Chip label colour. */
  text: string;
}

/**
 * Ten hues, all AA-safe behind white text: violet, teal, amber, rose, blue,
 * cyan, fuchsia, olive, crimson, indigo-violet. Red is deliberately absent —
 * red already means "busy" on every grid.
 */
const PALETTE = [
  "#6d28d9",
  "#0f766e",
  "#b45309",
  "#be185d",
  "#1d4ed8",
  "#0e7490",
  "#a21caf",
  "#4d7c0f",
  "#9f1239",
  "#9333ea",
] as const;

/** No client on the task: quiet grey, never a hue. */
const NEUTRAL: ClientColors = { solid: "#5b6575", soft: "#eef1f4", text: "#3d4654" };

function mixToward(hex: string, target: [number, number, number], ratio: number): string {
  const n = parseInt(hex.slice(1), 16);
  const src = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  const ch = src.map((c, i) => Math.round(c + (target[i] - c) * ratio));
  return `#${ch.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
}

const WHITE: [number, number, number] = [255, 255, 255];
const BLACK: [number, number, number] = [0, 0, 0];

/** djb2 — tiny, stable, good enough to spread names over ten colours. */
function hash(input: string): number {
  let h = 5381;
  for (let i = 0; i < input.length; i += 1) h = ((h << 5) + h + input.charCodeAt(i)) >>> 0;
  return h;
}

export function clientColor(client: string | null | undefined): ClientColors {
  const name = (client ?? "").trim().toLowerCase();
  if (!name) return NEUTRAL;
  const solid = PALETTE[hash(name) % PALETTE.length];
  /*
   * The chip label is the same hue, pushed toward black until it clears
   *4.5:1 on the tint — the lightest palette solids only make it to ~4.2
   * at full strength (caught by the design-tokens test).
   */
  return { solid, soft: mixToward(solid, WHITE, 0.86), text: mixToward(solid, BLACK, 0.28) };
}

/** Exposed for the design-tokens test. */
export const CLIENT_PALETTE = PALETTE;
