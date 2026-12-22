import { EXTERNAL_ASSET_KEY_CODE, EXTERNAL_ASSET_REAUTH_CODE, externalErrorKind } from 'src/ts/storage/sync/external/connection'
import { loadedLanguage } from 'src/lang'
export { externalErrorKind } from 'src/ts/storage/sync/external/connection'
import type {
    ExternalConnectionSummary,
    ExternalOpenMode,
    ExternalProviderId,
} from 'src/ts/storage/sync/external/types'

export type ExternalStorageStrings = ReturnType<typeof externalStorageStrings>

export function externalStorageStrings(languageCode: string) {
    const { externalStorage, risuNest, lwwSync } = loadedLanguage(languageCode)
    return {
        ...externalStorage,
        staging: risuNest.serverSync.staging,
        statusPausing: risuNest.syncStatus.pausing,
        pauseSync: risuNest.syncStatus.pause,
        resumeSync: risuNest.syncStatus.resume,
        formatSwitchRequired: lwwSync.formatSwitchRequiredHelp,
        appUpdateRequired: lwwSync.appUpdateRequiredHelp,
        syncPaused: risuNest.backup.syncPaused,
        localStorageFull: risuNest.serverSync.localStorageFull,
    }
}

export function externalProviderName(strings: ExternalStorageStrings, providerId: ExternalProviderId): string {
    return strings.providers[providerId]?.name ?? providerId
}

export function externalFieldLabel(strings: ExternalStorageStrings, providerId: ExternalProviderId, key: string): string {
    return (strings.fields as Record<string, string>)[`${providerId}.${key}`] ?? key
}

export function externalFieldHelp(
    strings: ExternalStorageStrings,
    providerId: ExternalProviderId,
    key: string,
    mode: ExternalOpenMode = 'create',
): string | undefined {
    const field = `${providerId}.${key}`
    return (mode === 'existing' ? (strings.existingFieldHelp as Record<string, string>)[field] : undefined)
        ?? (strings.fieldHelp as Record<string, string>)[field]
}

export function externalOptionLabel(strings: ExternalStorageStrings, providerId: ExternalProviderId, key: string, value: string): string {
    return (strings.options as Record<string, string>)[`${providerId}.${key}.${value}`] ?? value
}

export function externalProfileLabel(strings: ExternalStorageStrings, providerId: ExternalProviderId, value: string, fallback: string): string {
    const profiles = strings.profiles as Record<string, string>
    if (providerId === 'mybox' && value.startsWith('plan')) {
        return profiles['mybox.plan'].replace('{0}', value.slice('plan'.length).toUpperCase())
    }
    return profiles[`${providerId}.${value}`] ?? fallback
}

export function externalEndpointWarning(strings: ExternalStorageStrings, code: string): string {
    return (strings.endpointWarnings as Record<string, string>)[code] ?? code
}

const folderErrorKinds = ['folderInaccessible', 'folderNotRepository', 'folderUnsupportedLocation'] as const

/** Whether a native failure concerns the selected folder rather than the connection as a whole. */
export function externalFolderErrorKind(value: unknown): boolean {
    const kind = externalErrorKind(value)
    return kind !== undefined && (folderErrorKinds as readonly string[]).includes(kind)
}

/** Sentence for a failure the native side reported. */
export function externalErrorMessage(
    strings: ExternalStorageStrings,
    value: unknown,
): string {
    const code = value instanceof Error ? value.message : value
    if (code === 'qr-camera-permission-denied' || code === 'qr-camera-permission-blocked') return strings.cameraDenied
    if (code === 'qr-camera-unavailable' || code === 'qr-scan-timeout' || code === 'qr-scan-busy') return strings.cameraUnavailable
    // A refusal this app made carries no service detail.
    if (externalErrorKind(value) === 'sync-paused') return strings.syncPaused
    const summary = externalErrorSummary(strings, value)
    const details: string[] = []
    if (typeof value === 'string' && value.trim()) details.push(value)
    if (typeof value === 'object' && value !== null) {
        const error = value as { httpStatus?: unknown; detail?: unknown; message?: unknown }
        if (typeof error.httpStatus === 'number') details.push(`HTTP ${error.httpStatus}`)
        const message = externalErrorKind(value) === 'unsupported' && error.httpStatus === 411 ? undefined : error.message
        for (const detail of [error.detail, message]) {
            if (typeof detail === 'string' && detail.trim() && !summary.includes(detail) && !details.includes(detail)) {
                details.push(detail)
            }
        }
    }
    return [summary, ...details].join('\n')
}

function externalErrorSummary(strings: ExternalStorageStrings, value: unknown): string {
    const kind = externalErrorKind(value)
    const oauthError = typeof value === 'object' && value !== null
        ? (value as { oauthError?: unknown }).oauthError
        : undefined
    const oauthErrorDescription = typeof value === 'object' && value !== null
        ? (value as { oauthErrorDescription?: unknown }).oauthErrorDescription
        : undefined
    const oauthSuffix = typeof oauthError === 'string'
        && oauthError.length > 0
        ? strings.oauthErrorCode.replace('{0}', oauthError)
        : ''
    const oauthDescriptionSuffix = typeof oauthErrorDescription === 'string'
        && oauthErrorDescription.length > 0
        ? strings.oauthErrorDescription.replace('{0}', oauthErrorDescription)
        : ''
    switch (kind) {
        case 'endpointRejected': return strings.endpointRejected
        case 'repositoryKeyUnavailable': return strings.unlockKey
        case 'deviceVaultUnavailable': return strings.deviceVaultUnavailable
        case 'clockSkew': return strings.clockSkew
        case 'folderTooLarge': return strings.folderTooLarge
        case 'repositoryBusy': return strings.repositoryBusy
        case 'locationOccupied': return strings.locationOccupied
        case 'authorizationTimedOut': return strings.authorizationTimedOut
        case 'localStorageFull': return strings.localStorageFull
        case 'localPermissionDenied': return strings.localPermissionDenied
        case 'localFailure': return strings.localFailure
        case 'authorizationUnavailable': return strings.authorizationUnavailable
        case 'folderNameConflict': return strings.folderNameConflict
        case 'folderCreateFailed': return strings.folderCreateFailed
        case 'folderInaccessible': return strings.folderInaccessible
        case 'folderNotRepository': return strings.folderNotRepository
        case 'folderUnsupportedLocation': return strings.folderUnsupportedLocation
        case 'alreadyConnected': return strings.connectionAlreadyAdded
        case 'unauthorized': return strings.credentialsRejected
        case EXTERNAL_ASSET_REAUTH_CODE: return strings.reauthenticate
        case EXTERNAL_ASSET_KEY_CODE: return strings.unlockKey
        case 'reauthRequired': return [strings.reauthenticate, oauthSuffix, oauthDescriptionSuffix]
            .filter(Boolean)
            .join('\n')
        case 'notFound': return strings.repositoryNotFound
        case 'preconditionFailed': return strings.stateChanged
        case 'rateLimited':
        case 'dailyQuotaExhausted': return strings.requestBudget
        case 'storageFull': return strings.freeSpace
        case 'fileTooLarge': return strings.objectTooLarge
        case 'corrupt': return strings.corrupted
        case 'recoveryKeyMismatch': return strings.recoveryKeyMismatch
        case 'repositoryMismatch': return strings.repositoryMismatch
        case 'libraryFormatSwitchRequired': return strings.formatSwitchRequired
        case 'appUpdateRequired': return strings.appUpdateRequired
        case 'unsupported': return (value as { httpStatus?: unknown }).httpStatus === 411
            ? strings.requestLengthRequired : strings.unsupportedOperation
        case 'cancelled': return strings.interrupted
        case 'transient': return strings.retry
        default: return strings.errorGeneric
    }
}

/** Service name plus the account the native side reports, replacing the provider id in `displayName`. */
export function externalConnectionTitle(
    strings: ExternalStorageStrings,
    connection: Pick<ExternalConnectionSummary, 'providerId' | 'endpoint'>,
): string {
    const name = externalProviderName(strings, connection.providerId)
    return connection.endpoint.accountHint ? `${name} · ${connection.endpoint.accountHint}` : name
}

/** The folder a connection keeps its repository in, with the fixed app folders named as in the form. */
export function externalConnectionFolder(
    strings: ExternalStorageStrings,
    connection: Pick<ExternalConnectionSummary, 'providerId' | 'endpoint'>,
): string {
    const hint = connection.endpoint.repositoryHint
    if (connection.providerId === 'google_drive' && hint === 'appDataFolder') return strings.options['google_drive.space.appDataFolder']
    if (connection.providerId === 'onedrive' && hint === 'special/approot') return strings.options['onedrive.accountType.appFolder']
    return hint
}

/** Server and folder of a connection. Google Drive and OneDrive always use one API host, so it is left out. */
export function externalConnectionPlace(
    strings: ExternalStorageStrings,
    connection: Pick<ExternalConnectionSummary, 'providerId' | 'endpoint'>,
): string {
    const signedIn = connection.providerId === 'google_drive' || connection.providerId === 'onedrive'
    return [signedIn ? '' : connection.endpoint.authority, externalConnectionFolder(strings, connection)].filter(Boolean).join(' · ')
}
