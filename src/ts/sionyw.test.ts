import { webcrypto } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { language } from 'src/lang'
import type { Database } from './storage/database.svelte'
import type { NativeAccountCredentialVault } from './storage/nativeAccountCredential'
import type { NativeOfficialAccountCredential } from './storage/sync/nativeOfficialAccountFlow'

type Sionyw = typeof import('./sionyw')

const f = vi.hoisted(() => ({
    discover: vi.fn(),
    refresh: vi.fn(),
    exchange: vi.fn(),
    register: vi.fn(),
    openURL: vi.fn(),
    alertError: vi.fn(),
    keys: null as CryptoKeyPair | null,
    now: 1_800_000_000_000,
    native: false,
    db: {} as Database,
}))

vi.mock('./characterCards', () => ({ hubURL: 'https://hub.invalid' }) satisfies Partial<typeof import('./characterCards')>)
vi.mock('./globalApi.svelte', () => ({ fetchNative: f.register, openExternalURL: f.openURL }) satisfies Partial<typeof import('./globalApi.svelte')>)
vi.mock('./stores.svelte', () => ({ DBState: { get db() { return f.db } } }) satisfies Partial<typeof import('./stores.svelte')>)
vi.mock('./platform', async () => (await import('./platform.testSupport')).platformModule(() => ({ runtime: f.native ? 'tauri' : 'web', os: 'windows' })))
vi.mock('./util', () => ({
    getKeypairStore: async () => f.keys,
    saveKeypairStore: async (_name, keys) => { f.keys = keys; return true },
    deleteKeypairStore: async () => { f.keys = null; return true },
}) satisfies Partial<typeof import('./util')>)
vi.mock('./alert', () => ({
    alertError: f.alertError, alertWait: vi.fn(), alertClear: vi.fn(),
}) satisfies Partial<typeof import('./alert')>)
vi.mock('openid-client', async (importOriginal) => ({
    ...await importOriginal<typeof import('openid-client')>(),
    discovery: f.discover,
    refreshTokenGrant: f.refresh,
    authorizationCodeGrant: f.exchange,
}) satisfies typeof import('openid-client'))

const texts = () => language.risuNest.account
const origin = 'https://account.sionyw.com'
const revocationUrl = `${origin}/synthetic/revoke`
const userinfoUrl = `${origin}/account/api/oauth/userinfo`
const registrationUrl = `${origin}/synthetic/register`
const stored = { refresh_token: 'refresh-old', client_id: 'client-old', client_secret: 'secret-old', account_id: 'account-a' }

let sionyw: Sionyw
let refreshes = 0
/** Every request that left through `fetch`. */
let requests: { url: string; headers: Headers; body: string }[] = []
let answer: (url: string, headers: Headers) => Response | Promise<Response> = () => new Response('ok')
const resourceRequests = () => requests.filter(({ url }) => url === 'https://hub.invalid/synthetic')
const revoked = () => requests.filter(({ url }) => url === revocationUrl).map(({ body }) => new URLSearchParams(body).get('token'))

function storeWebLogin(credentials = stored) {
    localStorage.setItem('oauthData.json', Buffer.from(JSON.stringify(credentials)).toString('base64'))
    localStorage.setItem('sionywActive', 'true')
}
const webLogin = () => {
    const data = localStorage.getItem('oauthData.json')
    return data ? JSON.parse(Buffer.from(data, 'base64').toString()) : null
}
const makeKeys = async () => await webcrypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'],
) as unknown as CryptoKeyPair
const invalidToken = () => new Response(null, { status: 401, headers: { 'WWW-Authenticate': 'Bearer error="invalid_token"' } })
/** The shape of a refused token request: a generic message with the code beside it. */
const tokenError = (error: string) => Object.assign(new Error('server responded with an error'), { name: 'ResponseBodyError', error, status: 400 })

/** The same device after the app or page was closed: storage stays, memory does not. */
async function restart() {
    vi.resetModules()
    sionyw = await import('./sionyw')
}

beforeEach(async () => {
    f.now = 1_800_000_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => f.now)
    vi.stubGlobal('crypto', webcrypto)
    f.native = false
    f.db = {} as Database
    f.keys = await makeKeys()
    f.alertError.mockReset()
    f.openURL.mockReset().mockResolvedValue(undefined)
    refreshes = 0
    f.refresh.mockReset().mockImplementation(async () => ({ access_token: `access-${++refreshes}`, expires_in: 3600, token_type: 'bearer' }))
    f.exchange.mockReset().mockResolvedValue({ access_token: 'access-login', refresh_token: 'refresh-login', expires_in: 3600, token_type: 'bearer' })
    f.register.mockReset().mockImplementation(async () => Response.json({ client_id: 'client-new', client_secret: 'secret-new' }, { status: 201 }))
    const { Configuration } = await vi.importActual<typeof import('openid-client')>('openid-client')
    f.discover.mockReset().mockImplementation(async (_issuer, id, secret) => new Configuration({
        issuer: `${origin}/`, authorization_endpoint: `${origin}/synthetic/authorize`,
        registration_endpoint: registrationUrl, revocation_endpoint: revocationUrl,
    }, id, secret))
    requests = []
    answer = (url) => url.endsWith('/hub/account/load') ? Response.json({ id: 'account-a', vaild: true })
        : url === userinfoUrl ? Response.json({ preferred_username: ' synthetic-name ' }) : new Response('ok')
    vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
        const headers = new Headers(init.headers)
        requests.push({ url: String(url), headers, body: String(init.body ?? '') })
        return await answer(String(url), headers)
    })
    localStorage.clear()
    await restart()
})

afterEach(async () => {
    vi.useRealTimers()
    // ends a login a test left waiting
    await sionyw.clearSionywCredentials()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    localStorage.clear()
})

describe('requests with a Sionyw login', () => {
    it.each([true, false])('uses the persisted refresh token after expiry and after a restart (rotation: %s)', async (rotated) => {
        storeWebLogin()
        const expected = rotated ? 'refresh-rotated' : 'refresh-old'
        f.refresh.mockImplementationOnce(async () => ({
            access_token: 'access-first', expires_in: 3600, token_type: 'bearer', ...(rotated ? { refresh_token: expected } : {}),
        }))
        await sionyw.fetchProtectedResource('/synthetic')
        expect(webLogin()).toEqual({ ...stored, refresh_token: expected })

        f.now += 3_600_000
        await sionyw.fetchProtectedResource('/synthetic')
        await restart()
        await sionyw.fetchProtectedResource('/synthetic')

        expect(f.refresh.mock.calls.map(([, token]) => token)).toEqual(['refresh-old', expected, expected])
        expect(resourceRequests().map(({ headers }) => headers.get('Authorization'))).toEqual(['Bearer access-first', 'Bearer access-1', 'Bearer access-2'])
    })

    it('shares one refresh between parallel requests, also when all of them were refused', async () => {
        storeWebLogin()
        const run = () => Promise.all(Array.from({ length: 8 }, () => sionyw.fetchProtectedResource('/synthetic')))
        expect((await run()).every(({ status }) => status === 200)).toBe(true)
        expect(refreshes).toBe(1)

        answer = (_url, headers) => headers.get('Authorization') === 'Bearer access-1' ? invalidToken() : new Response('ok')
        expect((await run()).every(({ status }) => status === 200)).toBe(true)
        expect(refreshes).toBe(2)
    })

    it('stops retrying when every renewed token is refused', async () => {
        storeWebLogin()
        answer = () => invalidToken()

        expect((await sionyw.fetchProtectedResource('/synthetic')).status).toBe(403)
        expect(resourceRequests()).toHaveLength(4)
    })

    it.each(['invalid_grant', 'invalid_client'])('ends the login on %s without asking the token server again', async (code) => {
        storeWebLogin()
        f.refresh.mockRejectedValue(tokenError(code))
        vi.spyOn(console, 'error').mockImplementation(() => {})

        const response = await sionyw.fetchProtectedResource('/synthetic')
        expect(response.status).toBe(403)
        expect(await response.text()).toBe(texts().sionywRequired)
        expect((await sionyw.fetchProtectedResource('/synthetic')).status).toBe(403)
        await expect(sionyw.getSionywAccessToken()).rejects.toMatchObject({ ended: true })

        expect(f.refresh).toHaveBeenCalledOnce()
        expect(resourceRequests()).toHaveLength(0)
        expect(sionyw.isSionywActive()).toBe(true)

        // Another tab has logged in since.
        storeWebLogin({ ...stored, refresh_token: 'refresh-other-tab' })
        f.refresh.mockResolvedValue({ access_token: 'access-other', expires_in: 3600 })
        expect((await sionyw.fetchProtectedResource('/synthetic')).status).toBe(200)
    })

    it('keeps the login another tab stored while this one was renewing its own', async () => {
        storeWebLogin()
        f.refresh.mockImplementationOnce(async () => {
            storeWebLogin({ ...stored, refresh_token: 'refresh-other-tab' })
            return { access_token: 'access-first', refresh_token: 'refresh-rotated', expires_in: 3600, token_type: 'bearer' }
        })

        expect((await sionyw.fetchProtectedResource('/synthetic')).status).toBe(200)
        expect(webLogin().refresh_token).toBe('refresh-other-tab')
    })

    it.each([
        ['a login of another account', { ...stored, refresh_token: 'refresh-b', account_id: 'account-b' }],
        ['a login that names no account', { ...stored, refresh_token: 'refresh-b', account_id: undefined }],
    ])('does not use %s, also not with the token in memory', async (_name, other) => {
        f.db = { account: { id: 'account-a', token: '', data: {}, sionyw: true } } as Database
        storeWebLogin()
        await sionyw.fetchProtectedResource('/synthetic')
        requests = []

        // What a second tab leaves behind.
        storeWebLogin(other as typeof stored)

        expect(sionyw.isSionywActive()).toBe(false)
        expect(sionyw.needsSionywLoginOnThisDevice()).toBe(true)
        expect((await sionyw.fetchProtectedResource('/synthetic')).status).toBe(403)
        await expect(sionyw.getSionywAccessToken('access-1')).rejects.toMatchObject({ ended: true })
        expect(requests).toEqual([])
        expect(refreshes).toBe(1)
    })

    it('does not send the fallback token of another account', async () => {
        f.db = { account: { id: 'account-a', token: '', data: {}, sionyw: true } } as Database
        localStorage.setItem('fallbackRisuToken', JSON.stringify({ id: 'account-b', token: 'legacy-b' }))
        expect((await sionyw.fetchProtectedResource('/synthetic')).status).toBe(403)
        expect(requests).toEqual([])

        localStorage.setItem('fallbackRisuToken', JSON.stringify({ id: 'account-a', token: 'legacy-a' }))
        await sionyw.fetchProtectedResource('/synthetic')
        expect(resourceRequests().map(({ headers }) => headers.get('x-risu-auth'))).toEqual(['legacy-a'])
    })

    it('ends a login whose key could leave the browser', async () => {
        storeWebLogin()
        f.keys = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as unknown as CryptoKeyPair

        expect((await sionyw.fetchProtectedResource('/synthetic')).status).toBe(403)
        expect(f.refresh).not.toHaveBeenCalled()
    })

    it('keeps the login while the token server is out of reach and logs no secret', async () => {
        storeWebLogin()
        const log = vi.spyOn(console, 'error').mockImplementation(() => {})
        f.refresh.mockRejectedValue(Object.assign(new Error('failed for refresh-old'), { name: 'OperationProcessingError' }))

        // Like a request without a network, and not like an answer
        await expect(sionyw.fetchProtectedResource('/synthetic')).rejects.toMatchObject({ ended: false, message: texts().sionywUnavailable })
        await expect(sionyw.getSionywAccessToken()).rejects.toMatchObject({ ended: false })
        expect(resourceRequests()).toHaveLength(0)
        expect(JSON.stringify(log.mock.calls)).not.toMatch(/refresh-old|secret-old/)

        f.refresh.mockResolvedValue({ access_token: 'access-later', expires_in: 3600 })
        expect((await sionyw.fetchProtectedResource('/synthetic')).status).toBe(200)
    })

    it('gives native transfers the current token and a new one only for the token that was refused', async () => {
        storeWebLogin()
        expect(await sionyw.getSionywAccessToken()).toBe('access-1')
        expect(await sionyw.getSionywAccessToken()).toBe('access-1')
        expect(await Promise.all([sionyw.getSionywAccessToken('access-1'), sionyw.getSionywAccessToken('access-1')])).toEqual(['access-2', 'access-2'])
        expect(await sionyw.getSionywAccessToken('access-1')).toBe('access-2')
    })

    it('uses the legacy token without a Sionyw login and never beside one', async () => {
        f.db = { account: { id: 'account-a', token: 'legacy-token', data: {} } } as Database
        localStorage.setItem('fallbackRisuToken', JSON.stringify({ token: 'legacy-token' }))
        await sionyw.fetchProtectedResource('/synthetic', { headers: { 'x-risu-key': 'key' } })
        storeWebLogin()
        await sionyw.fetchProtectedResource('/synthetic', { headers: { 'x-risu-key': 'key' } })

        expect(resourceRequests().map(({ headers }) => ['x-risu-key', 'x-risu-auth', 'Authorization'].map((name) => headers.get(name)))).toEqual([
            ['key', 'legacy-token', null], ['key', null, 'Bearer access-1'],
        ])
    })

    it('does not take the account record of another device for a login of this one', async () => {
        f.db = { account: { id: 'account-a', token: '', data: {}, sionyw: true } } as Database

        expect(sionyw.isSionywActive()).toBe(false)
        expect(sionyw.needsSionywLoginOnThisDevice()).toBe(true)
        expect((await sionyw.fetchProtectedResource('/synthetic')).status).toBe(403)
        expect(requests).toEqual([])

        storeWebLogin()
        expect(sionyw.needsSionywLoginOnThisDevice()).toBe(false)
    })
})

describe('a login in the popup of the web build', () => {
    interface Popup { closed: boolean; close(): void; focus(): void; location: { href: string } }
    let popups: Popup[]

    beforeEach(() => {
        popups = []
        vi.spyOn(window, 'open').mockImplementation(() => {
            const popup: Popup = { closed: false, close() { popup.closed = true }, focus() {}, location: { href: 'about:blank' } }
            popups.push(popup)
            return popup as unknown as Window
        })
    })

    /** Starts a login and waits until its page is open. */
    async function open() {
        const result = sionyw.loginToSionyw()
        const popup = popups.at(-1)!
        await vi.waitFor(() => expect(popup.location.href).not.toBe('about:blank'))
        const url = new URL(popup.location.href)
        const send = (data: Record<string, unknown>, from: { origin?: string; source?: unknown } = {}) => {
            const event = new MessageEvent('message', { data: { state: url.searchParams.get('state'), ...data }, origin: from.origin ?? origin })
            Object.defineProperty(event, 'source', { value: from.source ?? popup })
            window.dispatchEvent(event)
        }
        return { result, popup, url, send }
    }

    it('registers, logs in with PKCE and keeps the secrets out of the database', async () => {
        f.db = { account: { id: 'account-a', token: 'legacy-token', data: {}, useSync: true } } as Database
        f.keys = null
        const { result, popup, url, send } = await open()

        expect(f.register).toHaveBeenCalledOnce()
        const [endpoint, registration] = f.register.mock.calls[0]
        expect(endpoint).toBe(registrationUrl)
        expect(registration.logFetch).toBe(false)
        expect(JSON.parse(registration.body)).toMatchObject({ client_name: 'RisuNest', redirect_uris: ['risunestlocal://sionyw/callback'] })
        expect(Object.fromEntries(url.searchParams)).toMatchObject({
            client_id: 'client-new', redirect_uri: 'risunestlocal://sionyw/callback', code_challenge_method: 'S256',
            code_challenge: expect.any(String), response_mode: 'web_message', legacy_login: 'allowed',
        })

        send({ code: 'synthetic-code' })
        await expect(result).resolves.toBe(true)

        expect(popup.closed).toBe(true)
        expect(webLogin()).toEqual({ refresh_token: 'refresh-login', client_id: 'client-new', client_secret: 'secret-new', account_id: 'account-a' })
        expect(f.keys!.privateKey.extractable).toBe(false)
        expect(f.db.account).toEqual({
            id: 'account-a', token: 'legacy-token', data: { id: 'account-a', vaild: true }, useSync: true, sionyw: true, name: 'synthetic-name',
        })
        expect(JSON.stringify(f.db)).not.toMatch(/refresh-login|secret-new|access-login/)
        await sionyw.fetchProtectedResource('/synthetic')
        expect(resourceRequests()[0].headers.get('Authorization')).toBe('Bearer access-login')
        expect(f.refresh).not.toHaveBeenCalled()
    })

    it('ignores answers from elsewhere and answers to another login', async () => {
        const { result, send } = await open()
        send({ code: 'foreign' }, { origin: 'https://other.invalid' })
        send({ code: 'foreign' }, { source: window })
        send({ code: 'foreign', state: 'stale-state' })
        send({ error: 'legacy_login', state: 'stale-state' })

        send({ code: 'synthetic-code' })
        await expect(result).resolves.toBe(true)
        expect(f.exchange.mock.calls.map(([, url]) => url.searchParams.get('code'))).toEqual(['synthetic-code'])
    })

    it('reports the legacy choice, a refusal and a closed page without changing the login', async () => {
        const account = { id: 'account-a', token: 'legacy-token', data: {} }
        f.db = { account } as Database
        const legacy = await open()
        legacy.send({ error: 'legacy_login' })
        await expect(legacy.result).resolves.toBe('legacy')
        expect(f.alertError).not.toHaveBeenCalled()

        const denied = await open()
        denied.send({ error: 'access_denied', error_description: 'Synthetic\n refusal' })
        await expect(denied.result).resolves.toBe(false)
        expect(f.alertError).toHaveBeenCalledExactlyOnceWith(texts().sionywFailed('Synthetic refusal'))

        const closed = await open()
        closed.popup.closed = true
        await expect(closed.result).resolves.toBe(false)
        expect(f.alertError).toHaveBeenCalledOnce()
        expect(f.db.account).toBe(account)
        expect(webLogin()).toBeNull()
        expect(sionyw.isSionywActive()).toBe(false)
    })

    it('ends with a message after ten minutes and closes the page', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
        const { result, popup } = await open()
        await vi.advanceTimersByTimeAsync(9 * 60_000)
        expect(popup.closed).toBe(false)
        await vi.advanceTimersByTimeAsync(60_000)

        await expect(result).resolves.toBe(false)
        expect(popup.closed).toBe(true)
        expect(f.alertError).toHaveBeenCalledExactlyOnceWith(texts().sionywTimedOut)
    })

    it('says that the popup was blocked', async () => {
        vi.spyOn(window, 'open').mockReturnValue(null)

        await expect(sionyw.loginToSionyw()).resolves.toBe(false)
        expect(f.alertError).toHaveBeenCalledExactlyOnceWith(texts().sionywPopupBlocked)
        expect(f.discover).not.toHaveBeenCalled()
    })

    it('shows why the server refused the registration, once, and leaves the current login alone', async () => {
        const account = { id: 'account-a', token: 'legacy-token', data: {}, sionyw: true }
        f.db = { account } as Database
        storeWebLogin()
        const keys = f.keys
        f.register.mockImplementation(async () => Response.json({
            error: 'invalid_client_metadata', error_description: `client_name is reserved ${'x'.repeat(5000)}`,
        }, { status: 400 }))

        await expect(sionyw.loginToSionyw()).resolves.toBe(false)

        expect(f.register).toHaveBeenCalledOnce()
        expect(f.alertError).toHaveBeenCalledOnce()
        const message: string = f.alertError.mock.calls[0][0]
        expect(message).toContain('client_name is reserved')
        expect(message.length).toBeLessThan(600)
        expect(popups[0].closed).toBe(true)
        expect([f.db.account, webLogin()]).toEqual([account, stored])
        expect(f.keys).toBe(keys)
        expect((await sionyw.fetchProtectedResource('/synthetic')).status).toBe(200)
    })

    it.each([
        ['of another account', { id: 'account-b' }, 'sionywOtherAccount'],
        ['whose account has no id', { vaild: true }, 'sionywAccountFailed'],
    ] as const)('refuses a login %s and leaves the device as it was', async (_name, loaded, message) => {
        const account = { id: 'account-a', token: 'legacy-token', data: {}, useSync: true, sionyw: true }
        f.db = { account } as Database
        storeWebLogin()
        localStorage.setItem('accountst', 'able')
        localStorage.setItem('dosync', 'sync')
        localStorage.setItem('fallbackRisuToken', JSON.stringify(account))
        const before = { storage: { ...localStorage }, account: structuredClone(account), keys: f.keys }
        await sionyw.fetchProtectedResource('/synthetic')
        answer = (url) => url.endsWith('/hub/account/load') ? Response.json(loaded) : new Response('ok')

        const { result, send } = await open()
        send({ code: 'synthetic-code' })

        await expect(result).resolves.toBe(false)
        expect(f.alertError).toHaveBeenCalledExactlyOnceWith(texts()[message])
        expect({ storage: { ...localStorage }, account: f.db.account, keys: f.keys }).toEqual(before)
        expect(f.db.account).toBe(account)
        await vi.waitFor(() => expect(revoked()).toEqual(['refresh-login']))
        await sionyw.fetchProtectedResource('/synthetic')
        expect(resourceRequests().map(({ headers }) => headers.get('Authorization'))).toEqual(['Bearer access-1', 'Bearer access-1'])
    })

    it.each([undefined, { id: '', token: '', data: {}, useSync: true }])('takes any login while the device has no account id', async (account) => {
        f.db = { account } as Database
        answer = (url) => url.endsWith('/hub/account/load') ? Response.json({ id: 'account-b' }) : new Response('ok')
        const { result, send } = await open()
        send({ code: 'synthetic-code' })

        await expect(result).resolves.toBe(true)
        expect(f.db.account).toEqual({ ...account, id: 'account-b', token: '', data: { id: 'account-b' }, sionyw: true })
        expect(sionyw.isSionywActive()).toBe(true)
    })

    it('refuses a login of another account also when the device got its account while the login ran', async () => {
        const { result, send } = await open()
        const account = { id: 'account-b', token: 'legacy-token', data: {} }
        answer = (url) => {
            if (url === userinfoUrl) f.db = { account } as Database
            return url.endsWith('/hub/account/load') ? Response.json({ id: 'account-a' }) : new Response('ok')
        }
        send({ code: 'synthetic-code' })

        await expect(result).resolves.toBe(false)
        expect(f.db.account).toBe(account)
        expect(webLogin()).toBeNull()
    })

    it('fails the login when the account cannot be loaded, and takes the new token back', async () => {
        answer = (url) => url.endsWith('/hub/account/load') ? new Response(null, { status: 500 }) : new Response('ok')
        const { result, send } = await open()
        send({ code: 'synthetic-code' })

        await expect(result).resolves.toBe(false)
        expect(f.alertError).toHaveBeenCalledExactlyOnceWith(texts().sionywAccountFailed)
        expect(sionyw.isSionywActive()).toBe(false)
        await vi.waitFor(() => expect(revoked()).toEqual(['refresh-login']))
    })

    it('keeps the previous login when the new one cannot be stored', async () => {
        const account = { id: 'account-a', token: '', data: {}, sionyw: true }
        f.db = { account } as Database
        storeWebLogin()
        const keys = f.keys
        const { result, send } = await open()
        const storage = localStorage
        vi.stubGlobal('localStorage', {
            getItem: (key: string) => storage.getItem(key),
            removeItem: (key: string) => storage.removeItem(key),
            setItem(key: string, value: string) {
                if (key === 'sionywActive') throw new DOMException('full', 'QuotaExceededError')
                storage.setItem(key, value)
            },
        })
        vi.spyOn(console, 'error').mockImplementation(() => {})
        send({ code: 'synthetic-code' })

        await expect(result).resolves.toBe(false)
        expect(f.alertError).toHaveBeenCalledExactlyOnceWith(texts().sionywNotSaved)
        expect([f.db.account, webLogin()]).toEqual([account, stored])
        expect(f.keys).toBe(keys)
        expect(await sionyw.getSionywAccessToken()).toBe('access-1')
    })

    it('ends an unfinished login when another one starts', async () => {
        const first = await open()
        const second = await open()
        await expect(first.result).resolves.toBe(false)
        expect(first.popup.closed).toBe(true)
        first.send({ code: 'late-code' })
        second.send({ code: 'synthetic-code' })

        await expect(second.result).resolves.toBe(true)
        expect(f.exchange).toHaveBeenCalledOnce()
        expect(f.alertError).not.toHaveBeenCalled()
    })
})

describe('logout', () => {
    it('revokes the refresh token and removes the login of this device', async () => {
        storeWebLogin()
        f.db = { account: { id: 'account-a', token: 'legacy-token', data: {}, sionyw: true, name: 'synthetic-name' } } as Database
        await sionyw.fetchProtectedResource('/synthetic')

        await sionyw.clearSionywCredentials()

        const revocation = requests.find(({ url }) => url === revocationUrl)!
        expect(Object.fromEntries(new URLSearchParams(revocation.body))).toEqual({
            token: 'refresh-old', token_type_hint: 'refresh_token', client_id: 'client-old', client_secret: 'secret-old',
        })
        expect([webLogin(), localStorage.getItem('sionywActive'), f.keys]).toEqual([null, null, null])
        expect(f.db.account).toEqual({ id: 'account-a', token: 'legacy-token', data: {} })
        await sionyw.fetchProtectedResource('/synthetic')
        expect(resourceRequests().at(-1)!.headers.get('Authorization')).toBeNull()
    })

    it.each(['refused', 'unanswered'])('removes the login also when the revocation is %s', async (failure) => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        storeWebLogin()
        answer = () => failure === 'refused' ? Promise.reject(new TypeError('Failed to fetch')) : new Promise(() => {})
        const fetchStub = globalThis.fetch
        vi.stubGlobal('fetch', (url: string, init: RequestInit) => Promise.race([
            fetchStub(url, init),
            new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal!.reason))),
        ]))

        const logout = sionyw.clearSionywCredentials()
        await vi.advanceTimersByTimeAsync(5_000)
        await logout

        expect(webLogin()).toBeNull()
        expect(sionyw.isSionywActive()).toBe(false)
    })

    it('does not bring the login back when a refresh answers after the logout', async () => {
        storeWebLogin()
        let finish!: (value: unknown) => void
        f.refresh.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
        const pending = sionyw.fetchProtectedResource('/synthetic')
        await vi.waitFor(() => expect(f.refresh).toHaveBeenCalled())
        await sionyw.clearSionywCredentials()
        finish({ access_token: 'access-late', refresh_token: 'refresh-late', expires_in: 3600 })

        expect((await pending).status).toBe(403)
        expect(webLogin()).toBeNull()
        expect(resourceRequests()).toHaveLength(0)
    })

    it('removes the login before the server has answered the revocation', async () => {
        storeWebLogin()
        let finish!: (value: Response) => void
        answer = (url) => url === revocationUrl ? new Promise((resolve) => { finish = resolve }) : new Response('ok')
        const logout = sionyw.clearSionywCredentials()
        await vi.waitFor(() => expect(revoked()).toEqual(['refresh-old']))

        expect([webLogin(), sionyw.isSionywActive(), sionyw.isSionywLoggingOut()]).toEqual([null, false, true])
        expect((await sionyw.fetchProtectedResource('/synthetic')).status).toBe(403)
        finish(new Response('ok'))
        await logout
        expect(sionyw.isSionywLoggingOut()).toBe(false)
    })

    it('ends the login of another account that is stored on this device', async () => {
        f.db = { account: { id: 'account-a', token: '', data: {}, sionyw: true } } as Database
        storeWebLogin({ ...stored, refresh_token: 'refresh-b', account_id: 'account-b' })

        await sionyw.clearSionywCredentials()

        f.db = {} as Database
        expect(sionyw.isSionywActive()).toBe(false)
        expect(revoked()).toEqual(['refresh-b'])
    })
})

describe('a login in the system browser on native builds', () => {
    const memoryVault = () => {
        const vault: NativeAccountCredentialVault & { value: unknown } = {
            value: null,
            read: async () => vault.value,
            write: async (credential) => { vault.value = structuredClone(credential) },
            clear: async () => { vault.value = null },
        }
        return vault
    }
    let accountVault: ReturnType<typeof memoryVault>
    let sionywVault: ReturnType<typeof memoryVault>

    /** Starts the app over what the vault holds. */
    async function startApp() {
        await restart()
        const { createNativeOfficialAccountFlowService } = await import('./storage/sync/nativeOfficialAccountFlow')
        const initialCredential = accountVault.value as NativeOfficialAccountCredential | null
        f.db = { account: initialCredential ?? undefined } as Database
        const service = createNativeOfficialAccountFlowService({
            credentialVault: accountVault, sionywVault, endSionywLogin: () => sionyw.clearSionywCredentials(),
            adapter: { pull: vi.fn(), pin: vi.fn(), resetAccountAssociation: vi.fn() }, initialCredential,
            flushPendingData: async () => {}, getRevision: () => 1, restart: async () => {},
            setRouting: (credential) => { f.db.account = credential ?? undefined },
            clearLegacyFallback() {}, flushMetadata: async () => {}, clearMetadata: async () => {}, resetAccountSession() {},
        })
        sionyw.configureSionywLoginStore(service.sionywLogin)
        return service.flow
    }

    /** Starts a login; the returned function plays the link the browser opens. */
    async function open() {
        const { receiveSionywCallback } = await import('./sionywCallback')
        const result = sionyw.loginToSionyw()
        await vi.waitFor(() => expect(f.openURL).toHaveBeenCalled())
        const url = new URL(f.openURL.mock.lastCall![0])
        f.openURL.mockClear()
        const send = (query: Record<string, string>) => receiveSionywCallback(new URLSearchParams({ state: url.searchParams.get('state')!, ...query }))
        return { result, url, send }
    }

    beforeEach(async () => {
        f.native = true
        accountVault = memoryVault()
        sionywVault = memoryVault()
        accountVault.value = { id: 'account-a', token: 'legacy-token', data: {} }
        await startApp()
    })

    it('logs in through the link, keeps the secrets in their own vault entry and finds them after a restart', async () => {
        const { alertStore } = await import('./alertQueue')
        const dialogs: string[] = []
        const stop = alertStore.subscribe((dialog) => dialogs.push(dialog.type))
        const { result, url, send } = await open()
        expect(url.searchParams.get('redirect_uri')).toBe('risunestlocal://sionyw/callback')
        expect(url.searchParams.has('response_mode')).toBe(false)
        expect(dialogs.at(-1)).toBe('select')

        send({ code: 'stale-code', state: 'stale-state' })
        send({ code: 'synthetic-code' })
        await expect(result).resolves.toBe(true)

        await vi.waitFor(() => expect(dialogs.at(-1)).toBe('none'))
        stop()
        expect(f.exchange).toHaveBeenCalledOnce()
        expect(sionywVault.value).toEqual({ refresh_token: 'refresh-login', client_id: 'client-new', client_secret: 'secret-new', account_id: 'account-a' })
        expect(JSON.stringify([accountVault.value, f.db, { ...localStorage }])).not.toMatch(/refresh-login|secret-new|access-login/)
        expect(f.db.account).toMatchObject({ id: 'account-a', sionyw: true, name: 'synthetic-name' })

        await startApp()
        expect(sionyw.isSionywActive()).toBe(true)
        expect((await sionyw.fetchProtectedResource('/synthetic')).status).toBe(200)
        expect(f.refresh.mock.calls.map(([, token]) => token)).toEqual(['refresh-login'])
    })

    // Cancel answers with its index, Escape and Back close the dialog without an answer.
    it.each(['0', ''])('ends the wait when the user closes it with "%s", and ignores the link that comes later', async (msg) => {
        const { alertStore } = await import('./alertQueue')
        const { result, send } = await open()
        alertStore.set({ type: 'none', msg })

        await expect(result).resolves.toBe(false)
        send({ code: 'late-code' })
        expect(f.exchange).not.toHaveBeenCalled()
        expect(accountVault.value).toEqual({ id: 'account-a', token: 'legacy-token', data: {} })
    })

    it('ends the login at once when the browser cannot be opened', async () => {
        const { alertStore } = await import('./alertQueue')
        const dialogs: string[] = []
        const stop = alertStore.subscribe((dialog) => dialogs.push(dialog.type))
        f.openURL.mockRejectedValue(new Error('synthetic opener failure'))

        await expect(sionyw.loginToSionyw()).resolves.toBe(false)

        expect(f.alertError).toHaveBeenCalledExactlyOnceWith(language.errors.urlOpenFailed)
        await vi.waitFor(() => expect(dialogs.slice(-2)).toEqual(['select', 'none']))
        stop()
    })

    /** The device with a finished Sionyw login, started again. */
    async function loggedIn() {
        const { result, send } = await open()
        send({ code: 'synthetic-code' })
        await result
        accountVault.value = { ...accountVault.value as object, token: '' }
        return await startApp()
    }

    it('keeps the login while the vault cannot be read', async () => {
        await loggedIn()
        const read = sionywVault.read
        sionywVault.read = async () => { throw 'account credential could not be read: synthetic' }
        vi.spyOn(console, 'error').mockImplementation(() => {})

        await expect(sionyw.fetchProtectedResource('/synthetic')).rejects.toMatchObject({
            ended: false, message: language.externalStorage.deviceVaultUnavailable,
        })
        expect(sionyw.isSionywActive()).toBe(true)

        sionywVault.read = read
        expect((await sionyw.fetchProtectedResource('/synthetic')).status).toBe(200)
    })

    it('does not use a vault entry of another account', async () => {
        await loggedIn()
        sionywVault.value = { ...stored, account_id: 'account-b' }

        await expect(sionyw.getSionywAccessToken()).rejects.toMatchObject({ ended: true })
        expect(f.refresh).not.toHaveBeenCalled()
    })

    it('gives no token to requests that race a logout, and keeps none after it', async () => {
        const flow = await loggedIn()
        const read = sionywVault.read
        let readable!: () => void
        const unlocked = new Promise<void>((resolve) => { readable = resolve })
        let reads = 0
        sionywVault.read = async () => { reads += 1; await unlocked; return await read() }

        const logout = flow.logout()
        await vi.waitFor(() => expect(reads).toBe(1))
        expect(sionyw.isSionywActive()).toBe(true)
        const raced = [sionyw.fetchProtectedResource('/synthetic'), sionyw.getSionywAccessToken().catch((error) => error)] as const
        readable()

        expect((await raced[0]).status).toBe(403)
        expect(await raced[1]).toMatchObject({ ended: true })
        await logout
        await expect(sionyw.getSionywAccessToken()).rejects.toMatchObject({ ended: true })
        expect(f.refresh).not.toHaveBeenCalled()
        expect([accountVault.value, sionywVault.value]).toEqual([null, null])
    })

    it.each(['a rotated token', 'a finished login'])('empties the vault also when a logout starts while %s is being stored', async (stage) => {
        const flow = await loggedIn()
        const write = sionywVault.write
        let store!: () => void
        const free = new Promise<void>((resolve) => { store = resolve })
        let writes = 0
        sionywVault.write = async (credential) => { writes += 1; await free; await write(credential) }
        let pending: Promise<unknown>
        if (stage === 'a finished login') {
            const { result, send } = await open()
            send({ code: 'synthetic-code' })
            pending = result
        } else {
            f.refresh.mockResolvedValue({ access_token: 'access-late', refresh_token: 'refresh-late', expires_in: 3600 })
            pending = sionyw.fetchProtectedResource('/synthetic')
        }
        await vi.waitFor(() => expect(writes).toBe(1))
        const logout = flow.logout()
        await vi.waitFor(() => expect(sionyw.isSionywLoggingOut()).toBe(true))
        await new Promise((resolve) => setTimeout(resolve))
        store()
        await Promise.all([pending, logout])

        expect([accountVault.value, sionywVault.value]).toEqual([null, null])
        await expect(sionyw.getSionywAccessToken()).rejects.toMatchObject({ ended: true })
        expect(resourceRequests()).toHaveLength(0)
    })

    it('signs out before the server has answered, also with a legacy token of the same account', async () => {
        await loggedIn()
        accountVault.value = { ...accountVault.value as object, token: 'legacy-token' }
        const flow = await startApp()
        let finish!: (value: Response) => void
        answer = (url) => url === revocationUrl ? new Promise((resolve) => { finish = resolve }) : new Response('ok')

        const logout = flow.logout()
        await vi.waitFor(() => expect(revoked()).toEqual(['refresh-login']))

        expect([accountVault.value, sionywVault.value, f.db.account]).toEqual([null, null, undefined])
        finish(new Response('ok'))
        await logout
        expect(accountVault.value).toBeNull()
    })

    it('revokes the login and empties both vault entries on logout', async () => {
        const flow = await loggedIn()

        await flow.logout()

        expect(revoked()).toEqual(['refresh-login'])
        expect([accountVault.value, sionywVault.value, f.keys]).toEqual([null, null, null])
        expect(sionyw.isSionywActive()).toBe(false)
    })

    it('has no login before the vault is connected', async () => {
        storeWebLogin()
        sionyw.configureSionywLoginStore(null)
        expect(sionyw.isSionywActive()).toBe(false)
    })
})
