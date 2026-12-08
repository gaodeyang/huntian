/**
 * The colours the fleet picture is drawn in.
 *
 * Tags and clusters are both free-form names the operator chose, so neither can
 * carry its own colour -- it has to be derived. The derivation is a hash into a
 * fixed palette, which gives the picture the one property it needs: the same
 * name is the same colour on every machine, in the legend and on a cluster
 * region, and stays that colour in the next session. A colour picked at random
 * per render would make the picture unreadable.
 *
 * The palette is fixed rather than generated so the hues stay far enough apart
 * to be told apart, and every entry sits at a similar lightness so a colour
 * reads the same on a light panel and on a dark canvas.
 */

export const FLEET_PALETTE = [
  '#3b82f6', // blue
  '#ef4444', // red
  '#22c55e', // green
  '#a855f7', // purple
  '#f59e0b', // amber
  '#06b6d4', // cyan
  '#ec4899', // pink
  '#84cc16', // lime
  '#8b5cf6', // violet
  '#14b8a6', // teal
] as const;

/**
 * FNV-1a, 32-bit.
 *
 * A plain sum of character codes would put `ab` and `ba` in the same place;
 * this does not, so two names that look alike are not guaranteed the same
 * colour -- but two names that are equal always are.
 */
function hashName(name: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < name.length; index += 1) {
    hash ^= name.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** The colour of a name. Always the same for the same name. */
export function paletteColor(name: string): string {
  return FLEET_PALETTE[hashName(name) % FLEET_PALETTE.length];
}
