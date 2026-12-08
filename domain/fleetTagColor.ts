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

import { paletteColor } from './fleetPalette';

export { FLEET_PALETTE } from './fleetPalette';

/** The colour of a tag. Always the same for the same tag. */
export function tagColor(tag: string): string {
  return paletteColor(tag);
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
