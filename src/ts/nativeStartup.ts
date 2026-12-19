import { Channel, invoke } from '@tauri-apps/api/core'
import type { languageEnglish } from 'src/lang/en'
import { storeUpgradeNoSpaceCode } from './bootFailureClassification'
import { isTauri } from './platform'

type NativeStartupInvoke = (command: string) => Promise<unknown>

let startupFailed = false
let startupFailure: unknown

export async function checkNativeStartupStatus(
    native = isTauri,
    invokeCommand: NativeStartupInvoke = invoke,
): Promise<void> {
    if (!native) return
    if (startupFailed) throw startupFailure
    try {
        await invokeCommand('native_startup_status')
    } catch (error) {
        startupFailed = true
        startupFailure = error
        throw error
    }
}

/** A step of the database format switch at start. */
export interface StoreUpgradeProgress {
    phase: 'cleanup' | 'preflight' | 'prepare' | 'converting' | 'verifying' | 'committing' | 'committed'
    done: number
    total: number
}

type StoreUpgradeResult = { kind: 'upgraded' } | { kind: 'no-space'; shortfallBytes: number | null }

/** The loading text of a step. The figure stays below 100 until the phase ends. */
export function storeUpgradeText(
    strings: Pick<(typeof languageEnglish)['risuNest']['startup'], 'upgradePreparing' | 'upgrading' | 'upgradeVerifying' | 'upgradeSaving'>,
    { phase, done, total }: StoreUpgradeProgress,
): string {
    const percent = String(total > 0 ? Math.min(99, Math.floor((done / total) * 100)) : 0)
    if (phase === 'converting') return strings.upgrading.replace('{0}', percent)
    if (phase === 'verifying') return strings.upgradeVerifying.replace('{0}', percent)
    if (phase === 'committing' || phase === 'committed') return strings.upgradeSaving
    return strings.upgradePreparing
}

/**
 * Switches a database saved by an earlier version to the current format before the store
 * opens, and passes each step to `show` while it runs. With `deviceRecovery`, it switches only
 * a database that device recovery is about to resume a restore on. Resolves whether it
 * switched. Throws when the switch fails, and the database then stays as it was.
 */
export async function upgradeStoreAtStart(
    show: (progress: StoreUpgradeProgress) => void,
    deviceRecovery = false,
): Promise<boolean> {
    const progress = new Channel<StoreUpgradeProgress>()
    progress.onmessage = show
    const result = await invoke<StoreUpgradeResult | null>('pds_store_upgrade_at_start', { progress, deviceRecovery })
    if (result?.kind === 'no-space') {
        throw Object.assign(new Error('Not enough storage space to switch the database format'), {
            code: storeUpgradeNoSpaceCode,
            shortfallBytes: result.shortfallBytes,
        })
    }
    return result?.kind === 'upgraded'
}
