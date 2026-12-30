/** A Space without an icon shows a dot in the switcher. */
export const NO_SPACE_ICON = '●'

/** Icons chosen from the picker's Icon tab are stored by name, e.g. "icon:Rocket"; everything else is an emoji. */
export const GLYPH_PREFIX = 'icon:'

export const isGlyphIcon = (icon: string): boolean => icon.startsWith(GLYPH_PREFIX)

export const hasSpaceIcon = (icon: string): boolean => !!icon && icon !== NO_SPACE_ICON

/** The icon as text for menus and other plain-text labels; named icons have no text form. */
const spaceIconText = (icon: string): string => (hasSpaceIcon(icon) && !isGlyphIcon(icon) ? icon : '')

export function spaceLabel(space: { icon: string; name: string }, gap = ' '): string {
  const icon = spaceIconText(space.icon)
  return icon ? `${icon}${gap}${space.name}` : space.name
}
