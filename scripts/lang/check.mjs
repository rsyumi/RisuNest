import { tokens } from './tokens.mjs'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { runnerImport } from 'vite'

const mode = process.argv[2] ?? 'check'
if (!['check', 'status', 'accept', 'glossary'].includes(mode)) throw new Error('Expected check, status, accept or glossary')
const read = path => readFileSync(path, 'utf8')
const load = async file => (await runnerImport('./src/lang/' + file + '.ts', { configFile: false })).module
const { UI_LANGUAGES } = await load('uiLanguages')
const { earlyStrings } = await load('early')
const manifest = 'translations/ko.json'
const previous = existsSync(manifest) ? JSON.parse(read(manifest)) : {}

function flatten(object, entries = new Map(), parent = '') {
    for (const [key, value] of Object.entries(object)) {
        const path = parent ? parent + '.' + key : key
        if (value && typeof value === 'object') flatten(value, entries, path)
        else {
            if (entries.has(path)) throw new Error('Duplicate language path ' + path)
            entries.set(path, value)
        }
    }
    return entries
}

function resources(text, pattern) {
    const result = {}
    for (const [, key, value] of text.matchAll(pattern)) {
        if (Object.hasOwn(result, key)) throw new Error('Duplicate resource ' + key)
        result[key] = value
    }
    if (!Object.keys(result).length) throw new Error('No localized resources found')
    return result
}

async function catalog(locale) {
    const [app] = Object.values(await load(locale))
    const suffix = locale === 'en' ? '' : locale.startsWith('zh-') ? '-b+' + locale.replace('-', '+') : '-' + locale
    const android = resources(read('src-tauri/gen/android/app/src/main/res/values' + suffix + '/strings.xml'),
        /<string name="([^"]+)"[^>]*>([\s\S]*?)<\/string>/g)
    // The default resources alone declare the product name.
    delete android.app_name
    delete android.main_activity_title
    const apple = table => resources(read('src-tauri/gen/apple/risunest_iOS/' + locale + '.lproj/' + table + '.strings'),
        /^"((?:[^"\\]|\\.)*)"\s*=\s*"((?:[^"\\]|\\.)*)";/gm)
    return flatten({ ...app, early: earlyStrings[locale], android, ios: apple('Localizable'), permissions: apple('InfoPlist') })
}

function iosLookupKeys() {
    const dir = 'crates/tauri-plugin-ios-native/ios/Sources'
    const keys = new Set()
    for (const file of readdirSync(dir).filter(name => name.endsWith('.swift'))) {
        const swift = read(dir + '/' + file)
        for (const match of swift.matchAll(/\bNSLocalizedString\s*\(\s*(?:"([^"\\]+)"\s*,)?/g)) {
            if (!match[1]) throw new Error('Expected a literal NSLocalizedString key in ' + file)
            keys.add('ios.' + match[1])
        }
    }
    return keys
}

function problem(key, original, target) {
    if (typeof original !== typeof target) return target === undefined ? 'missing' : 'type'
    if (typeof target === 'function') {
        if (original.length !== target.length) return 'argument count'
        const args = Array.from({ length: original.length }, (_, i) => 71001 + i)
        const output = target(...args)
        if (typeof output !== 'string' || !output.trim()) return 'empty result'
        const source = original(...args)
        if (args.some(value => source.includes(value) && !output.includes(value))) return 'missing argument'
    } else {
        if (original.trim() && !target.trim()) return 'empty'
        if (tokens(key, original) !== tokens(key, target)) return 'placeholders'
    }
}

// Show translators the actual labels without keeping a second copy in sync.
if (mode === 'glossary') {
    const terms = ['character', 'persona', 'loreBook', 'prompt', 'systemPrompt', 'authorNote', 'presets',
        'tokens', 'mainModel', 'submodel', 'embedding', 'temperature', 'regexScript', 'module', 'plugin', 'HypaMemory']
    const table = Object.fromEntries(terms.map(term => [term, {}]))
    for (const { value } of UI_LANGUAGES) {
        const [dictionary] = Object.values(await load(value))
        for (const term of terms) table[term][value] = dictionary[term]
    }
    console.table(table)
    process.exit(0)
}

const source = await catalog('ko')
const swiftKeys = iosLookupKeys()
for (const key of swiftKeys) if (!source.has(key)) throw new Error('Missing iOS translation key ' + key)
for (const key of source.keys()) {
    if (key.startsWith('ios.') && !swiftKeys.has(key)) throw new Error('Unused iOS translation key ' + key)
}

const fingerprint = value => createHash('sha256').update(String(value).replaceAll('\r\n', '\n')).digest('hex').slice(0, 16)
const translations = new Map()
const hashes = {}
const pending = []
let errors = 0
for (const key of [...source.keys()].sort()) {
    const value = source.get(key)
    if (typeof value !== 'function' && typeof value !== 'string') throw new Error('Invalid source at ' + key)
    hashes[key] = fingerprint(value)
    if (previous[key]?.split(':')[0] !== hashes[key]) pending.push((Object.hasOwn(previous, key) ? 'changed ' : 'added ') + key)
}
for (const key of Object.keys(previous)) if (!source.has(key)) pending.push('removed ' + key)

for (const { value } of UI_LANGUAGES) {
    const entries = value === 'ko' ? source : await catalog(value)
    const issues = []
    for (const [key, original] of source) {
        if (value !== 'ko' && mode === 'accept') {
            if (!translations.has(key)) translations.set(key, [])
            translations.get(key).push(entries.get(key))
        }
        const reason = problem(key, original, entries.get(key))
        if (reason) issues.push(reason + ' ' + key)
    }
    for (const key of entries.keys()) if (!source.has(key)) issues.push('unexpected ' + key)
    console.log(value, entries.size, 'entries,', issues.length, 'issues')
    for (const issue of issues) console.error(value, issue)
    errors += issues.length
}

console.log(pending.length, 'Korean source changes since the last translation review')
if (mode === 'accept' && !errors) {
    // A source correction can legitimately leave every translation unchanged. Require an explicit review then.
    const unchanged = []
    for (const key of Object.keys(hashes)) {
        const [oldSource, oldTargets] = previous[key]?.split(':') ?? []
        const targets = fingerprint(JSON.stringify(translations.get(key).map(text => String(text).replaceAll('\r\n', '\n'))))
        if (oldSource !== hashes[key] && oldTargets === targets) unchanged.push(key)
        hashes[key] += ':' + targets
    }
    if (unchanged.length && !process.argv.includes('--reviewed-unchanged')) {
        for (const key of unchanged) console.error('Only Korean changed:', key)
        throw new Error('Review these translations, then use lang:accept --reviewed-unchanged if they are still correct.')
    }
    mkdirSync('translations', { recursive: true })
    writeFileSync(manifest, JSON.stringify(hashes, null, 2) + '\n')
} else {
    if (mode === 'status') for (const key of pending) console.log(key)
    if (errors || (pending.length && mode === 'check')) process.exitCode = 1
}
