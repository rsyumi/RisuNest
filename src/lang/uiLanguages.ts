export const UI_LANGUAGES = [
    { value: 'ko', label: '한국어' },
    { value: 'en', label: 'English' },
    { value: 'ja', label: '日本語' },
    { value: 'zh-Hans', label: '简体中文' },
    { value: 'zh-Hant', label: '繁體中文' },
    { value: 'de', label: 'Deutsch' },
    { value: 'es', label: 'Español' },
    { value: 'vi', label: 'Tiếng Việt' },
] as const

export type UiLocale = typeof UI_LANGUAGES[number]['value']

/** Scripts take precedence over regions, including on devices outside the script's usual region. */
export function uiLanguageFor(locale: string | undefined): UiLocale {
    const [primary, ...parts] = (locale ?? '').toLowerCase().split(/[-_]/)
    if (primary === 'cn') return 'zh-Hans'
    if (primary === 'zh') {
        if (parts[0] === 'hant') return 'zh-Hant'
        if (parts[0] === 'hans') return 'zh-Hans'
        return ['tw', 'hk', 'mo'].includes(parts[0]) ? 'zh-Hant' : 'zh-Hans'
    }
    return UI_LANGUAGES.find(option => option.value === primary)?.value ?? 'en'
}

// Released versions, CBS and plugins read this setting directly.
export function storedLanguage(locale: string): string {
    return locale === 'zh-Hans' ? 'cn' : locale
}

/** Prefer a script-specific translation, then the generic ISO language for multilingual content. */
export function contentLanguage(entries: Record<string, string>, code: string): string {
    if (Object.hasOwn(entries, code)) return code
    const locale = uiLanguageFor(code)
    if (Object.hasOwn(entries, locale)) return locale
    if (locale === 'zh-Hans' || locale === 'zh-Hant') {
        const matching = Object.keys(entries).find(key =>
            (key === 'cn' || /^zh[-_]/i.test(key)) && uiLanguageFor(key) === locale)
        if (matching) return matching
        if (Object.hasOwn(entries, 'zh')) return 'zh'
    }
    return Object.hasOwn(entries, 'en') ? 'en' : 'xx'
}
