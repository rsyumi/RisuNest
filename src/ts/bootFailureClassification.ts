import type { languageEnglish } from 'src/lang/en'
import type { BootFailure } from './stores.svelte'

export type BootStage =
    | 'startup'
    | 'native-setup'
    | 'app-data-directories'
    | 'browser-storage'
    | 'persistent-storage'
    | 'store-upgrade'
    | 'device-settings'
    | 'native-log'
    | 'native-file-jobs'
    | 'persistent-database'
    | 'plugin-compatibility-data'
    | 'account-bootstrap'
    | 'service-worker'
    | 'format-update'
    | 'plugins'
    | 'account-data'
    | 'drive-sync'
    | 'ui-state'

/**
 * Boot stages whose failures mean the local persistent store could not be
 * opened or bootstrapped. These stages initialize the persistent working set.
 */
const persistentStoreOpenStages = new Set<BootStage>([
    'persistent-storage',
    'store-upgrade',
    'device-settings',
    'persistent-database',
])

/** The code of the error a start throws when the volume lacks space to switch the database format. */
export const storeUpgradeNoSpaceCode = 'upgrade-no-space'

/** The code of the error a start throws when another window or app holds the database it would switch. */
export const storeUpgradeBusyCode = 'upgrade-busy'

/** The code of the error a start throws when switching the database format failed. */
export const storeUpgradeFailedCode = 'upgrade-failed'

const storeUpgradeRefusalCodes: readonly unknown[] = [storeUpgradeNoSpaceCode, storeUpgradeBusyCode, storeUpgradeFailedCode]

/**
 * Whether a start stopped at the database format switch, which leaves the database as it was.
 * Such a start ended, so it does not count as one that stopped.
 */
export function isStoreUpgradeRefusal(error: unknown): boolean {
    return storeUpgradeRefusalCodes.includes(errorCode(error))
}

function errorCode(error: unknown): unknown {
    return error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
}

/** The code of the error an open returns while the library waits for the start to switch its format. */
export const storeUpgradePendingCode = 'upgrade-pending'

function describeBootFailureError(error: unknown): string {
    if (error instanceof Error) return error.message
    if (typeof error === 'string') return error
    if (error && typeof error === 'object') {
        const message = (error as { message?: unknown }).message
        if (typeof message === 'string') return message
        // A native refusal without a message still names its code.
        const code = errorCode(error)
        if (typeof code === 'string') return code
    }
    return String(error)
}

/**
 * Classifies a startup failure so the recovery panel can explain what the user
 * has to do. Pure so it can be tested without booting the application.
 */
export function classifyBootFailure(error: unknown, stage?: BootStage): BootFailure {
    const message = describeBootFailureError(error)
    const code = errorCode(error)
    if (code === 'schema-mismatch') {
        return { kind: 'schema-unsupported', message, stage }
    }
    if (code === storeUpgradeNoSpaceCode) {
        const shortfall = (error as { shortfallBytes?: unknown }).shortfallBytes
        return { kind: 'upgrade-no-space', message, stage, shortfallBytes: typeof shortfall === 'number' ? shortfall : null }
    }
    if (code === storeUpgradeFailedCode) return { kind: 'upgrade-failed', message, stage }
    if (code === storeUpgradeBusyCode) return { kind: 'store-open', message, stage }
    if (stage !== undefined && persistentStoreOpenStages.has(stage)) {
        return { kind: 'store-open', message, stage }
    }
    return { kind: 'unknown', message, stage }
}

type BootCopy = Pick<
    (typeof languageEnglish)['risuNest']['boot'],
    'schemaUnsupported' | 'storeOpen' | 'upgradeNoSpace' | 'upgradeNoSpaceUnknown' | 'upgradeFailed' | 'unknown'
>

/** What the start's failure panel says about `failure`. */
export function bootFailureText(copy: BootCopy, failure: BootFailure, formatBytes: (bytes: number) => string): string {
    switch (failure.kind) {
        case 'schema-unsupported': return copy.schemaUnsupported
        case 'store-open': return copy.storeOpen
        case 'upgrade-no-space': return typeof failure.shortfallBytes === 'number'
            ? copy.upgradeNoSpace.replace('{0}', formatBytes(failure.shortfallBytes))
            : copy.upgradeNoSpaceUnknown
        case 'upgrade-failed': return copy.upgradeFailed
        default: return copy.unknown
    }
}

