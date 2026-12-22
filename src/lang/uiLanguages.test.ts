import { expect, it } from 'vitest'
import { contentLanguage, UI_LANGUAGES, storedLanguage, uiLanguageFor } from './uiLanguages'
import { changeLanguage, currentLocale, language, loadLanguage } from './index'

it.each([
    ['ko-KR', 'ko'], ['en-GB', 'en'], ['ja-JP', 'ja'], ['es-MX', 'es'], ['de-DE', 'de'], ['vi-VN', 'vi'],
    ['zh', 'zh-Hans'], ['zh-CN', 'zh-Hans'], ['zh-SG', 'zh-Hans'], ['zh-TW', 'zh-Hant'],
    ['zh-HK', 'zh-Hant'], ['zh-MO', 'zh-Hant'], ['zh-Hant-CN', 'zh-Hant'], ['zh_Hans_TW', 'zh-Hans'],
    ['cn', 'zh-Hans'], ['fr-CA', 'en'], [undefined, 'en'],
])('selects the UI dictionary for %s', (code, expected) => {
    expect(uiLanguageFor(code)).toBe(expected)
})

it('keeps the most recently selected language when a previous dictionary arrives late', async () => {
    const first = changeLanguage('ja')
    await changeLanguage('en')
    await first
    expect(currentLocale()).toBe('en')
    expect(document.documentElement.lang).toBe('en')
})

it('loads every saved language and exports other dictionaries without changing the UI', async () => {
    try {
        for (const { value } of UI_LANGUAGES) {
            await changeLanguage(storedLanguage(value))
            const expected = await loadLanguage(value)
            await loadLanguage('en')
            expect(currentLocale()).toBe(value)
            expect(document.documentElement.lang).toBe(value)
            expect(language.risuNest.onboarding.language).toBe(expected.risuNest.onboarding.language)
            expect(language.externalStorage.title).toBe(expected.externalStorage.title)
        }
    } finally {
        await changeLanguage('en')
    }
})

it('matches saved Chinese locales to content without losing the preferred script', () => {
    const entries = { zh: 'Chinese', 'zh-TW': 'Traditional', cn: 'Simplified', en: 'English' }
    expect(contentLanguage(entries, 'zh-Hant')).toBe('zh-TW')
    expect(contentLanguage(entries, 'zh-Hans')).toBe('cn')
    expect(contentLanguage({ zh: 'Chinese', en: 'English' }, 'cn')).toBe('zh')
    expect(contentLanguage({ zh: 'Chinese', en: 'English' }, 'zh-Hant')).toBe('zh')
    expect(contentLanguage(entries, 'de')).toBe('en')
})
