import { describe, expect, test, vi } from 'vitest'

const core = vi.hoisted(() => ({
    invoke: vi.fn(async (_command: string, _args?: Record<string, unknown>): Promise<unknown> => null),
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: core.invoke, Channel: class { onmessage = (_value: unknown) => {} } }))

import { language } from 'src/lang'
import { classifyBootFailure, isStoreUpgradeRefusal } from './bootFailureClassification'
import { checkNativeStartupStatus, storeUpgradeText, upgradeStoreAtStart } from './nativeStartup'

const GiB = 1024 ** 3

describe('checkNativeStartupStatus', () => {
    test('does not invoke native startup status in the browser', async () => {
        const invoke = vi.fn()

        await checkNativeStartupStatus(false, invoke)

        expect(invoke).not.toHaveBeenCalled()
    })

    test('surfaces the native startup failure before bootstrap continues', async () => {
        const failure = new Error('synthetic native setup failure')
        const invoke = vi.fn().mockRejectedValue(failure)

        await expect(checkNativeStartupStatus(true, invoke)).rejects.toBe(failure)
        await expect(checkNativeStartupStatus(true, invoke)).rejects.toBe(failure)
        expect(invoke).toHaveBeenCalledWith('native_startup_status')
        expect(invoke).toHaveBeenCalledOnce()
    })
})

describe('store upgrade at start', () => {
    test('names each phase and shows the share of a phase below 100 percent', async () => {
        core.invoke.mockImplementationOnce(async (_command, args) => {
            const progress = args?.progress as { onmessage(value: unknown): void }
            for (const [phase, done, total] of [
                ['cleanup', 3, 9], ['preflight', 0, 0], ['prepare', 0, 200], ['converting', 50, 200],
                ['converting', 200, 200], ['verifying', 100, 200], ['committing', 0, 200], ['committed', 0, 200],
            ] as const) progress.onmessage({ phase, done, total })
            return { kind: 'upgraded' }
        })
        const startup = language.risuNest.startup
        const shown: string[] = []
        await expect(upgradeStoreAtStart((progress) => shown.push(storeUpgradeText(startup, progress)))).resolves.toBe(true)
        expect(core.invoke).toHaveBeenLastCalledWith('pds_store_upgrade_at_start', expect.objectContaining({ deviceRecovery: false }))
        expect(shown).toEqual([
            startup.upgradePreparing, startup.upgradePreparing, startup.upgradePreparing,
            startup.upgrading.replace('{0}', '25'), startup.upgrading.replace('{0}', '99'),
            startup.upgradeVerifying.replace('{0}', '50'), startup.upgradeSaving, startup.upgradeSaving,
        ])
    })

    test('stops the start when the volume lacks space or the upgrade fails', async () => {
        core.invoke.mockResolvedValueOnce({ kind: 'no-space', shortfallBytes: 2 * GiB })
        const failure = await upgradeStoreAtStart(() => {}).then(() => null, (error: unknown) => error)
        expect(classifyBootFailure(failure, 'persistent-storage')).toMatchObject({
            kind: 'upgrade-no-space', stage: 'persistent-storage', shortfallBytes: 2 * GiB,
        })
        const refusal = async (result: () => Promise<unknown>) => {
            core.invoke.mockImplementationOnce(result)
            const error = await upgradeStoreAtStart(() => {}).then(() => null, (caught: unknown) => caught)
            return { refusal: isStoreUpgradeRefusal(error), kind: classifyBootFailure(error, 'persistent-storage').kind }
        }
        // Another window holding the library, as a refusal or as a file operation that holds it.
        await expect(refusal(async () => ({ kind: 'busy' }))).resolves.toEqual({ refusal: true, kind: 'store-open' })
        await expect(refusal(async () => { throw { code: 'library-operation-busy' } }))
            .resolves.toEqual({ refusal: true, kind: 'store-open' })
        core.invoke.mockResolvedValueOnce({ kind: 'failed', message: 'an unfinished change is still applying' })
        const failed = await upgradeStoreAtStart(() => {}).then(() => null, (error: unknown) => error)
        expect(classifyBootFailure(failed, 'persistent-storage')).toEqual({
            kind: 'upgrade-failed', stage: 'persistent-storage', message: 'an unfinished change is still applying',
        })
        expect(isStoreUpgradeRefusal(failed)).toBe(true)
        // Any other rejection is not a refused upgrade, so it still counts as a start that stopped.
        await expect(refusal(async () => { throw new Error('synthetic') })).resolves.toEqual({ refusal: false, kind: 'store-open' })
        await expect(refusal(async () => { throw { code: 'store-error', message: 'synthetic' } }))
            .resolves.toEqual({ refusal: false, kind: 'store-open' })
        core.invoke.mockResolvedValueOnce(null)
        await expect(upgradeStoreAtStart(() => {}, true)).resolves.toBe(false)
        expect(core.invoke).toHaveBeenLastCalledWith('pds_store_upgrade_at_start', expect.objectContaining({ deviceRecovery: true }))
    })
})
