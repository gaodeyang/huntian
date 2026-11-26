import type { Monaco } from '@monaco-editor/react';
import { useEffect, useState } from 'react';
import {
  buildHuntianMonacoThemeColors,
  getHuntianEditorColors,
  getHuntianMonacoThemeName,
  getHuntianThemeSignal,
  HUNTIAN_MONACO_THEME_DARK,
  HUNTIAN_MONACO_THEME_LIGHT,
} from './huntianMonacoTheme';

export const useHuntianMonacoTheme = (
  monaco: Monaco | null | undefined,
): string => {
  const [isDarkTheme, setIsDarkTheme] = useState(() =>
    typeof document !== 'undefined' && document.documentElement.classList.contains('dark'),
  );
  const [themeSignal, setThemeSignal] = useState(() => getHuntianThemeSignal());
  const themeName = getHuntianMonacoThemeName(isDarkTheme);

  useEffect(() => {
    if (!monaco) return;

    const colors = getHuntianEditorColors(isDarkTheme);
    const themeColors = buildHuntianMonacoThemeColors(colors);

    monaco.editor.defineTheme(HUNTIAN_MONACO_THEME_DARK, {
      base: 'vs-dark',
      inherit: true,
      rules: [],
      colors: themeColors,
    });

    monaco.editor.defineTheme(HUNTIAN_MONACO_THEME_LIGHT, {
      base: 'vs',
      inherit: true,
      rules: [],
      colors: themeColors,
    });

    monaco.editor.setTheme(themeName);
  }, [monaco, isDarkTheme, themeSignal, themeName]);

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const root = document.documentElement;
    const updateTheme = () => {
      setIsDarkTheme(root.classList.contains('dark'));
      setThemeSignal(getHuntianThemeSignal());
    };
    const observer = new MutationObserver(updateTheme);
    observer.observe(root, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-active-chrome-theme'],
    });
    return () => observer.disconnect();
  }, []);

  return themeName;
};
