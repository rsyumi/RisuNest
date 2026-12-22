import { expect, it } from 'vitest'
import { UI_LANGUAGES, storedLanguage, uiLanguageFor } from './uiLanguages'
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
