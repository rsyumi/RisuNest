import { prepareExternalDatabaseImport } from '../storage/upstreamImport'
import { hubURL, realmHubURL } from "../characterCards"
import { getDatabase } from "../storage/database.svelte"
import { alertActionConfirm, alertCheckboxConfirm, alertConfirm, alertError, alertMd, alertNormal, alertSelect, alertWait } from "../alert"
import { AppendableBuffer } from "../globalApi.svelte"
import { decodeRisuSave } from "../storage/risuSave"
import { noRestoreLosses, restoreLossWarnings, RisuSaveDamagedError } from "../storage/restoreLosses"
import { language } from "src/lang"
import { fetchProtectedResource, isSionywActive, needsSionywLoginOnThisDevice } from "../sionyw"
import { fetchAccountResource, requestSionywRelogin, sendAccountRequest } from "../storage/accountRequest"
import { isSameAccount, legacyTokenAccountId } from "../storage/accountIdentity"
import { replacePersistentDatabase } from "../storage/persistentDataRuntime.svelte"
import { installAccountBackup } from "../storage/databaseRestore"
import { isTauri } from "../platform"
import { hasLibraryCharacters } from "../storage/libraryCharacters"
import { getAccountColdStorageItem } from "../process/coldstorage.svelte"
import { expandColdPayloads, importColdPluginStorage } from "../process/coldPayloadExpansion"


export async function saveRisuAccountData() {
    const db = getDatabase()
    if(!db.account){
        alertError("Not logged in error")
        return
    }
    const s = await sendAccountPost(hubURL + '/hub/account/save', { save: db.account.data })
    if(!s){
        alertError(language.risuNest.account.sionywRequired)
        return
    }
    if(s.status !== 200){
        alertError(await s.text())
        return
    }
}

/** A legacy token travels in the body of these requests, a sionyw token in the Authorization header. */
function sendAccountPost(url: string, body: Record<string, unknown>): Promise<Response | null> {
    return sendAccountRequest(() => {
        if(isSionywActive()){
            return fetchProtectedResource(url, { method: "POST", body: JSON.stringify(body) })
        }
        return fetch(url, {
            method: "POST",
            body: JSON.stringify({ ...body, token: getDatabase().account?.token })
        })
    })
}

/** `automatic`: a load nobody asked for, which does not repeat a login question the user has declined. */
export async function loadRisuAccountData(options: { automatic?: boolean } = {}) {
    const db = getDatabase()
    if(!db.account && !isSionywActive()){
        alertError("Not logged in error")
        return
    }
    if(needsSionywLoginOnThisDevice() && await requestSionywRelogin('other-device', options) === 'declined'){
        return
    }
    const accountId = getDatabase().account?.id
    const s = await fetchAccountResource('/hub/account/load', {
        method: "POST",
    }, options)
    if(!s){
        if(!options.automatic){
            alertError(language.risuNest.account.sionywRequired)
        }
        return
    }
    if(s.status !== 200){
        alertError(await s.text())
        return
    }
    const data = await s.json()
    const current = getDatabase()
    // the answer is about the account the load started with
    if(accountId && current.account?.id !== accountId){
        return
    }
    if(isSionywActive()){
        if(!current.account?.id){
            const id = data?.id === undefined || data?.id === null ? '' : String(data.id)
            current.account = { token: '', data: {}, ...current.account, id }
        }
        current.account.sionyw = true
    }
    if(current.account){
        current.account.data = data
    }
}

/** Whether a Realm card's creator is the logged-in account. */
export function isOwnRealmCard(creator: string | null | undefined) {
    const account = getDatabase()?.account
    if(!creator || !account){
        return false
    }
    if(isSionywActive()){
        return isSameAccount(account, creator)
    }
    return legacyTokenAccountId(account.token) === creator
}

/** Removes the account's own card from Realm; null when it needs a login the user declined. */
export function removeRealmCard(id: string): Promise<Response | null> {
    return sendAccountPost(realmHubURL + '/hub/remove', { id: id })
}

export async function loadRisuAccountBackup() {
    const db = getDatabase()
    if(!db.account && !isSionywActive()){
        alertError("Not logged in error")
        return
    }
    if(needsSionywLoginOnThisDevice() && await requestSionywRelogin('other-device') === 'declined'){
        return
    }
    const s = await fetchAccountResource('/hub/backup/list', {
        method: "GET",
    })
    if(!s){
        alertError(language.risuNest.account.sionywRequired)
        return
    }
    if(s.status !== 200){
        alertMd(await s.text())
        return
    }
    const backups = await s.json() as string[]
    if(!backups.length){
        alertError("No backups found")
        return
    }
    const backupIdStr = await alertSelect([...backups.map((v) => {
        const int = parseInt(v)

        if(!isNaN(int)){
            const intl = new Intl.DateTimeFormat([
                navigator.language,
                'en-US'
            ], {
                dateStyle: 'short',
                timeStyle: 'short'
            }).format(new Date(int))
            return intl
        }

        return v
    }), "Cancel"])
    const backupIdNum = parseInt(backupIdStr)
    if(backupIdNum === backups.length){
        return
    }
    if(isNaN(backupIdNum)){
        alertError("Invalid backup id")
        return
    }
    if (!isTauri && await hasLibraryCharacters() && !(await alertCheckboxConfirm({
        title: language.backupLoadConfirm,
        description: language.checkboxConfirmation.dataReplacementDescription,
        checkboxLabel: language.checkboxConfirmation.dataReplacement,
        actionLabel: language.confirm,
        cancelLabel: language.cancel,
        requireChecked: true,
    })).confirmed) return

    const backupId = backups[backupIdNum]

    const backup = await fetchAccountResource('/hub/backup/get', {
        method: "GET",
        headers: {
            'x-risu-key': backupId
        }
    })

    if(!backup){
        alertError(language.risuNest.account.sionywRequired)
        return
    }
    if(backup.status !== 200){
        alertError(await backup.text())
        return
    }
    else{
        const buf = new AppendableBuffer()
        const reader = backup.body.getReader()

        while(true){
            const {done, value} = await reader.read()
            if(done){
                break
            }
            alertWait("Downloading backup: " + buf.length())
            buf.append(value)
        }

        alertWait("Loading backup")

        const losses = noRestoreLosses()
        let candidate: Awaited<ReturnType<typeof decodeRisuSave>>
        try {
            candidate = prepareExternalDatabaseImport(await decodeRisuSave(buf.buffer, { losses }), losses)
        } catch (error) {
            if (!(error instanceof RisuSaveDamagedError)) throw error
            alertError(language.accountBackupUnavailable)
            return
        }
        const expansion = await expandColdPayloads(candidate, getAccountColdStorageItem)
        if (expansion.unavailableKeys.length > 0) {
            alertError(language.accountBackupUnavailable)
            return
        }
        // A group stored cold is recognised only here.
        prepareExternalDatabaseImport(candidate, losses)
        const plugins = await importColdPluginStorage(candidate, getAccountColdStorageItem)
        const warnings = [
            ...restoreLossWarnings(losses),
            ...(plugins.omitted > 0 ? [language.portableBackup.omittedRestoreData.pluginStorage(plugins.omitted)] : []),
            ...(plugins.tooLarge > 0 ? [language.portableBackup.omittedRestoreData.oversizedPluginStorage(plugins.tooLarge)] : []),
        ]
        if (!isTauri && warnings.length > 0 && !(await alertActionConfirm({
            title: language.backupLoadConfirm,
            description: warnings.join('\n\n'),
            actionLabel: language.confirm,
            cancelLabel: language.cancel,
        }))) return
        let followupFailed = false
        const outcome = await installAccountBackup(candidate, {
            replaceDatabase: (database, reason, options) => replacePersistentDatabase(database, reason, {
                ...options,
                ...(warnings.length > 0 ? { upstreamImportWarnings: warnings } : {}),
            }),
            loadPlugins: async () => (await import('../plugins/plugins.svelte')).loadPlugins(),
            onPostCommitError: (error) => {
                followupFailed = true
                console.error('Committed account restore follow-up failed', error)
                alertError(language.risuNest.persistentData.followupFailed)
            },
        })
        if (outcome.projection === 'refresh-required') {
            alertError(language.risuNest.persistentData.refreshHelp)
        } else if (!followupFailed) {
            alertNormal('Loaded backup')
        }
    }

}
