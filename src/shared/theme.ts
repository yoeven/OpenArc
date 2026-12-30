import type { SpaceTheme } from './types'

interface HSL {
  h: number
  s: number
  l: number
}

export function hexToHsl(hex: string): HSL {
  const m = hex.replace('#', '')
  const n = m.length === 3 ? m.split('').map((c) => c + c).join('') : m
  const r = parseInt(n.slice(0, 2), 16) / 255
  const g = parseInt(n.slice(2, 4), 16) / 255
  const b = parseInt(n.slice(4, 6), 16) / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  let h = 0
  let s = 0
  if (max !== min) {
    const d = max - min
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0)
    else if (max === g) h = (b - r) / d + 2
    else h = (r - g) / d + 4
    h *= 60
  }
  return { h, s, l }
}

export function hslToHex({ h, s, l }: HSL): string {
  const k = (n: number): number => (n + h / 30) % 12
  const a = s * Math.min(l, 1 - l)
  const f = (n: number): number => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))
  const to = (x: number): string =>
    Math.round(Math.max(0, Math.min(1, x)) * 255)
      .toString(16)
      .padStart(2, '0')
  return `#${to(f(0))}${to(f(8))}${to(f(4))}`
}

const clamp = (v: number, lo = 0, hi = 1): number => Math.max(lo, Math.min(hi, v))

/** WCAG relative luminance of a #rrggbb colour. */
function luminance(hex: string): number {
  const channel = (i: number): number => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5)
}

/** Darkens the accent until white text on it stays legible: teal, green and yellow are far lighter than blue at the same HSL lightness. */
function legibleAccent(h: number, s: number, l: number): string {
  let hex = hslToHex({ h, s, l })
  while (l > 0.22 && 1.05 / (luminance(hex) + 0.05) < 4) {
    l -= 0.02
    hex = hslToHex({ h, s, l })
  }
  return hex
}

/**
 * The macOS HUD material behind the window, measured on macOS 27 over black and white backdrops:
 * it shows `lift + gain × the blurred desktop` (0-255), in the app's light or dark appearance.
 */
const GLASS = { dark: { lift: 27, gain: 0.553 }, light: { lift: 120, gain: 0.475 } }

/** Share of the desktop that shows through the window of a theme picked in OpenArc: more at low intensity. */
const translucency = (intensity: number): number => 0.3 - 0.195 * clamp(intensity)

/**
 * A theme picked in Arc, measured in Arc on macOS 27 for #666789 at intensity 0.884: the colour is painted as picked, flat,
 * at 63% over a light glass that shows `lift + gain × desktop` and turns into the flat `idle` grey in an inactive window.
 * Other intensities are not measured; the colour is assumed to turn opaque at full intensity.
 */
const ARC_GLASS = { lift: [74, 72.5, 77], gain: 0.445, idle: [191, 190, 197] }
const arcGlassShare = (intensity: number): number => clamp(3.2 * (1 - clamp(intensity)), 0, 0.6)

/**
 * Arc's own theme, shown by a Space that never picked one, measured in Arc in the dark appearance: the window's colours over
 * a black desktop from the top left corner to `end` of the way to the bottom right, the desktop's share, and the inactive
 * window's flat colours. The light appearance is not measured and guesses the same hues.
 */
const ARC_DEFAULT = {
  dark: { over: [[13, 14.1, 33.5], [30, 13.6, 33.5]], idle: [[10.4, 10, 29], [25, 9.5, 28]], end: 78, through: 0.133 },
  light: { over: [[191, 189, 215], [207, 186, 205]], idle: [[214, 212, 238], [230, 209, 228]], end: 78, through: 0.133 }
}

/** The theme of a Space that came from Arc without one. Its colour only feeds the accent and the theme editor. */
export const ARC_DEFAULT_THEME: SpaceTheme = { colors: ['#6E6AE8'], mode: 'system', grain: 0, intensity: 0.6, arc: 'default' }

const rgbOf = (hex: string): number[] => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))
const rgb = (c: number[]): string => `rgb(${c.map((v) => Math.round(clamp(v, 0, 255))).join(', ')})`

/** The tint that, painted over glass showing through by `through`, gives `over + through × gain × desktop`. */
function glassTint(over: number[], through: number, glass: { lift: number; gain: number }): string {
  const channels = over.map((c) => Math.round(clamp((c - through * glass.lift) / (1 - through), 0, 255)))
  return `rgba(${channels.join(', ')}, ${(1 - through).toFixed(3)})`
}

/** One colour of the window's gradient: what shows over a black desktop, in an inactive window (null: the glass's own), and with no desktop behind. */
interface WindowStop {
  over: number[]
  idle: number[] | null
  solid: number[]
}

export interface ResolvedTheme {
  dark: boolean
  /** Opaque theme gradient, for panels that can't show the desktop (hover sidebar, previews). */
  background: string
  /** Tint painted over the window's glass (behind the sidebar and around the page card). */
  windowBackground: string
  /** Flat background of an inactive window; null when the glass's own inactive colour is used. */
  idleBackground: string | null
  /** Solid fallback color of the background. */
  base: string
  accent: string
  accentText: string
  devToolbar?: string
  folderFill?: string
  /** The Command Bar's selected row and site search capsule. */
  select: string
  /** The toast card's fill and text, and the fill and outline of the button inside it. */
  toast: string
  toastText: string
  toastChip: string
  toastChipEdge: string
  text: string
  textDim: string
  textFaint: string
  hover: string
  active: string
  pill: string
  tile: string
  /** The selected Favorite: `tileActive` sits under the favicon glow that shows as its rim, `tileFill` covers the middle. */
  tileActive: string
  tileFill: string
  divider: string
  overlayBg: string
  overlayBorder: string
  grain: number
}

/** `systemDark` is the app's appearance, which is also the appearance of the glass behind the window. */
export function resolveTheme(theme: SpaceTheme, systemDark: boolean, incognito = false): ResolvedTheme {
  const dark = incognito || theme.mode === 'dark' || (theme.mode === 'system' && systemDark)
  const hexes = theme.colors.length ? theme.colors : ['#6E6AE8']
  const colors = hexes.map(hexToHsl)
  const intensity = clamp(theme.intensity)
  const arc = incognito ? undefined : theme.arc
  const glass = systemDark ? GLASS.dark : GLASS.light

  const shade = (c: HSL, i: number): string => {
    if (dark) return hslToHex({ h: c.h, s: clamp(c.s * (0.35 + 0.5 * intensity)), l: clamp(0.045 + 0.07 * intensity + i * 0.012) })
    return hslToHex({ h: c.h, s: clamp(c.s * (0.45 + 0.5 * intensity)), l: clamp(0.9 - 0.2 * intensity - i * 0.02) })
  }

  /** `k` is the desktop's share of the window. */
  let k: number
  let stops: WindowStop[]
  let angle = '150deg'
  let end = 100
  if (arc === 'default') {
    const measured = dark ? ARC_DEFAULT.dark : ARC_DEFAULT.light
    k = measured.through
    angle = 'to bottom right'
    end = measured.end
    stops = measured.over.map((over, i) => ({ over, idle: measured.idle[i], solid: over.map((c) => c / (1 - k)) }))
  } else if (arc === 'custom') {
    const share = arcGlassShare(intensity)
    k = share * ARC_GLASS.gain
    const paint = (hex: string): WindowStop => {
      const tint = rgbOf(hex).map((c) => (1 - share) * c)
      const over = tint.map((c, i) => c + share * ARC_GLASS.lift[i])
      return { over, idle: tint.map((c, i) => c + share * ARC_GLASS.idle[i]), solid: over.map((c) => c / (1 - k)) }
    }
    stops = (hexes.length === 1 ? [hexes[0], hexes[0]] : hexes).map(paint)
    angle = 'to bottom right'
  } else {
    const single = colors.length === 1
    const shades = incognito ? ['#0d0f13', '#0d0f13'] : single ? [shade(colors[0], 1), shade(colors[0], 0)] : colors.map((c, i) => shade(c, i))
    if (incognito || single) angle = '160deg'
    end = incognito ? 70 : single ? 60 : 100
    let through = Math.min((incognito ? 0 : translucency(intensity)) / glass.gain, 0.9)
    // A light theme can't be mixed from dark glass (or the reverse), so there the colour wins and less of the desktop shows.
    if (dark !== systemDark) for (const c of shades.flatMap(rgbOf)) through = Math.min(through, dark ? c / (glass.gain * c + glass.lift) : (255 - c) / (255 - glass.gain * c - glass.lift))
    k = through * glass.gain
    // An inactive dark window is flat and a touch darker than the active one over a black desktop, as Arc's is.
    stops = shades.map(rgbOf).map((c) => ({ over: c.map((v) => (1 - k) * v), idle: dark ? c.map((v, i) => (1 - k) * v - [30, 22, 22][i] * k) : null, solid: c }))
  }
  const through = k / glass.gain
  const gradient = (paint: (stop: WindowStop) => string): string => `linear-gradient(${angle}, ${stops.map((s, i) => `${paint(s)} ${Math.round((i / (stops.length - 1)) * end)}%`).join(', ')})`
  const background = gradient((s) => rgb(s.solid))
  const windowBackground = gradient((s) => glassTint(s.over, through, glass))
  const idleBackground = stops[0].idle ? gradient((s) => rgb(s.idle ?? s.solid)) : null
  const base = rgb(stops[incognito || (!arc && colors.length === 1) ? 1 : 0].solid)

  const a = colors[0]
  const accent = legibleAccent(a.h, clamp(Math.max(a.s, 0.45)), dark ? 0.52 : 0.5)
  // Arc's Command Bar selects in a muted take on a picked theme: measured (102, 103, 119) for #666789 in the dark appearance.
  // Other colours and the light appearance follow the same fit unmeasured; every other theme keeps the accent, as Arc's default theme does.
  const select = arc === 'custom' ? legibleAccent(a.h, a.s * 0.55, clamp(a.l - 0.03, 0.2, 0.6)) : accent
  // Developer toolbar on the picked #666789 Space measured #5f6070. Only imported single-colour themes follow that fit.
  const devToolbar = arc === 'custom' && hexes.length === 1 ? legibleAccent(a.h, a.s * 0.56, clamp(a.l - 0.063, 0.2, 0.6)) : undefined

  // Arc's toast card, top to bottom, measured in the dark appearance. Its default theme gives a deep purple card with white text
  // and a button of 20% white with a light outline. A picked colour gives a light card in its hue with black text and a button
  // of 57% white with a dark outline: #666786 measured (151, 152, 209) to (119, 121, 195), which is its saturation times 2.85
  // at lightness 0.706 and 0.616. Other colours and the light appearance follow that fit unmeasured.
  const toastS = clamp(a.s * 2.85, 0, 0.75)
  const chip = (shine: number, fill: number): string => `linear-gradient(rgba(255,255,255,${shine}), rgba(255,255,255,${shine * 0.7}) 2.75px, rgba(255,255,255,0) 3.5px), rgba(255,255,255,${fill})`
  const toast =
    incognito || (arc === 'default' && dark)
      ? { toast: 'linear-gradient(rgb(41, 18, 79), rgb(33, 14, 63))', toastText: '#ffffff', toastChip: chip(0.11, 0.2), toastChipEdge: '0 0 0 0.5px rgba(255,255,255,0.1), inset 0 0 0 0.5px rgba(255,255,255,0.1)' }
      : {
          toast: `linear-gradient(${hslToHex({ h: a.h, s: toastS, l: 0.706 })}, ${hslToHex({ h: a.h, s: toastS, l: 0.616 })})`,
          toastText: '#000000',
          toastChip: chip(0.24, 0.57),
          toastChipEdge: '0 0 0 0.5px rgba(0,0,0,0.16)'
        }

  if (incognito) {
    return {
      dark: true,
      background,
      windowBackground,
      idleBackground,
      base,
      accent: '#4248cf',
      accentText: '#ffffff',
      select: '#434ad5',
      ...toast,
      text: 'rgba(255,255,255,0.92)',
      textDim: 'rgba(255,255,255,0.6)',
      textFaint: 'rgba(255,255,255,0.35)',
      hover: 'rgba(255,255,255,0.06)',
      active: '#3d3e42',
      pill: '#323436',
      tile: 'rgba(255,255,255,0.1)',
      tileActive: 'rgba(255,255,255,0.5)',
      tileFill: 'rgba(135,135,141,0.8)',
      divider: 'rgba(255,255,255,0.08)',
      overlayBg: '#181818',
      overlayBorder: 'rgba(255,255,255,0.12)',
      grain: 0
    }
  }

  return dark
    ? {
        dark,
        background,
        windowBackground,
        idleBackground,
        base,
        accent,
        accentText: '#ffffff',
        devToolbar: hexes.length === 1 && hexes[0].toLowerCase() === '#6e6ae8' ? '#343bcc' : devToolbar ?? select,
        select,
        ...toast,
        folderFill: arc === 'default' ? '#2d4afc' : undefined,
        text: arc === 'default' ? '#dfdfff' : 'rgba(255,255,255,0.92)',
        textDim: 'rgba(255,255,255,0.58)',
        textFaint: 'rgba(255,255,255,0.32)',
        hover: 'rgba(255,255,255,0.09)',
        active: 'rgba(255,255,255,0.17)',
        pill: 'rgba(255,255,255,0.1)',
        tile: 'rgba(255,255,255,0.1)',
        tileActive: 'rgba(255,255,255,0.5)',
        tileFill: 'rgba(135,135,141,0.8)',
        divider: 'rgba(255,255,255,0.08)',
        overlayBg: '#161616',
        overlayBorder: 'rgba(255,255,255,0.12)',
        grain: theme.grain
      }
    : {
        dark,
        background,
        windowBackground,
        idleBackground,
        base,
        accent,
        accentText: '#ffffff',
        select,
        ...toast,
        text: 'rgba(0,0,0,0.86)',
        textDim: 'rgba(0,0,0,0.55)',
        textFaint: 'rgba(0,0,0,0.32)',
        hover: 'rgba(255,255,255,0.32)',
        active: 'rgba(255,255,255,0.78)',
        pill: 'rgba(0,0,0,0.06)',
        tile: 'rgba(255,255,255,0.4)',
        tileActive: 'rgba(255,255,255,0.9)',
        tileFill: 'rgba(255,255,255,0.78)',
        divider: 'rgba(0,0,0,0.08)',
        overlayBg: '#ffffff',
        overlayBorder: 'rgba(0,0,0,0.1)',
        grain: theme.grain
      }
}

export function themeToCssVars(t: ResolvedTheme): Record<string, string> {
  return {
    '--oa-bg': t.background,
    '--oa-window-bg': t.windowBackground,
    '--oa-idle-bg': t.idleBackground ?? 'transparent',
    '--oa-base': t.base,
    '--oa-accent': t.accent,
    '--oa-accent-text': t.accentText,
    '--oa-select': t.select,
    '--oa-folder-fill': t.folderFill ?? t.select,
    '--oa-dev-toolbar': t.devToolbar ?? t.select,
    '--oa-toast': t.toast,
    '--oa-toast-text': t.toastText,
    '--oa-toast-chip': t.toastChip,
    '--oa-toast-chip-edge': t.toastChipEdge,
    '--oa-text': t.text,
    '--oa-text-dim': t.textDim,
    '--oa-text-faint': t.textFaint,
    '--oa-hover': t.hover,
    '--oa-active': t.active,
    '--oa-pill': t.pill,
    '--oa-tile': t.tile,
    '--oa-tile-active': t.tileActive,
    '--oa-tile-fill': t.tileFill,
    '--oa-divider': t.divider,
    '--oa-overlay-bg': t.overlayBg,
    '--oa-overlay-border': t.overlayBorder,
    '--oa-grain': String(t.grain)
  }
}

export const THEME_PRESETS: SpaceTheme[] = [
  { colors: ['#6E6AE8'], mode: 'dark', grain: 0.1, intensity: 0.6 },
  { colors: ['#F2A65A', '#E5625E'], mode: 'light', grain: 0.15, intensity: 0.55 },
  { colors: ['#5BC0EB', '#9BC53D'], mode: 'light', grain: 0.1, intensity: 0.5 },
  { colors: ['#FF7AA2', '#B388FF'], mode: 'light', grain: 0.2, intensity: 0.6 },
  { colors: ['#2EC4B6'], mode: 'dark', grain: 0.1, intensity: 0.5 },
  { colors: ['#E4C1F9', '#A9DEF9', '#D0F4DE'], mode: 'light', grain: 0.12, intensity: 0.45 },
  { colors: ['#FFD166'], mode: 'light', grain: 0.1, intensity: 0.6 },
  { colors: ['#8D99AE'], mode: 'system', grain: 0, intensity: 0.2 }
]

export const DEFAULT_THEME: SpaceTheme = THEME_PRESETS[0]
