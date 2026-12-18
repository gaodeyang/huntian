import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { buildAppThemeCssVars } from '../../application/state/settingsStateDefaults';
import { getContrastRatio, getHslTokenRelativeLuminance } from '../../domain/colorContrast';
import { appPalette, workspaceChrome } from './boya';

const boot = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
const styles = readFileSync(new URL('./boya.css', import.meta.url), 'utf8');

for (const mode of ['light', 'dark'] as const) {
  test(`${mode}: the splash and workbench agree, even with a legacy custom accent`, () => {
    const palette = appPalette(mode);
    const vars = buildAppThemeCssVars(palette, 'theme', '');
    assert.deepEqual(buildAppThemeCssVars(palette, 'custom', '270 70% 45%'), vars);
    const block = boot.split(mode === 'dark' ? '.dark {' : ':root {')[1].split('}')[0];
    for (const [name, value] of Object.entries(vars)) assert.ok(block.includes(`${name}: ${value};`), name);
    assert.doesNotMatch(boot, /huntian_accent_mode_v1|huntian_color_v1/);
  });

  test(`${mode}: text on cards, actions and selection backgrounds stays legible`, () => {
    const p = appPalette(mode);
    for (const [ink, surface] of [
      [p.foreground, p.background], [p.mutedForeground, p.card], [p.primary, p.card],
      [p.primaryForeground, p.primary], [p.accentForeground, p.accent],
      [p.destructiveForeground, p.destructive],
    ]) {
      const a = getHslTokenRelativeLuminance(ink);
      const b = getHslTokenRelativeLuminance(surface);
      assert.ok(a != null && b != null && getContrastRatio(a, b) >= 4.5, `${ink} on ${surface}`);
    }
  });
}

test('mint is fixed, and the sidebar references app surfaces rather than terminal colors', () => {
  assert.match(styles, /--boya-mint: #24cda5;/i);
  assert.equal(workspaceChrome.accent, 'var(--boya-mint)');
  assert.equal(workspaceChrome.termBg, 'hsl(var(--card))');
  assert.doesNotMatch(styles, /https?:|\.xterm\b/);
});
