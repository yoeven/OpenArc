import { useLayoutEffect, useMemo } from 'react'
import type { Space } from '@shared/types'
import { ARC_DEFAULT_THEME, resolveTheme, themeToCssVars, type ResolvedTheme } from '@shared/theme'
import { useActiveSpace, useStore, useWindowState } from './store'

function useResolvedTheme(space?: Space): ResolvedTheme {
  const active = useActiveSpace()
  const win = useWindowState()
  const systemDark = useStore((s) => s.systemDark)
  const preview = useStore((s) => s.themePreview?.spaceId === (space ?? active)?.id ? s.themePreview?.theme : undefined)
  const target = preview ?? (space ?? active)?.theme ?? (win?.kind === 'little' ? ARC_DEFAULT_THEME : undefined)
  const incognito = win?.kind === 'incognito'
  return useMemo(
    () => resolveTheme(target ?? { colors: ['#6E6AE8'], mode: 'system', grain: 0.1, intensity: 0.5 }, systemDark, incognito),
    [target, systemDark, incognito]
  )
}

/** Applies the active space theme as CSS variables on the document. */
export function useApplyTheme(space?: Space): ResolvedTheme {
  const theme = useResolvedTheme(space)
  useLayoutEffect(() => {
    const root = document.documentElement
    for (const [k, v] of Object.entries(themeToCssVars(theme))) root.style.setProperty(k, v)
    root.style.colorScheme = theme.dark ? 'dark' : 'light'
    root.dataset.dark = String(theme.dark)
  }, [theme])
  return theme
}

/** Theme for internal pages and dialogs that follow the app appearance setting. */
export function useAppearanceDark(): boolean {
  const systemDark = useStore((s) => s.systemDark)
  const appearance = useStore((s) => s.app?.settings.appearance ?? 'system')
  return appearance === 'dark' || (appearance === 'system' && systemDark)
}
