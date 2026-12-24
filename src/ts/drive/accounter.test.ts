import { beforeEach, expect, it, vi } from 'vitest'
import type { Database } from '../storage/database.svelte'
import { encodeRisuSaveLegacy, RisuSaveType } from '../storage/risuSave'
import { blockRisuSave } from '../storage/risuSave.testSupport'
import { coldStorageHeader } from '../process/coldstorageData'
import { changeLanguage, language } from 'src/lang'
const f = vi.hoisted(() => ({
    fetch: vi.fn(), confirm: vi.fn(), action: vi.fn(), select: vi.fn(), characters: vi.fn(), readCold: vi.fn(), error: vi.fn(),
    installed: null as Database | null,
    options: undefined as import('../storage/saveCoordinator').PersistentReplacementOptions | undefined,
    native: false,
    sionyw: { active: false, version: 0 },
    login: vi.fn<typeof import('../sionyw')['loginToSionyw']>(),
    ask: vi.fn(async (_message: string) => true),
    legacyLogin: vi.fn(async () => ''),
    database: {} as Database,
}))
const present = (value: unknown) => ({ kind: 'present' as const, value })
vi.mock('../sionyw', async () => (await import('../sionyw.testSupport')).sionywModule(f.sionyw, {
    fetchProtectedResource: f.fetch, loginToSionyw: f.login, needsSionywLoginOnThisDevice: () => f.database.account?.sionyw === true && !f.sionyw.active,
}))
vi.mock('../stores.svelte', () => ({ DBState: { get db() { return f.database } } }))
vi.mock('../alert', async () => (await import('./backupRestore.testSupport')).alertModule({
    alertConfirm: f.ask, alertRisuServiceTOS: async () => true, alertLogin: f.legacyLogin, alertCheckboxConfirm: f.confirm, alertActionConfirm: f.action, alertSelect: f.select, alertError: f.error }))
vi.mock('../platform', async () => (await import('../platform.testSupport')).platformModule(() => ({ runtime: f.native ? 'tauri' : 'web', os: 'windows' })))
vi.mock('../storage/database.svelte', async () => (await import('./backupRestore.testSupport')).databaseModule(() => f.database))
vi.mock('../storage/libraryCharacters', async () => (await import('./backupRestore.testSupport')).libraryCharactersModule(f.characters))
vi.mock('../storage/persistentDataRuntime.svelte', async () => (await import('./backupRestore.testSupport')).persistentRuntimeModule({
    replacePersistentDatabase: async (database, _reason, options) => {
        f.installed = database
        f.options = options
        options?.onPluginsRestarted?.()
        return { kind: 'committed', revision: 2, projection: 'applied' }
    },
}))
vi.mock('../process/coldstorage.svelte', async () => ({
    ...(await import('./backupRestore.testSupport')).coldStorageModule(),
    getAccountColdStorageItem: f.readCold,
}))
vi.mock('../globalApi.svelte', async () => ({ AppendableBuffer: (await import('../appendableBuffer')).AppendableBuffer }))
vi.mock('../characterCards', async () => ({ ...(await import('./backupRestore.testSupport')).characterCardsModule(), realmHubURL: 'https://cards.invalid' }))
import { isOwnRealmCard, loadRisuAccountBackup, loadRisuAccountData, removeRealmCard, saveRisuAccountData } from './accounter'
import { allowSionywRelogin, fetchAccountResource } from '../storage/accountRequest'
import { startSionywLogin } from '../sionyw.testSupport'

beforeEach(() => {
    changeLanguage('en')
    vi.unstubAllGlobals()
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() })
    f.database = { account: { id: 'account', token: 'legacy-account-token', data: {} } } as Database
    f.sionyw.active = false
    f.login.mockReset().mockImplementation(async () => startSionywLogin(f.sionyw))
    f.ask.mockReset().mockResolvedValue(true)
    f.legacyLogin.mockReset().mockResolvedValue('')
    allowSionywRelogin()
    f.error.mockReset()
    f.fetch.mockReset().mockImplementation(async (path: string) => path === '/hub/backup/list'
        ? Response.json(['1700000000000'])
        : new Response('stopped by the test', { status: 500 }))
    f.select.mockReset().mockResolvedValue('0')
    f.confirm.mockReset().mockResolvedValue({ confirmed: false, checked: false })
    f.action.mockReset().mockResolvedValue(true)
    f.native = false
    f.options = undefined
    f.characters.mockReset()
    f.readCold.mockReset()
    f.installed = null
})

it('downloads the selected backup without asking when the library holds no character', async () => {
    f.characters.mockResolvedValue(false)
    await loadRisuAccountBackup()
    expect(f.confirm).not.toHaveBeenCalled()
    expect(f.fetch).toHaveBeenCalledWith('/hub/backup/get', expect.anything())
})

it('asks before replacing a library that holds a character, and declining keeps it', async () => {
    f.characters.mockResolvedValue(true)
    await loadRisuAccountBackup()
    expect(f.confirm).toHaveBeenCalledOnce()
    expect(f.fetch).not.toHaveBeenCalledWith('/hub/backup/get', expect.anything())
})

function serveBackup(database: object) {
    serveBackupBytes(encodeRisuSaveLegacy(database))
}

function serveBackupBytes(bytes: Uint8Array) {
    f.fetch.mockImplementation(async (path: string) => path === '/hub/backup/list'
        ? Response.json(['1700000000000'])
        : new Response(bytes as BodyInit, { status: 200 }))
    f.characters.mockResolvedValue(false)
}

function serveColdBackup() {
    serveBackup({
        characters: [{ type: 'character', chaId: 'cold-character', name: 'Synthetic', coldstorage: 'character-body', chats: [] }],
        botPresets: [],
    })
    f.readCold.mockImplementation(async (key: string) => present(key === 'character-body' ? {
        character: {
            type: 'character', chaId: 'cold-character', name: 'Synthetic',
            chats: [{ id: 'chat-1', message: [{ role: 'char', data: coldStorageHeader + 'chat-body' }] }],
        },
    } : [{ role: 'char', data: 'Synthetic restored message' }]))
}

it('expands account history character and nested chat cold payloads before activation', async () => {
    serveColdBackup()

    await loadRisuAccountBackup()

    expect(f.installed?.characters[0].chats[0].message).toEqual([
        expect.objectContaining({ role: 'char', data: 'Synthetic restored message' }),
    ])
    expect(f.installed?.characters[0]).not.toHaveProperty('coldstorage')
})

it('names a group an account backup stores cold, and leaves it out', async () => {
    serveColdBackup()
    f.readCold.mockResolvedValue(present({ character: { type: 'group', chaId: 'cold-character', name: 'Synthetic', chats: [] } }))

    await loadRisuAccountBackup()

    expect(f.action).toHaveBeenCalledWith(expect.objectContaining({
        description: language.portableBackup.omittedRestoreData.excludedCharacters(1),
    }))
    expect(f.installed?.characters).toEqual([])
})

it.each([
    { kind: 'missing' }, { kind: 'unreadable' }, present(null), present({ unsupported: true }), present({ message: 'invalid' }),
    new Error('Synthetic cold fetch failed'),
])(
    'keeps the current library when an account history cold payload is unavailable or malformed',
    async (unavailable) => {
        serveColdBackup()
        if (unavailable instanceof Error) f.readCold.mockRejectedValue(unavailable)
        else f.readCold.mockResolvedValue(unavailable)

        await expect(loadRisuAccountBackup()).resolves.toBeUndefined()

        expect(f.installed).toBeNull()
        expect(f.error).toHaveBeenCalledWith(language.accountBackupUnavailable)
    },
)

it('keeps the current library when a restored cold character has an unavailable nested chat', async () => {
    serveColdBackup()
    const readCold = f.readCold.getMockImplementation()!
    f.readCold.mockImplementation(async (key: string) => key === 'chat-body' ? { kind: 'missing' } : readCold(key))

    await expect(loadRisuAccountBackup()).resolves.toBeUndefined()

    expect(f.installed).toBeNull()
    expect(f.error).toHaveBeenCalledWith(language.accountBackupUnavailable)
})

it.each([
    ['ko', '계정 백업의 일부 데이터를 가져오지 못해 복원하지 않았습니다.'],
    ['en', 'The account backup was not restored because some data could not be retrieved.'],
])('shows the unavailable account backup alert in %s without rejecting', async (locale, message) => {
    await changeLanguage(locale)
    serveColdBackup()
    f.readCold.mockResolvedValue({ kind: 'missing' })

    await expect(loadRisuAccountBackup()).resolves.toBeUndefined()

    expect(f.installed).toBeNull()
    expect(f.error).toHaveBeenCalledWith(message)
})

function servePluginBackup() {
    serveBackup({
        characters: [],
        botPresets: [],
        pluginCustomStorage: { inline: 'kept', _coldpluginIndex: 'dangling-index', _coldplugin: { zero: 'legacy-zero', huge: 'legacy-huge' } },
    })
    f.readCold.mockImplementation(async (key: string) => key === 'legacy-zero' ? present(0)
        : key === 'legacy-huge' ? { kind: 'too-large' } : { kind: 'missing' })
}

it.each([false, true])('imports account backup plugin values and reports a dangling index and an oversized value (native %s)', async (native) => {
    f.native = native
    servePluginBackup()

    await loadRisuAccountBackup()

    expect(f.installed?.pluginCustomStorage).toStrictEqual({ inline: 'kept', zero: 0 })
    const warnings = [
        language.portableBackup.omittedRestoreData.pluginStorage(1),
        language.portableBackup.omittedRestoreData.oversizedPluginStorage(1),
    ]
    if (native) {
        expect(f.options?.upstreamImportWarnings).toEqual(warnings)
        expect(f.action).not.toHaveBeenCalled()
    } else {
        expect(f.action).toHaveBeenCalledWith(expect.objectContaining({ description: warnings.join('\n\n') }))
    }
})

it.each([false, true])('names the chats an account backup leaves out, and keeps the library at a damaged character (%s)', async (damaged) => {
    serveBackupBytes(await blockRisuSave(
        [RisuSaveType.BOTPRESET, 'preset', [{ id: 'preset-1', name: 'Preset' }]],
        [RisuSaveType.CHARACTER_WITH_CHAT, 'char-kept', { type: 'character', chaId: 'char-kept', name: 'Kept', chats: [] }],
        [RisuSaveType.CHARACTER_WITH_CHAT, 'group', { type: 'group', chaId: 'group', name: 'Group', chats: [] }],
        [RisuSaveType.CHAT, 'chat-char-gone-chat-1', { v: 1, chaId: 'char-gone', chatId: 'chat-1', chat: { id: 'chat-1', message: [] } }],
        ...(damaged ? [[RisuSaveType.CHARACTER_WITHOUT_CHAT, 'char-gone', '{"chaId":'] as [RisuSaveType, string, unknown]] : []),
    ))

    await loadRisuAccountBackup()

    if (damaged) {
        expect(f.installed).toBeNull()
        expect(f.error).toHaveBeenCalledExactlyOnceWith(language.accountBackupUnavailable)
    } else {
        const { data, excludedCharacters } = language.portableBackup.omittedRestoreData
        expect(f.action).toHaveBeenCalledWith(expect.objectContaining({ description: [data(1), excludedCharacters(1)].join('\n\n') }))
        expect(f.installed?.characters.map(({ chaId }) => chaId)).toEqual(['char-kept'])
    }
})

it('keeps the current library when the plugin storage omission is declined on the web', async () => {
    servePluginBackup()
    f.action.mockResolvedValue(false)

    await loadRisuAccountBackup()

    expect(f.installed).toBeNull()
})

const moved = () => new Response(null, { status: 403, headers: { 'x-risu-status': 'moved' } })

it('asks for the Sionyw login when the account has moved and then lists the backups again', async () => {
    f.characters.mockResolvedValue(false)
    const listed: boolean[] = []
    f.fetch.mockImplementation(async (path: string) => {
        if (path !== '/hub/backup/list') return new Response('stopped by the test', { status: 500 })
        listed.push(f.sionyw.active)
        return f.sionyw.active ? Response.json(['1700000000000']) : moved()
    })

    await loadRisuAccountBackup()

    expect(f.ask).toHaveBeenCalledExactlyOnceWith(language.risuNest.account.sionywMoved)
    expect(listed).toEqual([false, true])
    expect(f.select).toHaveBeenCalled()
})

it.each(['list', 'get'])('ends the backup action with one message when the login for a moved account is declined (%s)', async (step) => {
    f.characters.mockResolvedValue(false)
    f.ask.mockResolvedValue(false)
    f.fetch.mockImplementation(async (path: string) => path === `/hub/backup/${step}` ? moved() : Response.json(['1700000000000']))

    await loadRisuAccountBackup()

    expect(f.ask).toHaveBeenCalledOnce()
    expect(f.login).not.toHaveBeenCalled()
    expect(f.error.mock.calls).toEqual([[language.risuNest.account.sionywRequired]])
    expect(f.installed).toBeNull()
})

it('takes the legacy login the user picks on the Sionyw page and repeats the request with it', async () => {
    f.login.mockResolvedValue('legacy')
    f.legacyLogin.mockResolvedValue(JSON.stringify({ id: 'account', token: 'fresh-legacy-token', data: {} }))
    const tokens: unknown[] = []
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
        const { token } = JSON.parse(init.body as string)
        tokens.push(token)
        return token === 'fresh-legacy-token' ? new Response('removed') : moved()
    })

    expect(await (await removeRealmCard('synthetic-card'))?.text()).toBe('removed')
    expect(tokens).toEqual(['legacy-account-token', 'fresh-legacy-token'])
    expect(f.sionyw.active).toBe(false)
})

it('asks once for a load nobody requested and stays quiet after the user declines', async () => {
    f.ask.mockResolvedValue(false)
    f.fetch.mockImplementation(async () => moved())

    await loadRisuAccountData({ automatic: true })
    await loadRisuAccountData({ automatic: true })

    expect(f.ask).toHaveBeenCalledOnce()
    expect(f.error).not.toHaveBeenCalled()

    await loadRisuAccountData()
    expect(f.ask).toHaveBeenCalledTimes(2)
    expect(f.error).toHaveBeenCalledExactlyOnceWith(language.risuNest.account.sionywRequired)
})

it('offers the login for an account record that arrived from another device, and keeps the record when declined', async () => {
    const account = { id: 'account', token: '', data: {}, sionyw: true }
    f.database = { account } as Database
    f.ask.mockResolvedValue(false)

    await loadRisuAccountData({ automatic: true })

    expect(f.ask).toHaveBeenCalledExactlyOnceWith(language.risuNest.account.sionywOtherDevice)
    expect(f.fetch).not.toHaveBeenCalled()
    expect(f.database.account).toEqual({ id: 'account', token: '', data: {}, sionyw: true })
})

it('asks for the login when a request is refused for an account record from another device', async () => {
    f.characters.mockResolvedValue(false)
    f.database = { account: { id: 'account', token: '', data: {}, sionyw: true } } as Database
    f.fetch.mockImplementation(async () => new Response(null, { status: 403 }))

    await expect(fetchAccountResource('/hub/synthetic', { method: 'GET' })).resolves.toMatchObject({ status: 403 })

    expect(f.ask).toHaveBeenCalledExactlyOnceWith(language.risuNest.account.sionywOtherDevice)
    expect(f.sionyw.active).toBe(true)
    expect(f.fetch).toHaveBeenCalledTimes(2)
})

it.each([undefined, { id: '', token: '', data: {}, useSync: true }])('fills in a missing account record from the login here (%o)', async (account) => {
    startSionywLogin(f.sionyw)
    f.database = { account } as Database
    f.fetch.mockResolvedValue(Response.json({ id: 'account', vaild: true }))

    await loadRisuAccountData()

    expect(f.database.account).toEqual({ ...account, id: 'account', token: '', sionyw: true, data: { id: 'account', vaild: true } })
})

it('does not put the data of one account into the record of another', async () => {
    startSionywLogin(f.sionyw)
    const imported = { id: 'imported', token: 'legacy-imported-token', data: {}, useSync: true }
    f.fetch.mockImplementation(async () => {
        f.database.account = structuredClone(imported)
        return Response.json({ id: 'account', vaild: true })
    })

    await loadRisuAccountData()

    expect(f.database.account).toEqual(imported)
})

it('does not ask for a login when the account was logged out while the request ran', async () => {
    f.fetch.mockImplementation(async () => {
        f.database.account = undefined
        return moved()
    })

    await expect(fetchAccountResource('/hub/synthetic', { method: 'GET' })).resolves.toBeNull()

    expect(f.ask).not.toHaveBeenCalled()
    expect(f.fetch).toHaveBeenCalledOnce()
})

it('does not repeat a request for an account that is gone once the login is finished', async () => {
    f.login.mockImplementation(async () => {
        f.database.account = { id: 'imported', token: 'legacy-imported-token', data: {} }
        return startSionywLogin(f.sionyw)
    })
    f.fetch.mockImplementation(async () => moved())

    await expect(fetchAccountResource('/hub/synthetic', { method: 'GET' })).resolves.toBeNull()

    expect(f.fetch).toHaveBeenCalledOnce()
})

it('sends a Sionyw login only through the authorized request and never in a request body', async () => {
    startSionywLogin(f.sionyw)
    const unauthorized = vi.fn()
    vi.stubGlobal('fetch', unauthorized)
    f.fetch.mockImplementation(async () => new Response('done'))

    await saveRisuAccountData()
    expect(await (await removeRealmCard('synthetic-card'))?.text()).toBe('done')

    expect(unauthorized).not.toHaveBeenCalled()
    expect(f.fetch.mock.calls.map(([url, init]) => [url, JSON.parse(init.body)])).toEqual([
        ['https://hub.invalid/hub/account/save', { save: {} }],
        ['https://cards.invalid/hub/remove', { id: 'synthetic-card' }],
    ])
})

it('recognizes the own Realm cards of a legacy and of a Sionyw login', () => {
    f.database = { account: { id: 'account', token: 'prefix-creator-rest', data: {} } } as Database
    expect(isOwnRealmCard('creator')).toBe(true)
    expect(isOwnRealmCard('someone')).toBe(false)
    expect(isOwnRealmCard('')).toBe(false)

    f.database = { account: { id: 'account', token: '', data: {}, sionyw: true } } as Database
    expect(isOwnRealmCard('account')).toBe(false)
    startSionywLogin(f.sionyw)
    expect(isOwnRealmCard('account')).toBe(true)
    expect(isOwnRealmCard('someone')).toBe(false)
})
