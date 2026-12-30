// Chromium includes a non-standard default in the sequence of available zoom steps.
const PRESETS = [0.25, 1 / 3, 0.5, 2 / 3, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5]

export function zoomLevels(fallback: number): number[] {
  const index = PRESETS.findIndex(level => Math.round(level * 100) === Math.round(fallback * 100))
  if (index === -1) return [...PRESETS, fallback].sort((a, b) => a - b)
  return PRESETS.map((level, i) => i === index ? fallback : level)
}

export function stepZoom(current: number, direction: number, fallback: number): number {
  const levels = zoomLevels(fallback)
  return direction > 0
    ? levels.find(level => level > current + 0.001) ?? 5
    : levels.reverse().find(level => level < current - 0.001) ?? 0.25
}
