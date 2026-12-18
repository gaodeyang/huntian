// Widths are in CSS pixels. Old horizontal menu widths have a separate
// storage key so an upgrade starts on the same rail as the terminal.
export const VAULT_RAIL = { compact: 56, normal: 88, maximum: 320 } as const;

export function vaultRailLayout(width: number) {
  const size = Math.max(VAULT_RAIL.compact, Math.min(VAULT_RAIL.maximum, width || VAULT_RAIL.normal));
  return {
    width: size,
    mode: size < 76 ? 'compact' : size < 156 ? 'rail' : 'wide',
  } as const;
}
