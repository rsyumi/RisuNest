import { vi } from 'vitest'

type Sionyw = typeof import('./sionyw')

/** A login on this device that a test switches on and off; create one in `vi.hoisted`. */
export interface SionywTestState {
    active: boolean
    /** Counts logins and logouts, as the module does. */
    version: number
    loggingOut?: boolean
}

/** The login module over `state`, for tests of the code that asks it for a login or a request. */
export function sionywModule(state: SionywTestState = { active: false, version: 0 }, overrides: Partial<Sionyw> = {}) {
    return {
        SionywAccessError: class extends Error {
            constructor(message: string, readonly ended: boolean) { super(message) }
        },
        isSionywActive: vi.fn(() => state.active),
        isSionywLoggingOut: () => state.loggingOut === true,
        needsSionywLoginOnThisDevice: () => false,
        sionywLoginVersion: () => state.version,
        legacyLoginReceiver: () => undefined,
        configureSionywLoginStore: vi.fn(),
        fetchProtectedResource: vi.fn(async () => new Response(null, { status: 500 })),
        getSionywAccessToken: vi.fn(async () => 'access-1'),
        loginToSionyw: vi.fn(async () => startSionywLogin(state)),
        clearSionywCredentials: async () => {
            state.active = false
            state.version += 1
        },
        testSionywLogin: vi.fn(),
        ...overrides,
    } satisfies Partial<Sionyw>
}

/** What a finished login changes. */
export function startSionywLogin(state: SionywTestState): true {
    state.active = true
    state.version += 1
    return true
}
