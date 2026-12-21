import React, { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { CssBaseline, GlobalStyles, ThemeProvider, createTheme, useMediaQuery } from '@mui/material';

export type ModeSetting = 'light' | 'dark' | 'system';
const KEY = 'ilwms.colorMode';

interface ColorModeState { setting: ModeSetting; mode: 'light' | 'dark'; setSetting: (m: ModeSetting) => void }
const Ctx = createContext<ColorModeState>({ setting: 'system', mode: 'light', setSetting: () => undefined });
export const useColorMode = () => useContext(Ctx);

/**
 * Light and dark themes. Dark mode is its own set of steps, not an inverted light theme:
 * near-black surfaces, softened text, and a lighter primary blue that keeps 4.5:1 contrast.
 * The chart series colors are the same in both modes (checked against both surfaces).
 */
function buildTheme(mode: 'light' | 'dark') {
  const dark = mode === 'dark';
  return createTheme({
    palette: dark ? {
      mode,
      primary: { main: '#6ea8ff' },
      background: { default: '#141414', paper: '#1e1e1e' },
      text: { primary: '#ececec', secondary: '#a8a8a8' },
      divider: '#333333',
    } : {
      mode,
      primary: { main: '#1757ac' },
      background: { default: '#f9f9f9', paper: '#ffffff' },
      text: { primary: '#191919', secondary: '#666666' },
      divider: '#e7e7e7',
    },
    shape: { borderRadius: 6 },
    typography: { fontFamily: 'Roboto, system-ui, "Segoe UI", sans-serif' },
    components: {
      MuiButton: { defaultProps: { disableElevation: true } },
      // The app bar keeps the brand blue in light mode and becomes a dark surface in dark mode.
      MuiAppBar: { styleOverrides: { root: dark ? { backgroundColor: '#1b2533', backgroundImage: 'none' } : {} } },
      MuiPaper: { styleOverrides: { root: { backgroundImage: 'none' } } },
    },
  });
}

export function ColorModeProvider({ children }: { children: React.ReactNode }) {
  const prefersDark = useMediaQuery('(prefers-color-scheme: dark)', { noSsr: true });
  const [setting, setSettingState] = useState<ModeSetting>('system');
  useEffect(() => {
    const saved = typeof window !== 'undefined' ? window.localStorage.getItem(KEY) : null;
    if (saved === 'light' || saved === 'dark' || saved === 'system') setSettingState(saved);
  }, []);
  const setSetting = (m: ModeSetting) => {
    setSettingState(m);
    try { window.localStorage.setItem(KEY, m); } catch (e) { /* private mode: keep it for this visit */ }
  };
  const mode: 'light' | 'dark' = setting === 'system' ? (prefersDark ? 'dark' : 'light') : setting;
  const theme = useMemo(() => buildTheme(mode), [mode]);
  return (
    <Ctx.Provider value={{ setting, mode, setSetting }}>
      <ThemeProvider theme={theme}>
        <CssBaseline enableColorScheme />
        {/* Paper documents print black on white whichever mode is on screen. */}
        {mode === 'dark' && <GlobalStyles styles={{ '@media print': {
          'body, .MuiPaper-root, .MuiDialog-paper': { backgroundColor: '#ffffff !important', color: '#191919 !important' },
          '.MuiTypography-root, .MuiTableCell-root, .MuiChip-label': { color: '#191919 !important' },
        } }} />}
        {children}
      </ThemeProvider>
    </Ctx.Provider>
  );
}
