/**
 * The colour of a tag.
 *
 * Tags are free-form, so the colour cannot come from the tag itself -- it has
 * to be derived. The derivation is a hash into a fixed palette, which gives one
 * property the fleet needs: the same tag is the same colour on every machine,
 * in the topology and in the legend, and stays that colour in the next session.
 * A colour picked at random per render would make the picture unreadable.
 *
 * The palette is fixed rather than generated so that the hues stay far enough
 * apart to be told apart, and every entry sits at a similar lightness so a tag
 * reads the same on a light panel and on a dark canvas.
 */

const PALETTE = [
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
 * this does not, so two tags that look alike are not guaranteed the same
 * colour -- but two tags that are equal always are.
 */
function hashTag(tag: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < tag.length; index += 1) {
    hash ^= tag.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** The colour of a tag. Always the same for the same tag. */
export function tagColor(tag: string): string {
  return PALETTE[hashTag(tag) % PALETTE.length];
}

/**
 * The tags of a machine, in a stable order.
 *
 * A machine's tags come from two places -- its own and its groups' -- and the
 * order they arrive in is the order the vault happens to hold them. Sorting
 * them means the dots on a machine node do not shuffle between two renders of
 * the same vault.
 */
export function sortedTags(tags: Iterable<string>): string[] {
  return [...new Set(tags)].sort((a, b) => a.localeCompare(b));
}
