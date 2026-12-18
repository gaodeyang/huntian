import type { UiThemeTokens } from '../config/uiThemes';
import { pluginThemeRegistry } from '../config/pluginThemeRegistry';

// HSL channels are shared by Tailwind opacity utilities and the Electron shell.
// The brand mark is #24CDA5. Text and focus use higher-contrast shades.
const light: UiThemeTokens = {
  background: '216 23.81% 95.88%', foreground: '180 6.85% 14.31%',
  card: '0 0% 100%', cardForeground: '180 6.85% 14.31%',
  popover: '0 0% 100%', popoverForeground: '180 6.85% 14.31%',
  primary: '165 79.41% 26.67%', primaryForeground: '0 0% 100%',
  secondary: '216 24% 94%', secondaryForeground: '180 6.85% 14.31%',
  muted: '215 21% 94%', mutedForeground: '204 2.62% 37.45%',
  accent: '165 65% 90%', accentForeground: '166 81% 22%',
  destructive: '355 71% 43%', destructiveForeground: '0 0% 100%',
  border: '216 19% 89%', input: '210 14% 83%', ring: '165 79.41% 26.67%',
};
const dark: UiThemeTokens = {
  background: '210 16% 12.55%', foreground: '200 22% 94%',
  card: '208 15% 16.7%', cardForeground: '200 22% 94%',
  popover: '208 14% 19%', popoverForeground: '200 22% 94%',
  primary: '162 67% 68%', primaryForeground: '173 49% 10%',
  secondary: '209 15% 19%', secondaryForeground: '200 22% 94%',
  muted: '210 14% 21%', mutedForeground: '206 15% 73%',
  accent: '170 47% 18%', accentForeground: '162 69% 73%',
  destructive: '354 90% 73%', destructiveForeground: '350 60% 10%',
  border: '209 14% 25%', input: '208 13% 33%', ring: '162 67% 68%',
};

export function appPalette(mode: 'light' | 'dark', includePreview = true): UiThemeTokens {
  return pluginThemeRegistry.getTheme(mode, includePreview)?.tokens ?? (mode === 'dark' ? dark : light);
}

export function isBoyaPalette(tokens: UiThemeTokens): boolean {
  return tokens === light || tokens === dark;
}

// Host tree and side panels are application chrome, not part of the ANSI surface.
export const workspaceChrome = {
  termBg: 'hsl(var(--card))',
  termFg: 'hsl(var(--card-foreground))',
  mutedFg: 'hsl(var(--muted-foreground))',
  separator: 'hsl(var(--border))',
  accent: 'var(--boya-mint)',
  rowHoverBg: 'hsl(var(--muted))',
  rowActiveBg: 'hsl(var(--accent))',
  rowDropBg: 'hsl(var(--primary) / 0.2)',
  folderFg: 'hsl(var(--muted-foreground))',
};
