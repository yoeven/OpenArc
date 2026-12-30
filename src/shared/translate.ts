/**
 * Page translation: the languages Google Translate takes (its own list, `translate_a/l?client=chrome`, Dec 2026) and
 * the codes it wants for them. Google still says `iw`, `jw` and `tl` where BCP 47 says `he`, `jv` and `fil`, and
 * knows Chinese only as `zh-CN` and `zh-TW`.
 */

/** What a tab's translation is doing, as its UI shows it. */
export interface TabTranslate {
  /** The page's language, as a Google code. */
  source: string
  /** The language it is offered in, being translated to, or shown in. */
  target: string
  state: 'offer' | 'translating' | 'translated' | 'error'
}

const NAMES: Record<string, string> = {
  af: 'Afrikaans', sq: 'Albanian', am: 'Amharic', ar: 'Arabic', hy: 'Armenian', as: 'Assamese', ay: 'Aymara', az: 'Azerbaijani', bm: 'Bambara', eu: 'Basque', be: 'Belarusian', bn: 'Bengali', bho: 'Bhojpuri', bs: 'Bosnian', bg: 'Bulgarian',
  ca: 'Catalan', ceb: 'Cebuano', ny: 'Chichewa', 'zh-CN': 'Chinese (Simplified)', 'zh-TW': 'Chinese (Traditional)', co: 'Corsican', hr: 'Croatian', cs: 'Czech', da: 'Danish', dv: 'Dhivehi', doi: 'Dogri', nl: 'Dutch', en: 'English', eo: 'Esperanto',
  et: 'Estonian', ee: 'Ewe', tl: 'Filipino', fi: 'Finnish', fr: 'French', fy: 'Frisian', gl: 'Galician', ka: 'Georgian', de: 'German', el: 'Greek', gn: 'Guarani', gu: 'Gujarati', ht: 'Haitian Creole', ha: 'Hausa', haw: 'Hawaiian', iw: 'Hebrew',
  hi: 'Hindi', hmn: 'Hmong', hu: 'Hungarian', is: 'Icelandic', ig: 'Igbo', ilo: 'Ilocano', id: 'Indonesian', ga: 'Irish', it: 'Italian', ja: 'Japanese', jw: 'Javanese', kn: 'Kannada', kk: 'Kazakh', km: 'Khmer', rw: 'Kinyarwanda', gom: 'Konkani',
  ko: 'Korean', kri: 'Krio', ku: 'Kurdish (Kurmanji)', ckb: 'Kurdish (Sorani)', ky: 'Kyrgyz', lo: 'Lao', la: 'Latin', lv: 'Latvian', ln: 'Lingala', lt: 'Lithuanian', lg: 'Luganda', lb: 'Luxembourgish', mk: 'Macedonian', mai: 'Maithili',
  mg: 'Malagasy', ms: 'Malay', ml: 'Malayalam', mt: 'Maltese', mi: 'Maori', mr: 'Marathi', 'mni-Mtei': 'Meiteilon (Manipuri)', lus: 'Mizo', mn: 'Mongolian', my: 'Myanmar (Burmese)', ne: 'Nepali', no: 'Norwegian', or: 'Odia (Oriya)', om: 'Oromo',
  ps: 'Pashto', fa: 'Persian', pl: 'Polish', pt: 'Portuguese', pa: 'Punjabi', qu: 'Quechua', ro: 'Romanian', ru: 'Russian', sm: 'Samoan', sa: 'Sanskrit', gd: 'Scots Gaelic', nso: 'Sepedi', sr: 'Serbian', st: 'Sesotho', sn: 'Shona', sd: 'Sindhi',
  si: 'Sinhala', sk: 'Slovak', sl: 'Slovenian', so: 'Somali', es: 'Spanish', su: 'Sundanese', sw: 'Swahili', sv: 'Swedish', tg: 'Tajik', ta: 'Tamil', tt: 'Tatar', te: 'Telugu', th: 'Thai', ti: 'Tigrinya', ts: 'Tsonga', tr: 'Turkish', tk: 'Turkmen',
  ak: 'Twi', uk: 'Ukrainian', ur: 'Urdu', ug: 'Uyghur', uz: 'Uzbek', vi: 'Vietnamese', cy: 'Welsh', xh: 'Xhosa', yi: 'Yiddish', yo: 'Yoruba', zu: 'Zulu'
}

/** Every language a page can be translated to, sorted by name. */
export const TRANSLATE_LANGUAGES: { code: string; name: string }[] = Object.entries(NAMES)
  .map(([code, name]) => ({ code, name }))
  .sort((a, b) => a.name.localeCompare(b.name))

const ALIASES: Record<string, string> = { he: 'iw', jv: 'jw', fil: 'tl', nb: 'no', nn: 'no', zh: 'zh-CN', 'zh-hans': 'zh-CN', 'zh-cn': 'zh-CN', 'zh-sg': 'zh-CN', 'zh-hant': 'zh-TW', 'zh-tw': 'zh-TW', 'zh-hk': 'zh-TW', 'zh-mo': 'zh-TW', 'mni-mtei': 'mni-Mtei' }

/** A language tag (`fr-CA`, `he`, `zh-Hant`) as the Google code that covers it; '' when Google Translate has none. */
export function translateCode(tag: string | null | undefined): string {
  const lower = (tag ?? '').trim().toLowerCase().replace(/_/g, '-')
  if (!lower || lower === 'und') return ''
  const whole = ALIASES[lower] ?? (lower.startsWith('zh-') ? ALIASES[lower.split('-').slice(0, 2).join('-')] : undefined)
  if (whole) return whole
  if (NAMES[lower]) return lower
  const base = lower.split('-')[0]
  return ALIASES[base] ?? (NAMES[base] ? base : '')
}

/** The English name of a Google language code. */
export function translateLanguageName(code: string): string {
  return NAMES[code] ?? code
}
