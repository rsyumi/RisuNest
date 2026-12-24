import { describe, expect, it, vi } from 'vitest'
import { parse } from 'svelte/compiler'
import { readFileSync } from 'node:fs'
import { languageEnglish } from 'src/lang/en'
import { NativeAccountLoginError } from 'src/ts/storage/sync/nativeOfficialAccountFlow'
vi.mock('src/ts/storage/nativeFileJobs', () => ({
    NativeFileJobActivationCommittedError: class extends Error {},
    syntheticNativeFileJobStatus: vi.fn(),
}))
const source = readFileSync('src/lib/Setting/Pages/UserSettings.svelte', 'utf8')

function handler(name: string, marker = 'unMigrationAccount') {
    let expression: any
    function visit(node: any) {
        if (!node || typeof node !== 'object') return
        if (node.type === 'Attribute' && node.name === name) {
            const candidate = node.value?.[0]?.expression
            if (
                candidate &&
                source.slice(candidate.start, candidate.end).includes(marker)
            ) {
                expression = candidate
            }
        }
        for (const value of Object.values(node)) {
            if (Array.isArray(value)) value.forEach(visit)
            else if (value && typeof value === 'object') visit(value)
        }
    }
    visit(parse(source).html)
    if (!expression) throw new Error(`Missing account ${name} handler`)
    return (dependencies: Record<string, unknown>) =>
        new Function(
            ...Object.keys(dependencies),
            `return (${source.slice(expression.start, expression.end)})`,
        )(...Object.values(dependencies))
}

function setup() {
    const account = { token: 'synthetic', useSync: true }
    const storage = new Map([['fallbackRisuToken', 'synthetic-fallback']])
    const session = { value: 'synthetic-session' as string | null }
    /** `active`: the stored login is the one of the account here. */
    const sionyw = { stored: false, active: false }
    const dependencies = {
        localStorage: {
            getItem: (key: string) => storage.get(key) ?? null,
            removeItem: (key: string) => { storage.delete(key) },
        },
        resetAccountStorageSession: vi.fn(() => { session.value = null }),
        isSionywActive: () => sionyw.active,
        clearSionywCredentials: vi.fn(async () => { sionyw.stored = sionyw.active = false }),
        isTauri: false,
        nativeAccountBusy: false,
        $accountUnmigrationBusy: false,
        DBState: { db: { account: account as typeof account | undefined } },
        forageStorage: { isAccount: true },
        unMigrationAccount: vi.fn(),
        alertError: vi.fn(),
        language: { accountUnmigration: { failed: 'Local transition failed. Please retry.' } },
    }
    return { account, dependencies, session, sionyw }
}

describe('web account settings actions', () => {
    it('clears fallback credentials and the account storage session on local-only logout', async () => {
        const { dependencies, session } = setup()
        dependencies.DBState.db.account!.useSync = false
        dependencies.forageStorage.isAccount = false

        await handler('onclick')(dependencies)()

        expect(dependencies.DBState.db.account).toBeUndefined()
        expect(dependencies.localStorage.getItem('fallbackRisuToken')).toBeNull()
        expect(session.value).toBeNull()
        expect(dependencies.unMigrationAccount).not.toHaveBeenCalled()
    })

    it.each([true, false])('ends the stored Sionyw login on local-only logout (of this account: %s)', async (active) => {
        const { dependencies, sionyw } = setup()
        Object.assign(sionyw, { stored: true, active })
        dependencies.DBState.db.account!.useSync = false
        dependencies.forageStorage.isAccount = false

        await handler('onclick')(dependencies)()

        expect(sionyw.stored).toBe(false)
        expect(dependencies.DBState.db.account).toBeUndefined()
    })

    it('awaits logout materialization without deleting the live account, and reports failure', async () => {
        const { account, dependencies } = setup()
        let reject!: (error: Error) => void
        dependencies.unMigrationAccount.mockImplementation(
            () =>
                new Promise((_resolve, fail) => {
                    reject = fail
                }),
        )
        let settled = false
        const operation = handler('onclick')(dependencies)().finally(() => {
            settled = true
        })
        await Promise.resolve()
        expect(dependencies.DBState.db.account).toBe(account)
        expect(settled).toBe(false)
        reject(new Error('snapshot changed'))
        await operation
        expect(dependencies.DBState.db.account).toBe(account)
        expect(dependencies.alertError).toHaveBeenCalledOnce()
        expect(dependencies.localStorage.getItem('fallbackRisuToken')).toBe('synthetic-fallback')
        expect(dependencies.resetAccountStorageSession).not.toHaveBeenCalled()
    })

    it('starts unmigration when the checkbox changes to unchecked and reports failure', async () => {
        const { account, dependencies } = setup()
        dependencies.unMigrationAccount.mockRejectedValue(new Error('download failed'))
        await handler('onChange')(dependencies)(false)
        expect(dependencies.unMigrationAccount).toHaveBeenCalledOnce()
        expect(dependencies.DBState.db.account).toBe(account)
        expect(dependencies.alertError).toHaveBeenCalledOnce()
        expect(dependencies.localStorage.getItem('fallbackRisuToken')).toBe('synthetic-fallback')
        expect(dependencies.resetAccountStorageSession).not.toHaveBeenCalled()
    })

    it('does not start a duplicate logout while unmigration is busy', async () => {
        const { dependencies } = setup()
        dependencies.$accountUnmigrationBusy = true
        await handler('onclick')(dependencies)()
        expect(dependencies.unMigrationAccount).not.toHaveBeenCalled()
        expect(dependencies.DBState.db.account).toBeDefined()
    })
})

describe('native account settings actions', () => {
    function nativeDependencies() {
        const account = { id: 'account-a', token: 'synthetic', data: {} }
        const flow = {
            login: vi.fn(),
            logout: vi.fn(),
        }
        return {
            account,
            flow,
            dependencies: {
                hubURL: 'https://example.invalid',
                openIframeURL: 'https://example.invalid/hub/login',
                drivePopup: { source: null, close: vi.fn() },
                accountIframe: undefined,
                resolveExpectedOfficialAccountMessageUrl: vi.fn(() => 'https://example.invalid'),
                isExpectedHubMessage: vi.fn(() => true),
                isTauri: true,
                nativeAccountBusy: false,
                $accountUnmigrationBusy: false,
                runNativeAccountOperation: (operation: () => Promise<unknown>) => operation(),
                getNativeOfficialAccountFlow: () => flow,
                NativeAccountLoginError,
                alertError: vi.fn(),
                language: languageEnglish,
                DBState: { db: { account: account as typeof account | undefined } },
                forageStorage: { isAccount: false },
                unMigrationAccount: vi.fn(),
                loadRisuAccountData: vi.fn(),
                saveRisuAccountData: vi.fn(),
            },
        }
    }

    it('keeps the login session unchanged and reports a native login failure', async () => {
        const { dependencies, flow } = nativeDependencies()
        dependencies.DBState.db.account = undefined
        flow.login.mockRejectedValue(new Error('app kv failed'))

        await handler('onmessage', 'getNativeOfficialAccountFlow().login')(dependencies)({
            data: {
                msg: {
                    id: 'account-a',
                    token: 'synthetic',
                    data: { vaild: true },
                },
            },
        })

        expect(dependencies.DBState.db.account).toBeUndefined()
        expect(dependencies.alertError).toHaveBeenCalledWith(languageEnglish.risuNest.account.loginFailed)
    })

    it('replaces a Sionyw login with the legacy account of the web login window', async () => {
        const { dependencies } = nativeDependencies()
        let active = true
        const web = {
            ...dependencies, isTauri: false, isSionywActive: () => active, clearSionywCredentials: async () => { active = false },
        }

        await handler('onmessage', 'getNativeOfficialAccountFlow().login')(web)({
            data: { msg: { id: 'account-b', token: 'synthetic-other', data: { vaild: true } } },
        })

        expect(active).toBe(false)
        expect(web.DBState.db.account).toEqual({ id: 'account-b', token: 'synthetic-other', data: { vaild: true } })
    })

    it('keeps the visible account and reports a native logout failure', async () => {
        const { account, dependencies, flow } = nativeDependencies()
        flow.logout.mockRejectedValue(new Error('metadata flush failed'))

        await handler('onclick', 'getNativeOfficialAccountFlow().logout')(dependencies)()

        expect(dependencies.DBState.db.account).toBe(account)
        expect(dependencies.alertError).toHaveBeenCalledWith(languageEnglish.risuNest.account.logoutFailed)
    })

    it.each([true, false])('reports whether failed login rolled back without replacing the account (rolledBack=%s)', async rolledBack => {
        const { account, dependencies, flow } = nativeDependencies()
        flow.login.mockRejectedValue(new NativeAccountLoginError(rolledBack, new Error('synthetic login failure')))

        await handler('onmessage', 'getNativeOfficialAccountFlow().login')(dependencies)({
            data: { msg: { id: 'account-b', token: 'synthetic-other', data: { vaild: true } } },
        })

        expect(dependencies.DBState.db.account).toBe(account)
        expect(dependencies.alertError).toHaveBeenCalledWith(rolledBack
            ? languageEnglish.risuNest.account.loginFailed
            : languageEnglish.risuNest.account.loginRollbackFailed)
    })
})
