import { writable } from "svelte/store"
import { getDatabase } from "./database.svelte"
import localforage from "localforage"
import { alertClear, alertError, alertLogin, alertNormalWait, alertStore } from "../alert"
import { getUncleanablesSync } from "../globalApi.svelte"
import { v4 } from "uuid"
import { language } from "src/lang"
import {
    SionywAccessError,
    clearSionywCredentials,
    fetchProtectedResource,
    getSionywAccessToken,
    isSionywActive,
    sionywLoginVersion,
} from "../sionyw"
import {
    SionywLoginRequiredError,
    abortReason,
    allowSionywRelogin,
    applyWebLegacyLogin,
    discardResponseBody,
    requestSionywRelogin,
    sionywRefusal,
    waitForSignal,
    type SionywReloginReason,
} from "./accountRequest"
import { isSameAccount } from "./accountIdentity"
import { completeAccountUnmigration } from "./databaseRestore"
import { getDeviceMarkers } from "./deviceMarkers"
import {
    materializePersistentDatabaseSnapshotWithRevision,
    replacePersistentDatabase,
} from "./persistentDataRuntime.svelte"
import { isTauri } from "../platform"
import { AccountReadError } from './accountReadError'
import { accountReadDeadline, readAccountBody } from './accountReadBody'
export { AccountReadError } from './accountReadError'

export const AccountWarning = writable('')
let risuSession = ''
let risuSessionLogin = 0

export function resetAccountStorageSession(): void {
    risuSession = ''
}

/** The session number; empty after a login, which needs one of its own. */
function accountSession(): string {
    return risuSessionLogin === sionywLoginVersion() ? risuSession : ''
}

/** `login`: the login version the number was asked for with. A login since then does not take it over. */
function setAccountSession(session: string, login: number): void {
    if (login !== sionywLoginVersion()) return
    risuSession = session
    risuSessionLogin = login
}

let seenWarnings:string[] = []
const accountDatabaseKey = 'database/database.bin'
const maxNativeOfficialWriteAttempts = 3

export type AccountReadResult =
    | { kind: 'value'; bytes: Uint8Array }
    | { kind: 'not-modified'; bytes: Uint8Array }
    | { kind: 'missing' }

export type AccountWriteResult =
    | { kind: 'written'; replacementKey: string }
    | { kind: 'not-modified'; replacementKey: string }
    | { kind: 'auth-warning' }

export interface AccountReadOptions {
    progress?(ratio: number): void
    onBytes?(bytes: number): void
    signal?: AbortSignal
}

export interface AccountWriteOptions {
    signal?: AbortSignal
    /** The account the data belongs to, for a write prepared before this call. */
    accountId?: string
}

export type AccountNativeCredential = { kind: 'risu-auth'; token: string } | { kind: 'bearer'; token: string }

export interface AccountNativeOfficialWriteAttemptContext {
    credential: AccountNativeCredential
    session: string | null
    saveDate: string
    signal?: AbortSignal
    /** Reports that the account took an item, so a later refusal is an expired token and not a repeated one. */
    progressed(): void
}

export type AccountNativeOfficialWriteAttemptResult<T> =
    | {
          kind: 'written' | 'not-modified'
          session: string | null
          replacementKey: string
          warning?: string | null
          reloadSession?: boolean
          receipt: T
      }
    | { kind: 'auth-warning'; session: string | null; warning?: string | null }
    | { kind: 'reauthentication-needed'; session: string | null; warning?: string | null }
    | { kind: 'account-moved'; session: string | null; warning?: string | null }

export type AccountNativeOfficialWriteResult<T> =
    | {
        kind: 'written' | 'not-modified'
        replacementKey: string
        receipt: T
        completeReload(): Promise<void>
    }
    | { kind: 'auth-warning' }

export type AccountNativeOfficialWriteAttempt<T> = (
    context: AccountNativeOfficialWriteAttemptContext,
) => Promise<AccountNativeOfficialWriteAttemptResult<T> | null>

export interface AccountNativeAssetReadContext {
    credential: AccountNativeCredential
    reauthenticated: boolean
    progressed(): void
}

export type AccountNativeAssetReadAttempt = (
    context: AccountNativeAssetReadContext,
) => Promise<'done' | 'reauthentication-needed' | 'account-moved'>

export interface AccountNativeSnapshotRestoreContext {
    credential: AccountNativeCredential
    /** Replaces an access token that expired during the restore, without asking the user. */
    renewCredential?(): Promise<string>
}

export interface AccountRecoveredOfficialWrite {
    session: string | null
    warning?: string | null
    reloadSession?: boolean
}

/** Nothing caches the account database locally. */
const uncachedDatabase: AccountStorageCache = {
    getItem: async () => null,
    setItem: async () => undefined,
}

export interface AccountStorageCache {
    getItem(key: string): Promise<unknown | null>
    setItem(key: string, value: unknown): Promise<unknown>
}

export interface AccountCredentialRouting {
    getAccountId(): string | null | undefined
    getToken(): string | null | undefined
    reauthenticate(loginResult: string): Promise<void>
}

export interface AccountStorageOptions {
    databaseCache?: AccountStorageCache
    assetCache?: AccountStorageCache
    credentialRouting?: AccountCredentialRouting
}

interface ReauthenticationFlight {
    controller: AbortController
    promise: Promise<void>
    waiters: number
}

/** How one account request recovers from refusals: a new Sionyw login is asked for at most once. */
interface ReauthState {
    login: number
    sionywTried: boolean
    /** The account when the operation started; it never goes on for another one. */
    accountId: string | null | undefined
}

interface NativeCredentialState extends ReauthState {
    /** An access token the account refused. */
    refused?: string
    /** Refusals in a row, without an item in between. */
    refusals: number
    legacyRefusals: number
}

const webReauthenticationFlights = new Map<string, ReauthenticationFlight>()
const routedReauthenticationFlights = new WeakMap<AccountCredentialRouting, Map<string, ReauthenticationFlight>>()

/** A 403, and for a Sionyw login also a 401. */
function refusesLogin(response: Response): boolean {
    return response.status === 403 || (response.status === 401 && sionywRefusal(response) !== null)
}

function withSignal(options: RequestInit, signal?: AbortSignal): RequestInit {
    return signal ? { ...options, signal } : options
}

function isJsonResponse(response: Response): boolean {
    return /^\s*application\/json\s*(?:;|$)/i.test(response.headers.get('content-type') ?? '')
}

function waitForever(): Promise<never> {
    return new Promise(() => {})
}

function publishAccountWarning(warning: string | null | undefined): void {
    if (typeof warning !== 'string' || !warning || seenWarnings.includes(warning)) return
    seenWarnings.push(warning)
    AccountWarning.set(warning)
}

async function applyAccountReload(reloadSession: boolean): Promise<void> {
    if (!reloadSession) return
    void alertNormalWait(language.activeTabChange).then(() => {
        location.reload()
    })
    await waitForever()
}

async function cacheDatabaseWrite(
    cache: AccountStorageCache,
    key:string,
    value:Uint8Array,
    saveDate:string,
):Promise<void> {
    if(key !== accountDatabaseKey){
        return
    }
    await cache.setItem(key, value)
    await cache.setItem(key + '__date', saveDate)
}

export class AccountStorage{
    auth:string
    usingSync:boolean
    private readonly databaseCache: AccountStorageCache
    private readonly assetCache: AccountStorageCache
    private readonly credentialRouting?: AccountCredentialRouting

    constructor(options: AccountStorageOptions = {}) {
        this.databaseCache = options.databaseCache ?? uncachedDatabase
        this.assetCache = options.assetCache ?? localforage
        this.credentialRouting = options.credentialRouting
    }

    async setItem(key:string, value:Uint8Array) {
        const result = await this.writeItem(key, value)
        if(result.kind === 'auth-warning'){
            return undefined
        }
        return result.replacementKey
    }

    async writeItem(
        key:string,
        value:Uint8Array,
        options:AccountWriteOptions = {},
    ):Promise<AccountWriteResult> {
        this.checkAuth()
        let expectedToken = this.auth
        const reauth: ReauthState = { login: sionywLoginVersion(), sionywTried: false, accountId: options.accountId ?? this.getAccountId() }
        let da:Response|undefined

        while(!da){

            const saveDate = Date.now().toFixed(0)
            reauth.login = sionywLoginVersion()
            this.assertAccount(reauth)

            let session = accountSession()
            if(session === ''){
                da = await fetchProtectedResource('/api/account/getsessionnumber', withSignal({
                    method: "GET"
                }, options.signal))
                if (refusesLogin(da)) {
                    await discardResponseBody(da)
                    await this.recover(reauth, da, options.signal, expectedToken)
                    expectedToken = this.auth
                    da = undefined
                    continue
                }
                if (!da.ok) throw await da.text()

                const json = await da.json()
                session = `${json.sessionNumber}`
                setAccountSession(session, reauth.login)
                this.assertAccount(reauth)
            }

            da = await fetchProtectedResource('/api/account/write', withSignal({
                method: "POST",
                body: value as any,
                headers: {
                    'content-type': 'application/octet-stream',
                    'x-risu-key': key,
                    'X-Format': 'nocheck',
                    'x-risu-session': session,
                    'x-risu-save-date': saveDate
                }
            }, options.signal))
            let daText:string|undefined = undefined
            const getDaText = async () => {
                if(daText === undefined){
                    daText = await da!.text()
                }
                return daText
            }

            if(da.status === 304){
                await discardResponseBody(da)
                await cacheDatabaseWrite(this.databaseCache, key, value, saveDate)
                return { kind: 'not-modified', replacementKey: key }
            }
            if (refusesLogin(da)) {
                if (isJsonResponse(da)) {
                    // A malformed warning must not change the authentication outcome.
                    const text = await getDaText()
                    try {
                        publishAccountWarning(JSON.parse(text)?.warning)
                    } catch {}
                } else {
                    await discardResponseBody(da)
                }
                if (da.status === 403 && da.headers.get('x-risu-status') === 'warn') {
                    return { kind: 'auth-warning' }
                }
                await this.recover(reauth, da, options.signal, expectedToken)
                expectedToken = this.auth
                da = undefined
                continue
            }
            if(da.status < 200 || da.status >= 300){
                throw await getDaText()
            }

            if(isJsonResponse(da)){
                const json = JSON.parse(await getDaText())
                publishAccountWarning(json?.warning)
                await applyAccountReload(Boolean(json?.reloadSession))
            }

            const responseText = await getDaText()
            const replacementKey = key === 'database/database.bin' && !isJsonResponse(da)
                && responseText.length === 0 ? key : responseText
            if(key.startsWith('assets/')){
                await this.assetCache.setItem(key, new Uint8Array(value).buffer)
            }
            await cacheDatabaseWrite(this.databaseCache, key, value, saveDate)
            return { kind: 'written', replacementKey }
        }

        throw new Error('Account write did not complete')
    }

    async writeOfficialDatabaseFromNative<T>(
        attempt: AccountNativeOfficialWriteAttempt<T>,
        options: AccountWriteOptions = {},
    ): Promise<AccountNativeOfficialWriteResult<T> | null> {
        const state = this.nativeCredentialState()
        while (true) {
            const credential = await this.nativeCredential(state, options.signal)
            if (!credential) return null

            const result = await attempt({
                credential,
                session: accountSession() || null,
                saveDate: Date.now().toFixed(0),
                signal: options.signal,
                progressed: () => { state.refusals = 0 },
            })
            if (result === null) return null
            if (result.session !== null) setAccountSession(result.session, state.login)
            publishAccountWarning(result.warning)
            if (result.kind === 'reauthentication-needed') {
                if (credential.kind === 'risu-auth' && state.legacyRefusals + 1 === maxNativeOfficialWriteAttempts) {
                    throw new Error('Official account reauthentication was rejected too many times')
                }
                await this.nativeRefused(state, credential, options.signal)
                continue
            }
            if (result.kind === 'account-moved') {
                await this.relogin(state, 'moved', options.signal)
                continue
            }
            if (result.kind === 'auth-warning') return { kind: 'auth-warning' }
            return {
                kind: result.kind,
                replacementKey: result.replacementKey,
                receipt: result.receipt,
                completeReload: () => applyAccountReload(result.reloadSession ?? false),
            }
        }
    }

    /** A rejected legacy credential gets one reauthentication and one more attempt. */
    async readAssetsFromNative(
        attempt: AccountNativeAssetReadAttempt,
        options: { signal?: AbortSignal } = {},
    ): Promise<'done' | 'unauthenticated'> {
        const state = this.nativeCredentialState()
        const signedOut = (error: unknown): 'unauthenticated' => {
            // Out of reach is not signed out: the same login can go on later.
            if (options.signal?.aborted || (error instanceof SionywAccessError && !error.ended)) throw error
            return 'unauthenticated'
        }
        while (true) {
            let credential: AccountNativeCredential | null
            try { credential = await this.nativeCredential(state, options.signal) }
            catch (error) { return signedOut(error) }
            if (!credential) return 'unauthenticated'
            const legacyRetry = credential.kind === 'risu-auth' && state.legacyRefusals > 0
            const result = await attempt({
                credential,
                reauthenticated: legacyRetry,
                progressed: () => { state.refusals = 0 },
            })
            if (result === 'done') return 'done'
            if (result === 'reauthentication-needed' && legacyRetry) return 'unauthenticated'
            try {
                if (result === 'account-moved') await this.relogin(state, 'moved', options.signal)
                else await this.nativeRefused(state, credential, options.signal)
            } catch (error) { return signedOut(error) }
        }
    }

    /** Runs a native snapshot restore, again from its start after each new sign-in. */
    async restoreSnapshotFromNative<T>(
        attempt: (context: AccountNativeSnapshotRestoreContext) => Promise<T>,
        options: { signal?: AbortSignal } = {},
    ): Promise<T> {
        const state = this.nativeCredentialState()
        while (true) {
            const credential = await this.nativeCredential(state, options.signal)
            if (!credential) throw new Error('Native official account login is required')
            try {
                return await attempt({
                    credential,
                    ...(credential.kind === 'bearer' ? {
                        renewCredential: async () => {
                            this.assertAccount(state)
                            const token = await getSionywAccessToken(credential.token)
                            this.assertAccount(state)
                            credential.token = token
                            return token
                        },
                    } : {}),
                })
            } catch (error) {
                const code = (error as { code?: unknown } | null)?.code
                if (code === 'account-moved') await this.relogin(state, 'moved', options.signal)
                else if (code !== 'reauthentication-needed'
                    || (credential.kind === 'risu-auth' && state.legacyRefusals + 1 === maxNativeOfficialWriteAttempts)) throw error
                else await this.nativeRefused(state, credential, options.signal)
            }
        }
    }

    private nativeCredentialState(): NativeCredentialState {
        return { login: sionywLoginVersion(), sionywTried: false, accountId: this.getAccountId(), refusals: 0, legacyRefusals: 0 }
    }

    /** The credential for the next attempt of a native transfer; null without a login. */
    private async nativeCredential(state: NativeCredentialState, signal?: AbortSignal): Promise<AccountNativeCredential | null> {
        this.assertAccount(state)
        while (isSionywActive()) {
            state.login = sionywLoginVersion()
            try {
                const token = await waitForSignal(getSionywAccessToken(state.refused), signal)
                this.assertAccount(state)
                return { kind: 'bearer', token }
            } catch (error) {
                if (!(error instanceof SionywAccessError) || !error.ended) throw error
                await this.relogin(state, 'expired', signal)
            }
        }
        this.checkAuth()
        if (getDeviceMarkers().getItem('ignoreRisuAuth') === 'true' || !this.auth) return null
        state.login = sionywLoginVersion()
        return { kind: 'risu-auth', token: this.auth }
    }

    /** An access token is renewed after its first refusal; when a renewed one is refused too, only a new login helps. */
    private async nativeRefused(state: NativeCredentialState, credential: AccountNativeCredential, signal?: AbortSignal): Promise<void> {
        if (credential.kind === 'risu-auth') {
            await this.reauthenticate(signal, state.accountId, credential.token)
            state.legacyRefusals += 1
            return
        }
        state.refusals += 1
        state.refused = credential.token
        if (state.refusals > 1) await this.relogin(state, 'expired', signal)
    }

    private assertAccount(state: ReauthState): void {
        if (state.accountId && this.getAccountId() !== state.accountId) {
            throw new Error('Official account session changed during reauthentication')
        }
    }

    /** Asks for the Sionyw login once per operation, unless one has finished since the refused request started. */
    private async relogin(
        state: ReauthState & Partial<NativeCredentialState>,
        reason: SionywReloginReason,
        signal?: AbortSignal,
        automatic = false,
    ): Promise<void> {
        if (signal?.aborted) throw abortReason(signal)
        this.assertAccount(state)
        if (state.login === sionywLoginVersion()) {
            if (state.sionywTried) throw new SionywLoginRequiredError()
            state.sionywTried = true
            const outcome = await waitForSignal(requestSionywRelogin(reason, { automatic }), signal)
            if (outcome === 'declined') throw new SionywLoginRequiredError()
            this.assertAccount(state)
        }
        state.refused = undefined
        state.refusals = 0
        this.checkAuth()
    }

    /** Answers a refused request with the login the account needs. */
    private async recover(
        state: ReauthState,
        response: Response,
        signal: AbortSignal | undefined,
        expectedToken: string | null | undefined,
    ): Promise<void> {
        const refusal = sionywRefusal(response)
        if (refusal) await this.relogin(state, refusal, signal, true)
        else await this.reauthenticate(signal, state.accountId, expectedToken)
    }

    adoptRecoveredOfficialWrite(result: AccountRecoveredOfficialWrite): {
        completeReload(): Promise<void>
    } {
        if (result.session !== null) setAccountSession(result.session, sionywLoginVersion())
        publishAccountWarning(result.warning)
        return {
            completeReload: () => applyAccountReload(result.reloadSession ?? false),
        }
    }

    async getItem(key:string, callback?:(status:number) => void):Promise<Buffer|null> {
        const result = await this.readItem(key, { progress: callback })
        if(result.kind === 'missing'){
            return null
        }
        return Buffer.from(result.bytes)
    }

    async readItem(
        key:string,
        options:AccountReadOptions = {},
    ):Promise<AccountReadResult> {
        this.checkAuth()
        const expectedAccountId = this.getAccountId()
        let expectedToken = this.auth
        const assetRead = /^assets[/\\]/.test(key)
        const nativeAssetRead = assetRead && !!this.credentialRouting
        const checkReadOwner = () => {
            if (options.signal?.aborted) throw abortReason(options.signal)
            if (nativeAssetRead && this.getAccountId() !== expectedAccountId) throw new AccountReadError('account-changed')
        }
        const cacheOperation = async <T>(pending: Promise<T>): Promise<T> => {
            try { return await pending }
            catch (error) {
                checkReadOwner()
                if (nativeAssetRead) throw new AccountReadError('local')
                throw error
            }
        }
        checkReadOwner()
        if(assetRead){
            const cached = await cacheOperation(this.assetCache.getItem(key))
            if(cached instanceof ArrayBuffer || ArrayBuffer.isView(cached)){
                checkReadOwner()
                return { kind: 'value', bytes: new Uint8Array(
                    cached instanceof ArrayBuffer
                        ? cached
                        : cached.buffer.slice(cached.byteOffset, cached.byteOffset + cached.byteLength),
                ) }
            }
        }
        let da:Response|undefined
        let deadline: ReturnType<typeof accountReadDeadline> | undefined
        let reauthenticated = false
        const reauth: ReauthState = { login: sionywLoginVersion(), sionywTried: false, accountId: expectedAccountId }
        const saveDate = await cacheOperation(this.databaseCache.getItem(key + '__date')) as number|string|undefined
        try {
        while(!da){
            checkReadOwner()
            reauth.login = sionywLoginVersion()
            deadline?.dispose()
            deadline = nativeAssetRead ? accountReadDeadline(options.signal) : undefined
            try {
                da = await waitForSignal(fetchProtectedResource('/api/account/read/' + Buffer.from(key ,'utf-8').toString('hex') +
                (key === accountDatabaseKey ? ('|' + v4()) : ''), withSignal({
                method: "GET",
                headers: {
                    'x-risu-key': key,
                    'x-risu-save-date': (saveDate || 0).toString()
                }
                }, deadline?.signal ?? options.signal)), deadline?.signal ?? options.signal)
            } catch (error) {
                checkReadOwner()
                if (deadline?.signal.aborted) throw deadline.signal.reason
                if (nativeAssetRead) throw new AccountReadError('transport')
                throw error
            }
            try { checkReadOwner() }
            catch (error) { await discardResponseBody(da); throw error }
            if(refusesLogin(da) || (nativeAssetRead && da.status === 401)){
                await discardResponseBody(da)
                deadline?.dispose()
                if (nativeAssetRead && reauthenticated) throw new AccountReadError('http', da.status)
                try { await this.recover(reauth, da, options.signal, expectedToken) }
                catch (error) {
                    checkReadOwner()
                    if (nativeAssetRead) throw new AccountReadError('http', da.status)
                    throw error
                }
                reauthenticated = true
                expectedToken = this.auth
                da = undefined
            }
        }
        if(da.status === 303){
            let data: { match?: unknown }
            try {
                data = deadline ? JSON.parse(new TextDecoder().decode(await readAccountBody(da, deadline.signal, deadline.reset, options.onBytes))) : await da.json()
                if (nativeAssetRead && (!data || typeof data.match !== 'boolean')) throw new Error('Invalid account cache response')
            } catch (error) {
                checkReadOwner()
                if (deadline?.signal.aborted) throw deadline.signal.reason
                if (nativeAssetRead) throw new AccountReadError('malformed', 303)
                throw error
            }
            checkReadOwner()
            if(data.match){
                const cached = await cacheOperation(this.databaseCache.getItem(key)) as ArrayBuffer|Uint8Array|null
                checkReadOwner()
                if(!cached){
                    if (nativeAssetRead) throw new AccountReadError('malformed', 303)
                    throw new Error(`Cached account bytes are missing for ${key}`)
                }
                return { kind: 'not-modified', bytes: new Uint8Array(cached) }
            }
            else{
                return { kind: 'missing' }
            }
        }

        if(da.status < 200 || da.status >= 300){
            if (nativeAssetRead) {
                await discardResponseBody(da)
                throw new AccountReadError('http', da.status, da.headers.get('retry-after') ?? undefined)
            }
            throw await da.text()
        }
        if(da.status === 204){
            return { kind: 'missing' }
        }
        if(assetRead){
            let ab: ArrayBuffer
            try { ab = deadline ? (await readAccountBody(da, deadline.signal, deadline.reset, options.onBytes)).buffer as ArrayBuffer : await da.arrayBuffer() }
            catch (error) {
                checkReadOwner()
                if (deadline?.signal.aborted) throw deadline.signal.reason
                if (error instanceof AccountReadError) throw error
                if (nativeAssetRead) throw new AccountReadError('transport')
                throw error
            }
            checkReadOwner()
            await cacheOperation(this.assetCache.setItem(key, ab))
            checkReadOwner()
            return { kind: 'value', bytes: new Uint8Array(ab) }
        }
        if(!options.progress){
            const ab = await da.arrayBuffer()
            return { kind: 'value', bytes: new Uint8Array(ab) }
        }
        const size = parseInt(da.headers.get('x-body-size'))
        const appendable = new Uint8Array(size)
        const reader = da.body.getReader()

        let i = 0
        while(true){
            const {done, value} = await reader.read()
            if(done){
                break
            }
            appendable.set(value, i)
            i += value.length
            options.progress(i/size)
        }

        return { kind: 'value', bytes: appendable }
        } finally { deadline?.dispose() }
    }
    keys():string[]{
        let db = getDatabase()
        return getUncleanablesSync(db, 'pure')
    }
    removeItem(key:string){
        throw "Error: You cannot remove data in account. report this to dev if you found this."
    }

    private checkAuth(){
        if (this.credentialRouting) {
            this.auth = this.credentialRouting.getToken() ?? ''
            return
        }
        const db = getDatabase()
        this.auth = db?.account?.token
        // An old legacy token never replaces a Sionyw login or another account.
        if(!this.auth && !isSionywActive()){
            try {
                const fallback = JSON.parse(localStorage.getItem("fallbackRisuToken"))
                if(fallback?.token && (!db.account?.id || isSameAccount(fallback, db.account.id))){
                    db.account = { ...fallback, useSync: true }
                    this.auth = fallback.token
                }
            } catch (error) {}
        }
    }

    private getAccountId() {
        return this.credentialRouting ? this.credentialRouting.getAccountId() : getDatabase().account?.id
    }

    private getToken() {
        return this.credentialRouting ? this.credentialRouting.getToken() : getDatabase().account?.token
    }

    private async reauthenticate(
        signal?: AbortSignal,
        expectedAccountId = this.getAccountId(),
        expectedToken = this.getToken(),
    ): Promise<void> {
        if (signal?.aborted) throw abortReason(signal)
        if (this.getAccountId() !== expectedAccountId) {
            throw new Error('Official account session changed during reauthentication')
        }
        const currentToken = this.getToken()
        if (expectedAccountId && currentToken && currentToken !== expectedToken) {
            this.checkAuth()
            return
        }
        let flights = webReauthenticationFlights
        if (this.credentialRouting) {
            flights = routedReauthenticationFlights.get(this.credentialRouting)
            if (!flights) {
                flights = new Map()
                routedReauthenticationFlights.set(this.credentialRouting, flights)
            }
        }
        const key = JSON.stringify([expectedAccountId, expectedToken])
        let flight = flights.get(key)
        if (!flight) {
            const controller = new AbortController()
            flight = {
                controller,
                waiters: 0,
                promise: this.performReauthentication(controller.signal, expectedAccountId, expectedToken)
                    .finally(() => {
                        if (flights.get(key) === flight) flights.delete(key)
                    }),
            }
            flights.set(key, flight)
        }
        flight.waiters += 1
        try {
            await waitForSignal(flight.promise, signal)
            if (expectedAccountId && this.getAccountId() !== expectedAccountId) {
                throw new Error('Official account session changed during reauthentication')
            }
            this.checkAuth()
        } finally {
            flight.waiters -= 1
            if (flight.waiters === 0) {
                if (flights.get(key) === flight) flights.delete(key)
                flight.controller.abort()
            }
        }
    }

    private async performReauthentication(
        signal: AbortSignal,
        expectedAccountId: string | null | undefined,
        expectedToken: string | null | undefined,
    ): Promise<void> {
        const loginResult = await waitForSignal(alertLogin(), signal)
        if (signal?.aborted) throw abortReason(signal)
        if (this.getAccountId() !== expectedAccountId || this.getToken() !== expectedToken) {
            throw new Error('Official account session changed during reauthentication')
        }
        if (this.credentialRouting) {
            await this.credentialRouting.reauthenticate(loginResult)
        } else {
            applyWebLegacyLogin(loginResult)
        }
    }


    listItem = this.keys
}

export const accountUnmigrationBusy = writable(false)
let accountUnmigration: Promise<void> | null = null

export function unMigrationAccount(): Promise<void> {
    if (isTauri) {
        return Promise.reject(new Error('Account unmigration is only available on the web'))
    }
    if (accountUnmigration) return accountUnmigration
    accountUnmigration = Promise.resolve()
        .then(performAccountUnmigration)
        .finally(() => {
            accountUnmigration = null
            accountUnmigrationBusy.set(false)
            alertClear()
        })
    accountUnmigrationBusy.set(true)
    alertStore.set({ type: 'wait', msg: language.accountUnmigration.preparing })
    return accountUnmigration
}

async function performAccountUnmigration(): Promise<void> {
    // The downloads below belong to the user's own action, so they may ask for a login again.
    allowSionywRelogin()
    const snapshot = await materializePersistentDatabaseSnapshotWithRevision(
        'account-unmigration',
        { includePluginStorageValues: true },
    )
    const db = snapshot.database
    const expectedRevision = snapshot.revision
    const expectedMutationGeneration = snapshot.mutationGeneration
    const { materializeAccountUnmigrationResources } = await import("./databaseRestore")
    const { resolveBlobStore } = await import("./platformBlobStore")
    const { selectLegacyBackupAssetKeys } = await import("../drive/backupAssets")
    const { storeActiveAsset } = await import("./accountAssetAccess")
    const {
        getAccountColdStorageItem,
        isColdStorageBackupData,
        listColdDataKeys,
    } = await import("../process/coldstorage.svelte")
    const { coldItemFromMap, expandColdPayloads } = await import("../process/coldPayloadExpansion")
    const blobStore = await resolveBlobStore()
    const accountStorage = new AccountStorage()
    const coldKeys = await listColdDataKeys(db)

    await completeAccountUnmigration(db, {
        onPostCommitError: (error) => {
            console.error('Committed account unmigration follow-up failed', error)
            alertError(language.risuNest.persistentData.followupFailed)
        },
        prepareResources: async (candidate) => {
            const selectedCold = await materializeAccountUnmigrationResources({
                coldKeys,
                onProgress: (stage, completed, total) => {
                    alertStore.set({
                        type: 'wait',
                        msg: `${language.accountUnmigration[stage]} (${completed}/${total})`,
                    })
                },
                collectAssetKeys: (selectedCold) => {
                    const chars = db.characters.map((character) => {
                        if (!character.coldstorage) return character
                        const selected = selectedCold.get(character.coldstorage) as
                            | {
                                  character?: typeof character
                              }
                            | undefined
                        return selected?.character?.chaId === character.chaId
                            ? selected.character
                            : character
                    })
                    return selectLegacyBackupAssetKeys(getUncleanablesSync(db, 'pure', { chars }))
                },
                isValidCold: isColdStorageBackupData,
                readLocalAsset: (key) => blobStore.read(key),
                readRemoteAsset: async (key) => {
                    const result = await accountStorage.readItem(key)
                    return result.kind === 'missing' ? null : result.bytes
                },
                writeLocalAsset: async (key, bytes) => {
                    const name = key.replace(/\\/g, '/').split('/').pop() ?? key
                    await storeActiveAsset(blobStore, key, bytes, {
                        kind: 'asset',
                        mime: '',
                        name,
                        ext: name.split('.').pop() ?? '',
                    })
                },
                readRemoteCold: async (key) => {
                    const item = await getAccountColdStorageItem(key)
                    if (item.kind !== 'present') return null
                    if (!isColdStorageBackupData(item.value)) {
                        throw new Error(`Invalid account cold payload: ${key}`)
                    }
                    return item.value
                },
            })
            await expandColdPayloads(candidate, async (key) => coldItemFromMap(selectedCold, key))
        },
        replaceDatabase: (database, reason, options) => {
            alertStore.set({ type: 'wait', msg: language.accountUnmigration.finishing })
            // Keep the snapshot guards: concurrent edits must survive a failed transition.
            return replacePersistentDatabase(database, reason, {
                ...options,
                authoritative: true,
                expectedRevision,
                expectedMutationGeneration,
                pluginStorageValues: snapshot.pluginStorageValues,
            })
        },
        finalize: async () => {
            alertClear()
            // The downloads above needed the login; it ends only now.
            await clearSionywCredentials().catch((error) => console.error('Sionyw logout failed', error))
            const markers = getDeviceMarkers()
            markers.setItem('dosync', 'avoid')
            markers.removeItem('accountst')
            await markers.flush()
            localStorage.removeItem('fallbackRisuToken')
            location.reload()
        },
    })
}
