import { usePluginThemeRevision } from '../state/usePluginThemeRuntime';
import type React from 'react';
import { useMemo } from 'react';

import { useAppearanceChromeStore } from '../state/appearanceChromeStore';
import { useSettingsChromeStore } from '../state/settingsChromeStore';
import { buildAppThemeCssVars } from '../state/settingsStateDefaults';
import { appPalette } from '../../infrastructure/theme/boya';

/**
 * App theme CSS variables for surfaces that need them (vault surface, plugin
 * theme tokens). Reads accent from appearanceChromeStore and UI theme ids from
 * settingsChromeStore so accent drags only re-render the leaf that applies the
 * vars, never the App shell.
 */
export function useAppThemeStyle(includePreview = true): React.CSSProperties {
  const pluginThemeRevision = usePluginThemeRevision();
  const { accentMode, customAccent } = useAppearanceChromeStore();
  const { resolvedTheme } = useSettingsChromeStore();
  return useMemo(() => {
    void pluginThemeRevision; // Plugin selections and previews are external state.
    const tokens = appPalette(resolvedTheme, includePreview);
    return {
      ...buildAppThemeCssVars(tokens, accentMode, customAccent),
      colorScheme: resolvedTheme,
    } as React.CSSProperties;
  }, [accentMode, customAccent, resolvedTheme, pluginThemeRevision, includePreview]);
}
