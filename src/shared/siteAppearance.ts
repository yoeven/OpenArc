export interface SiteAppearance {
  origin: string
  preferences: Record<string, string>
  sessionPreferences?: Record<string, string>
  idbKeyval?: Record<string, string>
  localForage?: Record<string, string>
  themeCookie?: 'dark' | 'light' | 'system'
}

export type AppearanceArea = Exclude<keyof SiteAppearance, 'origin'>
export type PendingAppearance = SiteAppearance & { id: string }
