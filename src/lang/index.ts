import merge from 'lodash/merge'
import { createSubscriber } from 'svelte/reactivity'
import { languageEnglish } from './en'
import { uiLanguageFor, type UiLocale } from './uiLanguages'

export type Language = typeof import('./ko').languageKorean

const loaders: Record<Exclude<UiLocale, 'en'>, () => Promise<Language>> = {
    ko: async () => (await import('./ko')).languageKorean,
    ja: async () => (await import('./ja')).languageJapanese,
    'zh-Hans': async () => (await import('./zh-Hans')).languageChinese,
    'zh-Hant': async () => (await import('./zh-Hant')).languageChineseTraditional,
    de: async () => (await import('./de')).languageGerman,
    es: async () => (await import('./es')).languageSpanish,
    vi: async () => (await import('./vi')).languageVietnamese,
}

const loaded = new Map<UiLocale, Language>([['en', languageEnglish]])
let active: UiLocale = 'en'
let requested: UiLocale = active
let notify: (() => void) | undefined
const subscribe = createSubscriber(update => {
    notify = update
    return () => { notify = undefined }
})

export function currentLocale(): UiLocale {
    subscribe()
    return active
}

export function loadedLanguage(locale: string): Language {
    subscribe()
    return loaded.get(uiLanguageFor(locale)) ?? languageEnglish
}

// Existing components read language.foo directly. Track that read without making the entire
// dictionary deeply reactive or replacing a component's local state on language changes.
export const language: Language = new Proxy(languageEnglish, {
    get(_target, key) {
        return Reflect.get(loaded.get(currentLocale())!, key)
    },
})

export async function loadLanguage(code: string): Promise<Language> {
    const locale = uiLanguageFor(code)
    const cached = loaded.get(locale)
    if (cached || locale === 'en') return cached ?? languageEnglish
    const dictionary = await loaders[locale]()
    if (!loaded.has(locale)) loaded.set(locale, merge({}, languageEnglish, dictionary))
    return loaded.get(locale)!
}

export async function changeLanguage(code: string): Promise<void> {
    const locale = uiLanguageFor(code)
    requested = locale
    let next = locale
    if (!loaded.has(locale)) {
        try {
            await loadLanguage(locale)
        } catch (error) {
            console.error('Could not load UI language', locale, error)
            next = 'en'
        }
    }
    if (requested !== locale) return
    if (typeof document !== 'undefined') document.documentElement.lang = next
    if (active === next) return
    active = next
    notify?.()
}
