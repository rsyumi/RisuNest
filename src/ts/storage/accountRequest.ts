import { alertConfirm, alertLogin, alertRisuServiceTOS } from "../alert"
import { DBState } from "../stores.svelte"
import { language } from "src/lang"
import {
    clearSionywCredentials,
    fetchProtectedResource,
    isSionywActive,
    isSionywLoggingOut,
    legacyLoginReceiver,
    loginToSionyw,
    needsSionywLoginOnThisDevice,
    sionywLoginVersion,
} from "../sionyw"
import { isSameAccount } from "./accountIdentity"

export type SionywReloginOutcome = 'sionyw' | 'legacy' | 'declined'
export type SionywReloginReason = 'moved' | 'expired' | 'other-device'

export class SionywLoginRequiredError extends Error {
    constructor() {
        super(language.risuNest.account.sionywRequired)
        this.name = 'SionywLoginRequiredError'
    }
}

let sionywRelogin: Promise<SionywReloginOutcome> | null = null
/** The user kept the current state, so nothing in the background asks again until an action of theirs does. */
let sionywDeclined = false
/** The question that came up while the app was starting. */
let startupQuestion: { reason?: SionywReloginReason } | null = null

/** Lets the next request ask for the login again, for an action the user has just started. */
export function allowSionywRelogin(): void {
    sionywDeclined = false
}

/** The start must not wait for an answer: until `askHeldSionywRelogin`, requests end as declined and the question is kept. */
export function holdSionywRelogin(): void {
    startupQuestion = {}
}

/** Asks the question that was kept; null when there was none. */
export function askHeldSionywRelogin(): Promise<SionywReloginOutcome> | null {
    const reason = startupQuestion?.reason
    startupQuestion = null
    return reason ? requestSionywRelogin(reason, { automatic: true }) : null
}

/**
 * Asks the user to log in with Sionyw; parallel callers share one prompt. A legacy login the user
 * picks on the Sionyw page runs inside the same attempt and replaces the Sionyw login.
 */
export function requestSionywRelogin(
    reason: SionywReloginReason,
    options: { automatic?: boolean } = {},
): Promise<SionywReloginOutcome> {
    if (sionywRelogin) return sionywRelogin
    if (isSionywLoggingOut() || (options.automatic && sionywDeclined)) return Promise.resolve('declined')
    if (startupQuestion) {
        startupQuestion.reason ??= reason
        return Promise.resolve('declined')
    }
    sionywDeclined = true
    const relogin = performSionywRelogin(reason).then((outcome) => {
        if (outcome === 'declined') return outcome
        sionywDeclined = false
        return outcome
    }).finally(() => {
        if (sionywRelogin === relogin) sionywRelogin = null
    })
    sionywRelogin = relogin
    return relogin
}

async function performSionywRelogin(reason: SionywReloginReason): Promise<SionywReloginOutcome> {
    const texts = language.risuNest.account
    const message = reason === 'other-device' ? texts.sionywOtherDevice
        : reason === 'moved' && !isSionywActive() ? texts.sionywMoved : texts.sionywExpired
    if (!await alertConfirm(message) || !await alertRisuServiceTOS()) return 'declined'
    const result = await loginToSionyw()
    if (result !== 'legacy') return result ? 'sionyw' : 'declined'
    const loginResult = await alertLogin()
    if (!loginResult) return 'declined'
    const receive = legacyLoginReceiver()
    if (receive) await receive(loginResult)
    else applyWebLegacyLogin(loginResult)
    await clearSionywCredentials()
    return 'legacy'
}

/** Signs the web build in with the answer of the legacy login window, for the account it already has. */
export function applyWebLegacyLogin(loginResult: string): void {
    const database = DBState.db
    let parsed: Partial<NonNullable<typeof database.account>> | null
    try {
        parsed = JSON.parse(loginResult)
    } catch {
        throw new Error('Invalid official account credential')
    }
    if (!parsed || typeof parsed.id !== 'string' || !parsed.id
        || typeof parsed.token !== 'string' || !parsed.token) {
        throw new Error('Invalid official account credential')
    }
    const currentId = database.account?.id
    if (currentId && !isSameAccount(parsed, currentId)) {
        throw new Error('Official account changed during reauthentication')
    }
    const { sionyw: _sionyw, name: _name, ...current } = database.account ?? {}
    const credential = {
        ...current,
        id: currentId || parsed.id,
        token: parsed.token,
        data: parsed.data && typeof parsed.data === 'object' ? parsed.data : {},
    }
    localStorage.setItem("fallbackRisuToken", JSON.stringify(credential))
    database.account = credential
}

/** Whether a refused response can only be answered by a Sionyw login. */
export function sionywRefusal(response: Response): SionywReloginReason | null {
    const status = response.headers.get('x-risu-status')
    const refused = response.status === 401 || (response.status === 403 && status !== 'warn')
    if (isSionywActive() || isSionywLoggingOut()) return refused ? 'expired' : null
    if (needsSionywLoginOnThisDevice()) return refused ? 'other-device' : null
    return response.status === 403 && status === 'moved' ? 'moved' : null
}

/**
 * An account request. A refusal that needs the Sionyw login asks for it once and then repeats the
 * request; null when the user declines or the account it was made for is gone.
 */
export async function sendAccountRequest(
    send: () => Promise<Response>,
    options: { automatic?: boolean; signal?: AbortSignal } = {},
): Promise<Response | null> {
    const login = sionywLoginVersion()
    const accountId = DBState.db?.account?.id
    const accountGone = () => !!accountId && DBState.db?.account?.id !== accountId
    const response = await send()
    const refusal = sionywRefusal(response)
    if (!refusal) return response
    await discardResponseBody(response)
    if (accountGone()) return null
    if (login === sionywLoginVersion()
        && await waitForSignal(requestSionywRelogin(refusal, options), options.signal) === 'declined') return null
    return accountGone() ? null : await send()
}

export function fetchAccountResource(
    url: string,
    options: RequestInit = {},
    { automatic }: { automatic?: boolean } = {},
): Promise<Response | null> {
    return sendAccountRequest(() => fetchProtectedResource(url, options), { automatic, signal: options.signal ?? undefined })
}

export function abortReason(signal: AbortSignal): unknown {
    return signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
}

export async function waitForSignal<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return await operation
    if (signal.aborted) throw abortReason(signal)
    return await new Promise<T>((resolve, reject) => {
        const removeAbortListener = () => signal.removeEventListener('abort', onAbort)
        const onAbort = () => {
            removeAbortListener()
            reject(abortReason(signal))
        }
        signal.addEventListener('abort', onAbort, { once: true })
        operation.then(
            (value) => {
                removeAbortListener()
                resolve(value)
            },
            (error) => {
                removeAbortListener()
                reject(error)
            },
        )
    })
}

export async function discardResponseBody(response: Response): Promise<void> {
    try {
        await response.body?.cancel()
    } catch (error) {}
}
