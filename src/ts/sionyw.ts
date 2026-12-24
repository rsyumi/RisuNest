import { hubURL } from "./characterCards";
import { fetchNative, openExternalURL } from "./globalApi.svelte";
import { DBState } from "./stores.svelte";
import { getDeviceMarkers } from "./storage/deviceMarkers";
import { isSameAccount } from "./storage/accountIdentity";
import type { Database } from "./storage/database.svelte";
import { isTauri } from "src/ts/platform"
import { language } from "src/lang"
import * as client from 'openid-client'
import { alertError, alertWait, alertClear } from "./alert";
import { alertStore } from "./alertQueue";
import { onSionywCallback } from "./sionywCallback";
import { deleteKeypairStore, getKeypairStore, saveKeypairStore } from "./util";

/** The name this app registers with; the login page shows it. */
const SIONYW_CLIENT_NAME = 'RisuNest'
/** Where the login answers: the app's own link on native builds, a message with this address on the web. */
const SIONYW_REDIRECT_URI = 'risunestlocal://sionyw/callback'
const SIONYW_ISSUER = 'https://account.sionyw.com/'
const SIONYW_ORIGIN = 'https://account.sionyw.com'
/** openid + profile: /userinfo answers the username */
const SIONYW_SCOPE = 'openid profile risuai refresh_token'
const SIONYW_USERINFO_URL = SIONYW_ORIGIN + '/account/api/oauth/userinfo'
const OAUTH_DATA_KEY = 'oauthData.json'
/** localStorage key that marks sionyw as the active login on the web. */
const SIONYW_ACTIVE_KEY = 'sionywActive'
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000
const POPUP_POLL_MS = 500
const REFRESH_MARGIN_MS = 60000
const MAX_RESOURCE_RETRIES = 3
const MAX_REFRESH_ATTEMPTS = 2
const REVOKE_TIMEOUT_MS = 4000
const MAX_REASON_LENGTH = 300

type AccountRecord = NonNullable<Database['account']>

interface ClientCredentials {
    refresh_token: string;
    client_id: string;
    client_secret: string;
}

export interface SionywCredentials extends ClientCredentials {
    /** The account the login belongs to; for any other account it counts as no login. */
    account_id: string;
}

/** Where this device keeps its sionyw login. */
export interface SionywLoginStore {
    isActive(): boolean
    read(): Promise<unknown>
    /** Replaces a refresh token the server has rotated. */
    write(credentials: SionywCredentials): Promise<void>
    /** Makes a finished login the current one. When it throws, the previous login is still in place. */
    activate(credentials: SionywCredentials, account: AccountRecord): Promise<void>
    clear(): Promise<void>
    /** Signs in with the answer of the legacy login window, for a store that keeps the account itself. */
    applyLegacyLogin?(loginResult: string): Promise<void>
}

function readWebLogin(): unknown {
    const data = localStorage.getItem(OAUTH_DATA_KEY)
    return data ? JSON.parse(Buffer.from(data, 'base64').toString('utf-8')) : null
}

const webLoginStore: SionywLoginStore = {
    isActive() {
        try {
            // Another tab can have stored the login of another account
            return localStorage.getItem(SIONYW_ACTIVE_KEY) === 'true' && ownCredentials(readWebLogin()) !== null
        } catch (error) {
            return false
        }
    },
    async read() {
        return readWebLogin()
    },
    async write(credentials) {
        localStorage.setItem(OAUTH_DATA_KEY, Buffer.from(JSON.stringify(credentials)).toString('base64'))
    },
    async activate(credentials, account) {
        const previous = localStorage.getItem(OAUTH_DATA_KEY)
        try {
            await webLoginStore.write(credentials)
            localStorage.setItem(SIONYW_ACTIVE_KEY, 'true')
        } catch (error) {
            if(previous === null){
                localStorage.removeItem(OAUTH_DATA_KEY)
            }
            else{
                localStorage.setItem(OAUTH_DATA_KEY, previous)
            }
            throw error
        }
        DBState.db.account = account
    },
    async clear() {
        localStorage.removeItem(SIONYW_ACTIVE_KEY)
        localStorage.removeItem(OAUTH_DATA_KEY)
        const account = DBState.db?.account
        if(account){
            delete account.sionyw
            delete account.name
        }
    },
}

let configuredLoginStore: SionywLoginStore | null = null

/** Native builds keep the login in the OS vault, which is ready only during startup. */
export function configureSionywLoginStore(store: SionywLoginStore | null){
    configuredLoginStore = store
}

function loginStore(): SionywLoginStore | null {
    return configuredLoginStore ?? (isTauri ? null : webLoginStore)
}

export function legacyLoginReceiver(){
    return loginStore()?.applyLegacyLogin
}

let accessToken = ''
let tokenExpiry = 0 // Unix timestamp in milliseconds
let refreshPromise: Promise<RefreshResult> | null = null
/** Counts the logins this device started and ended, so an answer to an older one can be told apart. */
let loginVersion = 0
let logoutsRunning = 0
/** The refresh token the server refused for good; asking again cannot change that. */
let endedRefreshToken = ''
const configCache = new Map<string, Promise<client.Configuration>>()

interface ProtectedResourceArg {
    retries?: number;
    /** access token that was rejected; a refresh is skipped if the token has already changed */
    failedToken?: string;
}

type RefreshResult = { ok: true } | {
    ok: false
    /** the login is over; otherwise a later attempt can succeed */
    ended: boolean
    message: string
}

function getHub(){
    return hubURL
}

/**
 * True when the user logged in with sionyw on this device; sionyw then wins over a legacy token.
 * On the web `db.account.sionyw` travels with the database to browsers that have no sionyw login,
 * so only this device's own login counts.
 */
export function isSionywActive(){
    return loginStore()?.isActive() ?? false
}

/** The database says sionyw, but this device has no sionyw login (e.g. a backup from another device). */
export function needsSionywLoginOnThisDevice(){
    return DBState.db?.account?.sionyw === true && !isSionywActive()
}

export function sionywLoginVersion(){
    return loginVersion
}

/** While a logout runs, no request gets a token and nothing may ask for a new login. */
export function isSionywLoggingOut(){
    return logoutsRunning > 0
}

export async function fetchProtectedResource(url: string, options: RequestInit = {}) {
    //risuAuth is for backward compatibility, which is unsecurely stored in localStorage
    //if risuAuth is empty string, it means we should use the safely stored tokens

    const hub = getHub()
    if(url.startsWith('/')){
        url = hub + url
    }

    if(isSionywActive()){
        return fetchWithAccessToken(url, options)
    }

    let risuAuth = ''

    //this option is for development and debugging purposes only
    //for production, DBState.db.account.token should be removed entirely
    if(getDeviceMarkers().getItem('ignoreRisuAuth') !== 'true'){
        const current = DBState.db?.account
        risuAuth = current?.token
        let fallBackRisuToken = localStorage.getItem("fallbackRisuToken")
        if(!risuAuth && fallBackRisuToken){
            try {
                const tokenObj = JSON.parse(fallBackRisuToken)
                risuAuth = !current?.id || isSameAccount(tokenObj, current.id) ? tokenObj.token || '' : ''
            } catch (error) {
                risuAuth = ''
            }
        }
    }

    if(risuAuth){
        return fetchProtectedResourceRisuAuthVersion(url, options, risuAuth)
    }
    return badLoginResponse(language.risuNest.account.sionywRequired)
}

/** Returns null when the stored value is not a complete login. */
function parseCredentials(value: unknown): SionywCredentials | null {
    const credentials = value as Partial<SionywCredentials> | null | undefined
    if(
        !credentials ||
        typeof credentials.refresh_token !== 'string' || !credentials.refresh_token ||
        typeof credentials.client_id !== 'string' || !credentials.client_id ||
        typeof credentials.client_secret !== 'string' ||
        typeof credentials.account_id !== 'string' || !credentials.account_id
    ){
        return null
    }
    return {
        refresh_token: credentials.refresh_token,
        client_id: credentials.client_id,
        client_secret: credentials.client_secret,
        account_id: credentials.account_id,
    }
}

/** Returns null also for a login of another account than the one on this device. */
function ownCredentials(value: unknown): SionywCredentials | null {
    const credentials = parseCredentials(value)
    const current = DBState.db?.account
    return credentials && (!current?.id || isSameAccount(current, credentials.account_id)) ? credentials : null
}

async function readCredentials(): Promise<SionywCredentials | null> {
    return ownCredentials(await loginStore()?.read())
}

function computeTokenExpiry(expiresIn: number | undefined){
    const seconds = typeof expiresIn === 'number' && Number.isFinite(expiresIn) ? expiresIn : 3600
    return Date.now() + seconds * 1000
}

/** Refresh when less than 60 seconds remain. */
function accessTokenUsable(){
    return !!accessToken && tokenExpiry - Date.now() >= REFRESH_MARGIN_MS
}

function clearInMemoryTokens(){
    accessToken = ''
    tokenExpiry = 0
}

/** Discovery result per client, cached for the session. A failed discovery is not cached. */
function getClientConfig(credentials: ClientCredentials){
    const cacheKey = credentials.client_id
    let config = configCache.get(cacheKey)
    if(!config){
        config = client.discovery(
            new URL(SIONYW_ISSUER),
            credentials.client_id,
            credentials.client_secret
        )
        configCache.set(cacheKey, config)
        config.catch(() => {
            if(configCache.get(cacheKey) === config){
                configCache.delete(cacheKey)
            }
        })
    }
    return config
}

/** The OAuth error code of a refused token request, from its body or its challenge header. */
function oauthErrorCode(error: unknown): string | undefined {
    const e = error as { error?: unknown, cause?: unknown }
    if(typeof e?.error === 'string'){
        return e.error
    }
    const challenges = Array.isArray(e?.cause) ? e.cause as { parameters?: { error?: unknown } }[] : []
    const code = challenges.find((challenge) => typeof challenge?.parameters?.error === 'string')?.parameters?.error
    return code as string | undefined
}

/** The refresh token or its client is gone, or the DPoP key does not match: only a new login helps. */
function endsLogin(error: unknown){
    return ['invalid_grant', 'invalid_client', 'unauthorized_client'].includes(oauthErrorCode(error) ?? '')
}

/** Describes an error without its response body, so no token material ends up in logs. */
function describeError(error: unknown){
    const e = error as { name?: unknown, error?: unknown, status?: unknown, message?: unknown }
    const parts = [e?.name, e?.error, e?.status].filter((v) => typeof v === 'string' || typeof v === 'number')
    if(parts.length === 0 && typeof e?.message === 'string'){
        parts.push(e.message)
    }
    return parts.join(' ') || 'unknown error'
}

/** Text from the server for a dialog: one line, bounded. */
function serverReason(value: unknown): string | undefined {
    if(typeof value !== 'string'){
        return undefined
    }
    return value.replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, MAX_REASON_LENGTH) || undefined
}

/**
 * Single-flight refresh: parallel callers share one promise.
 * When failedToken is given and the access token has already been replaced, no refresh is done.
 */
function refreshAccessToken(failedToken?: string): Promise<RefreshResult> {
    if(refreshPromise){
        return refreshPromise
    }

    if(failedToken !== undefined && failedToken !== accessToken && accessTokenUsable()){
        return Promise.resolve({ ok: true })
    }
    if(isSionywLoggingOut()){
        return Promise.resolve(endedLogin())
    }
    return holdRefresh(doRefreshAccessToken())
}

function holdRefresh(work: Promise<RefreshResult>): Promise<RefreshResult> {
    const promise = work.finally(() => {
        if(refreshPromise === promise){
            refreshPromise = null
        }
    })
    refreshPromise = promise
    return promise
}

function endedLogin(): RefreshResult {
    clearInMemoryTokens()
    return { ok: false, ended: true, message: language.risuNest.account.sionywRequired }
}

/** Stores a rotated refresh token, unless another tab has stored a login of its own meanwhile. */
async function storeRotatedToken(used: SionywCredentials, refreshToken: string){
    const write = (async () => {
        const stored = await readCredentials()
        if(stored?.refresh_token === used.refresh_token){
            await loginStore()?.write({ ...used, refresh_token: refreshToken })
        }
    })()
    storing = write.catch(() => {})
    await write
}

async function doRefreshAccessToken(): Promise<RefreshResult> {
    const version = loginVersion
    let message = language.risuNest.account.sionywUnavailable
    try {
        const credentials = await readCredentials().catch((error) => {
            // A locked vault still holds the login
            message = language.externalStorage.deviceVaultUnavailable
            throw error
        })
        const dPoPKeyPair = credentials ? await getKeypairStore('') : null
        if(!credentials || !dPoPKeyPair || credentials.refresh_token === endedRefreshToken){
            return endedLogin()
        }

        //check dpop keys are extractable
        const extractable = await crypto.subtle.exportKey("jwk", dPoPKeyPair.privateKey).then(() => true).catch(() => false)
        if(extractable){
            return endedLogin()
        }

        for(let attempt = 0; attempt < MAX_REFRESH_ATTEMPTS; attempt++){
            try {
                const config = await getClientConfig(credentials)
                const DPoP = client.getDPoPHandle(config, dPoPKeyPair)
                const refreshedTokens: client.TokenEndpointResponse = await client.refreshTokenGrant(
                    config,
                    credentials.refresh_token,
                    undefined,
                    { DPoP: DPoP }
                )
                if(!refreshedTokens?.access_token){
                    throw new Error("No access token in refresh response")
                }
                // The login ended while the server answered
                if(version !== loginVersion){
                    return endedLogin()
                }

                // The server does not rotate refresh tokens today; store a new one if it ever does
                const newRefresh = refreshedTokens.refresh_token
                if(newRefresh && newRefresh !== credentials.refresh_token){
                    await storeRotatedToken(credentials, newRefresh)
                    if(version !== loginVersion){
                        return endedLogin()
                    }
                }
                accessToken = refreshedTokens.access_token
                tokenExpiry = computeTokenExpiry(refreshedTokens.expires_in)
                return { ok: true }
            } catch (error) {
                console.error("Failed to refresh Sionyw token:", describeError(error))
                if(endsLogin(error)){
                    endedRefreshToken = credentials.refresh_token
                    return endedLogin()
                }
                const reason = serverReason((error as { error_description?: unknown })?.error_description)
                if(reason){
                    message = language.risuNest.account.sionywFailed(reason)
                }
            }
        }
    } catch (error) {
        console.error("Failed to read the Sionyw login:", describeError(error))
    }
    return { ok: false, ended: false, message }
}

/** The access token could not be renewed: the login is over, or the server is out of reach. */
export class SionywAccessError extends Error {
    constructor(message: string, readonly ended: boolean){
        super(message)
        this.name = 'SionywAccessError'
    }
}

/** A current access token for a native transfer; `refusedToken` is one the server has just refused. */
export async function getSionywAccessToken(refusedToken?: string): Promise<string> {
    if(refusedToken !== undefined || !accessTokenUsable()){
        const result = await refreshAccessToken(refusedToken)
        if(result.ok === false){
            throw new SionywAccessError(result.message, result.ended)
        }
    }
    return accessToken
}

async function fetchWithAccessToken(url: string, options: RequestInit = {}, arg:ProtectedResourceArg = {}): Promise<Response> {
    const retries = arg.retries ?? 0

    if(arg.failedToken !== undefined || !accessTokenUsable()){
        const result = await refreshAccessToken(arg.failedToken)
        if(result.ok === false){
            // The login may still be good, so this fails like a request without a network
            if(!result.ended){
                throw new SionywAccessError(result.message, false)
            }
            return badLoginResponse(result.message)
        }
    }

    const usedToken = accessToken
    const headers = new Headers(options.headers)
    headers.set('Authorization', `Bearer ${usedToken}`)

    const res = await fetch(url, {
        ...options,
        headers
    })

    if(res.headers.get('WWW-Authenticate')?.includes('invalid_token')){
        if(retries < MAX_RESOURCE_RETRIES){
            return fetchWithAccessToken(url, options, {
                retries: retries + 1,
                failedToken: usedToken
            })
        }
        else{
            return badLoginResponse(language.risuNest.account.sionywRequired)
        }
    }

    return res
}

function badLoginResponse(message: string){
    return new Response(message, {
        status: 403,
        headers: {
            "Access-Control-Allow-Origin": "*",
            "Content-Type": "text/plain",
            "Cache-Control": "no-store",
            "Pragma": "no-cache",
            'WWW-Authenticate': `Bearer error="invalid_token", error_description="The access token is invalid or has expired"`,
        }
    })
}


async function fetchProtectedResourceRisuAuthVersion(url: string, options: RequestInit = {}, risuAuth: string) {
    const res = await fetch(url, {
        ...options,
        headers: {
            'x-risu-auth': risuAuth,
            ...options.headers
        }
    })
    return res
}

/** The sionyw username (preferred_username from /userinfo), or null when it is not available. */
async function fetchUsername(token: string): Promise<string | null> {
    try {
        const res = await fetch(SIONYW_USERINFO_URL, {
            method: 'GET',
            headers: { 'Authorization': `Bearer ${token}` }
        })
        if(!res.ok){
            return null
        }
        const name = (await res.json())?.preferred_username
        return typeof name === 'string' && name.trim() ? name.trim().slice(0, 100) : null
    } catch (error) {
        console.error("Failed to read the Sionyw username:", describeError(error))
        return null
    }
}

async function revokeRefreshToken(credentials: ClientCredentials){
    let timer: ReturnType<typeof setTimeout> | undefined
    const controller = new AbortController()
    try {
        const timeout = new Promise<null>((resolve) => {
            timer = setTimeout(() => {
                controller.abort()
                resolve(null)
            }, REVOKE_TIMEOUT_MS)
        })
        const config = await Promise.race([getClientConfig(credentials), timeout])
        const endpoint = config?.serverMetadata().revocation_endpoint
        if(typeof endpoint !== 'string' || !endpoint){
            return
        }
        const body = new URLSearchParams({
            token: credentials.refresh_token,
            token_type_hint: 'refresh_token',
            client_id: credentials.client_id,
        })
        if(credentials.client_secret){
            body.set('client_secret', credentials.client_secret)
        }
        await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: body.toString(),
            signal: controller.signal,
        })
    } catch {
        // best-effort revocation; local credentials are still cleared
    } finally {
        clearTimeout(timer)
    }
}

/**
 * Ends the sionyw login on this device: removes the stored login and the DPoP key, then revokes the
 * refresh token best-effort. A legacy token of the same account is left to the caller.
 */
export async function clearSionywCredentials(){
    activeLogin?.cancel()
    logoutsRunning += 1
    // A refresh that is still waiting for its answer ends without a token
    loginVersion += 1
    clearInMemoryTokens()
    try {
        await storing
        // The login of another account ends too: this device keeps none after a logout
        const credentials = parseCredentials(await Promise.resolve(loginStore()?.read()).catch(() => null))
        await loginStore()?.clear()
        try {
            await deleteKeypairStore('')
        } catch (error) {
            console.error("Failed to remove the Sionyw key:", describeError(error))
        }
        if(credentials){
            await revokeRefreshToken(credentials)
        }
        configCache.clear()
    } finally {
        // A login that was being stored has left its token
        loginVersion += 1
        clearInMemoryTokens()
        logoutsRunning -= 1
    }
}

let activeLogin: { cancel: () => void } | null = null
/** Settles once a login or a rotated token that is being stored is in place or taken back. */
let storing: Promise<unknown> = Promise.resolve()

/**
 * true: logged in with sionyw. false: failed or cancelled.
 * 'legacy': the user chose the legacy Risu login on the sionyw page; the caller opens the legacy login.
 */
export type SionywLoginResult = boolean | 'legacy'

/** Starts a sionyw login and resolves when it has finished. A failure is shown before it resolves. */
export function loginToSionyw(): Promise<SionywLoginResult> {
    // A new login cancels the previous one
    activeLogin?.cancel()
    return isTauri ? loginInBrowser() : loginInPopup()
}

/** An error whose message is shown to the user as is. */
class SionywLoginError extends Error {}

function loginErrorMessage(error: unknown){
    if(error instanceof SionywLoginError){
        return error.message
    }
    // the server's own explanation (e.g. "Check that your device clock is set correctly"); never token material
    const reason = serverReason((error as { error_description?: unknown })?.error_description)
    if(!reason && error instanceof TypeError){
        return language.risuNest.account.sionywUnavailable
    }
    return language.risuNest.account.sionywFailed(reason ?? describeError(error))
}

interface PreparedLogin {
    config: client.Configuration
    DPoP: client.DPoPHandle
    dPoPKeyPair: CryptoKeyPair
    clientId: string
    clientSecret: string
    codeVerifier: string
    state: string
    authUrl: URL
}

async function registerClient(endpoint: string): Promise<{ clientId: string, clientSecret: string }> {
    const response = await fetchNative(endpoint, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            client_name: SIONYW_CLIENT_NAME,
            redirect_uris: [SIONYW_REDIRECT_URI],
            grant_types: ['refresh_token', 'authorization_code'],
            response_types: ['code'],
            scope: SIONYW_SCOPE,
        }),
        logFetch: false,
    })
    const answer = await response.json().catch(() => null)
    if(!response.ok){
        const reason = serverReason(answer?.error_description) ?? serverReason(answer?.error) ?? `HTTP ${response.status}`
        throw new SionywLoginError(language.risuNest.account.sionywRefused(reason))
    }
    if(typeof answer?.client_id !== 'string' || !answer.client_id){
        throw new SionywLoginError(language.risuNest.account.sionywFailed('client registration'))
    }
    return { clientId: answer.client_id, clientSecret: typeof answer.client_secret === 'string' ? answer.client_secret : '' }
}

async function createDPoPKeyPair(): Promise<CryptoKeyPair> {
    try {
        return await crypto.subtle.generateKey(
            {
                name: 'Ed25519',
            },
            false,
            ["sign", "verify"],
        ) as CryptoKeyPair
    } catch (error) {
        console.warn("Ed25519 not supported, falling back to P-256 for DPoP keys")
        return await crypto.subtle.generateKey(
            {
                name: "ECDSA",
                namedCurve: "P-256"
            },
            false,
            ["sign", "verify"],
        )
    }
}

/**
 * Discovery, dynamic client registration, DPoP key and PKCE for one login.
 * Returns null if the login was cancelled meanwhile; throws on failure.
 */
async function prepareLogin(responseMode: string | undefined, isCancelled: () => boolean): Promise<PreparedLogin | null> {
    // We should use Oauth2.1 with dynamic client registration
    const discovered = await client.discovery(
        new URL(SIONYW_ISSUER),
        'placeholder_client_id',
        'placeholder_secret'
    )
    if(isCancelled()){
        return null
    }
    const registrationEndpoint = discovered.serverMetadata().registration_endpoint
    if(!registrationEndpoint){
        throw new SionywLoginError(language.risuNest.account.sionywFailed('client registration'))
    }
    const { clientId, clientSecret } = await registerClient(registrationEndpoint)
    if(isCancelled()){
        return null
    }
    const dPoPKeyPair = await createDPoPKeyPair()

    // Build the real client config from the metadata we already have, then the DPoP handle
    const config = new client.Configuration(discovered.serverMetadata(), clientId, clientSecret)
    const DPoP = client.getDPoPHandle(config, dPoPKeyPair)

    const codeVerifier: string = client.randomPKCECodeVerifier()
    const codeChallenge: string = await client.calculatePKCECodeChallenge(codeVerifier)
    const state: string = client.randomState()

    const authUrl = client.buildAuthorizationUrl(config, {
        redirect_uri: SIONYW_REDIRECT_URI,
        scope: SIONYW_SCOPE,
        code_challenge_method: 'S256',
        code_challenge: codeChallenge,
        // lets the sionyw page offer the legacy Risu login; it then answers error=legacy_login
        legacy_login: 'allowed',
        state: state,
        ...(responseMode ? { response_mode: responseMode } : {}),
    })

    return { config, DPoP, dPoPKeyPair, clientId, clientSecret, codeVerifier, state, authUrl }
}

type AuthResponse =
    /** not an answer to this login */
    | { kind: 'ignore' }
    | { kind: 'legacy' }
    | { kind: 'error', message: string }
    | { kind: 'code', code: string, iss?: string }

/** Reads an authorization response (web_message data or callback query) for the login with this state. */
function readAuthResponse(data: Record<string, unknown> | null | undefined, state: string): AuthResponse {
    // Ignore answers that belong to an older attempt
    if(!data || typeof data !== 'object' || data.state !== state){
        return { kind: 'ignore' }
    }
    if(data.error === 'legacy_login'){
        return { kind: 'legacy' }
    }
    if(data.error){
        const reason = serverReason(data.error_description) ?? serverReason(data.error) ?? 'unknown error'
        return { kind: 'error', message: language.risuNest.account.sionywFailed(reason) }
    }
    if(typeof data.code !== 'string' || !data.code){
        return { kind: 'ignore' }
    }
    return { kind: 'code', code: data.code, iss: typeof data.iss === 'string' ? data.iss : undefined }
}

/** The account record the storage server keeps for the login, with the id its data is stored under. */
async function loadAccountRecord(token: string): Promise<{ id: string | null, data: AccountRecord['data'] }> {
    let data: (AccountRecord['data'] & { id?: unknown }) | null = null
    try {
        const res = await fetch(getHub() + '/hub/account/load', {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${token}` }
        })
        if(res.ok){
            data = await res.json()
        }
    } catch (error) {
        console.error("Failed to load the Sionyw account:", describeError(error))
    }
    if(!data || typeof data !== 'object'){
        throw new SionywLoginError(language.risuNest.account.sionywAccountFailed)
    }
    return { id: data.id === undefined || data.id === null ? null : String(data.id), data }
}

/**
 * The record of the account the finished login belongs to. A login never replaces the account that
 * is already on this device; without an id nobody can tell whose login it is.
 */
function accountOfLogin(loaded: { id: string | null, data: AccountRecord['data'] }, name: string | null): AccountRecord {
    const current = DBState.db?.account
    if(!loaded.id){
        throw new SionywLoginError(language.risuNest.account.sionywAccountFailed)
    }
    if(current?.id && !isSameAccount(current, loaded.id)){
        throw new SionywLoginError(language.risuNest.account.sionywOtherAccount)
    }
    // A legacy token of the same account is kept until logout
    const account: AccountRecord = { ...current, id: current?.id || loaded.id, token: current?.token ?? '', data: loaded.data, sionyw: true }
    delete account.name
    if(name){
        account.name = name
    }
    return account
}

/**
 * Exchanges the code and activates the login. Returns false if the login was cancelled meanwhile;
 * throws on failure. Until activation nothing is stored.
 */
async function completeLogin(prepared: PreparedLogin, code: string, iss: string | undefined, isCancelled: () => boolean): Promise<boolean> {
    // The redirect_uri sent to the token endpoint must be exactly the registered one
    const callbackUrl = new URL(SIONYW_REDIRECT_URI)
    callbackUrl.searchParams.set('code', code)
    callbackUrl.searchParams.set('state', prepared.state)
    if(iss){
        callbackUrl.searchParams.set('iss', iss)
    }
    const exchanged: client.TokenEndpointResponse = await client.authorizationCodeGrant(
        prepared.config,
        callbackUrl,
        {
            pkceCodeVerifier: prepared.codeVerifier,
            expectedState: prepared.state,
        },
        undefined,
        {
            DPoP: prepared.DPoP
        }
    )
    if(!exchanged?.access_token || !exchanged?.refresh_token){
        throw new SionywLoginError(language.risuNest.account.sionywFailed('incomplete token response'))
    }
    const credentials: ClientCredentials = {
        refresh_token: exchanged.refresh_token,
        client_id: prepared.clientId,
        client_secret: prepared.clientSecret,
    }
    configCache.set(prepared.clientId, Promise.resolve(prepared.config))

    let activated = false
    try {
        if(isCancelled()){
            return false
        }
        const loaded = await loadAccountRecord(exchanged.access_token)
        const name = await fetchUsername(exchanged.access_token)
        // A refresh of the previous login ends first, so its requests are not told that the login is over
        await refreshPromise
        if(isCancelled()){
            return false
        }
        await activateLogin(credentials, accountOfLogin(loaded, name), prepared.dPoPKeyPair, exchanged)
        activated = true
        return true
    } finally {
        if(!activated){
            void revokeRefreshToken(credentials)
        }
    }
}

/** Requests that need a token wait for the new login, so none refreshes the old one halfway. */
async function activateLogin(credentials: ClientCredentials, account: AccountRecord, dPoPKeyPair: CryptoKeyPair, tokens: client.TokenEndpointResponse){
    const work = (async () => {
        const previousKeyPair = await getKeypairStore('')
        try {
            await saveKeypairStore('', dPoPKeyPair)
            await loginStore()!.activate({ ...credentials, account_id: account.id }, account)
        } catch (error) {
            await (previousKeyPair ? saveKeypairStore('', previousKeyPair) : deleteKeypairStore('')).catch(() => {})
            throw error
        }
        loginVersion += 1
        accessToken = tokens.access_token
        tokenExpiry = computeTokenExpiry(tokens.expires_in)
    })()
    storing = work.catch(() => {})
    void holdRefresh(work.then(
        () => ({ ok: true }),
        () => ({ ok: false, ended: false, message: language.risuNest.account.sionywUnavailable }),
    ))
    try {
        await work
    } catch (error) {
        console.error("Failed to store the Sionyw login:", describeError(error))
        throw new SionywLoginError(language.risuNest.account.sionywNotSaved)
    }
}

interface LoginAttempt {
    finish(result: SionywLoginResult, error?: string): void
    isSettled(): boolean
    onCleanup(fn: () => void): void
    /** Handles one possible answer to `prepared`; `accepted` runs once a code is being exchanged. */
    answer(prepared: PreparedLogin, data: Record<string, unknown> | null | undefined, accepted: () => void): void
}

/**
 * Runs one login attempt: only one at a time (a new one cancels the old one), a 10 minute timeout,
 * and every cleanup runs once when it settles.
 */
function runLoginAttempt(body: (attempt: LoginAttempt) => Promise<void>): Promise<SionywLoginResult> {
    return new Promise<SionywLoginResult>((resolve) => {
        let settled = false
        let exchanging = false
        const cleanups: (() => void)[] = []

        const finish = (result: SionywLoginResult, error?: string) => {
            if(settled){
                return
            }
            settled = true
            clearTimeout(timeoutTimer)
            if(activeLogin === handle){
                activeLogin = null
            }
            for(const fn of cleanups){
                try {
                    fn()
                } catch (error) {}
            }
            if(error){
                alertError(error)
            }
            resolve(result)
        }

        const handle = { cancel: () => finish(false) }
        activeLogin = handle

        const timeoutTimer = setTimeout(() => {
            finish(false, language.risuNest.account.sionywTimedOut)
        }, LOGIN_TIMEOUT_MS)

        body({
            finish,
            isSettled: () => settled,
            onCleanup: (fn) => {
                if(settled){
                    fn()
                    return
                }
                cleanups.push(fn)
            },
            answer: (prepared, data, accepted) => {
                if(settled || exchanging){
                    return
                }
                const response = readAuthResponse(data, prepared.state)
                switch(response.kind){
                    case 'ignore':
                        return
                    case 'legacy':
                        finish('legacy')
                        return
                    case 'error':
                        finish(false, response.message)
                        return
                }
                exchanging = true
                accepted()
                alertWait(language.loading)
                cleanups.push(alertClear)
                completeLogin(prepared, response.code, response.iss, () => settled)
                    .then((ok) => finish(ok), (error) => finish(false, loginErrorMessage(error)))
            },
        }).catch((error) => {
            finish(false, loginErrorMessage(error))
        })
    })
}

function loginInPopup(): Promise<SionywLoginResult> {
    // Open the popup synchronously, while the click's user activation is still valid
    const xWind = window.open('about:blank', '_blank')
    if(!xWind){
        alertError(language.risuNest.account.sionywPopupBlocked)
        return Promise.resolve(false)
    }

    return runLoginAttempt(async ({ finish, isSettled, onCleanup, answer }) => {
        const closePopup = () => {
            try {
                if(!xWind.closed){
                    xWind.close()
                }
            } catch (error) {}
        }
        onCleanup(closePopup)

        const pollTimer = setInterval(() => {
            if(xWind.closed){
                finish(false)
            }
        }, POPUP_POLL_MS)
        onCleanup(() => clearInterval(pollTimer))

        const prepared = await prepareLogin('web_message', isSettled)
        if(!prepared || isSettled()){
            return
        }

        const listener = (event: MessageEvent) => {
            if(event.origin !== SIONYW_ORIGIN || event.source !== xWind){
                return
            }
            answer(prepared, event.data, () => {
                clearInterval(pollTimer)
                closePopup()
            })
        }
        window.addEventListener('message', listener)
        onCleanup(() => window.removeEventListener('message', listener))

        xWind.location.href = prepared.authUrl.href
        xWind.focus?.()
    })
}

/**
 * Tauri: the login runs in the system browser, and sionyw redirects back to the app through its
 * own link scheme. There is no window.opener there.
 */
function loginInBrowser(): Promise<SionywLoginResult> {
    return runLoginAttempt(async ({ finish, isSettled, onCleanup, answer }) => {
        const prepared = await prepareLogin(undefined, isSettled)
        if(!prepared || isSettled()){
            return
        }
        const closeWait = showBrowserWait(() => finish(false))
        onCleanup(closeWait)
        onCleanup(onSionywCallback((response) => {
            answer(prepared, Object.fromEntries(response), closeWait)
        }))
        try {
            await openExternalURL(prepared.authUrl.href)
        } catch (error) {
            finish(false, language.errors.urlOpenFailed)
        }
    })
}

/** Tauri can't see the browser tab, so the login waits until the user closes this dialog, in any way. */
function showBrowserWait(cancel: () => void): () => void {
    const dialog = {
        type: 'select' as const,
        msg: `__DISPLAY__${language.risuNest.account.sionywBrowserWait}||${language.cancel}`,
    }
    let open = true
    void alertStore.open(dialog).then(() => {
        if(open){
            open = false
            cancel()
        }
    })
    return () => {
        if(!open){
            return
        }
        open = false
        // Another dialog may still be in front of it
        const unsubscribe = alertStore.subscribe((value) => {
            if(value === dialog){
                queueMicrotask(() => {
                    unsubscribe()
                    alertStore.set({ type: 'none', msg: '' })
                })
            }
        })
    }
}

export async function testSionywLogin(){
    const s = await fetchProtectedResource('/hub/account/load', {
        method: "POST"
    })

    // status only: the body can hold account data
    console.log('Sionyw test login:', s.status)
}
