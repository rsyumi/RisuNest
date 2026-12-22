<script lang="ts">
    // What the app itself stores and the reader can delete, offered where a start stopped for lack
    // of space. Nothing here needs the library open.
    import { onMount } from 'svelte'
    import { language } from 'src/lang'
    import { alertConfirm, alertError } from 'src/ts/alert'
    import SettingButton from 'src/lib/Setting/RisuNest/SettingButton.svelte'
    import SettingGroup from 'src/lib/Setting/RisuNest/SettingGroup.svelte'
    import SettingRow from 'src/lib/Setting/RisuNest/SettingRow.svelte'
    import KeptStorageRows from 'src/lib/Setting/RisuNest/KeptStorageRows.svelte'
    import { storageDeleteFailure, type KeptStorageKind } from 'src/ts/storage/keptStorage'
    import {
        deleteNativePersistentSnapshot,
        listNativePersistentSnapshots,
        type NativeSnapshotInfo,
    } from 'src/ts/storage/nativePersistentMaintenance'
    import { formatRisuNestStorageBytes, snapshotReasonLabel } from 'src/ts/storage/risuNestStorageDashboard'

    const strings = $derived(language.risuNest.storage)
    const boot = $derived(language.risuNest.boot)
    let snapshots = $state<NativeSnapshotInfo[]>([])
    let kept = $state<Partial<Record<KeptStorageKind, number>>>({})
    let deleting = $state<string | null>(null)
    let holdsAnything = $derived(snapshots.length > 0 || Object.values(kept).some((bytes) => (bytes ?? 0) > 0))

    const showFailure = (error: unknown) => alertError(storageDeleteFailure(error, boot.reclaimFailed))

    async function loadSnapshots(): Promise<void> {
        try { snapshots = await listNativePersistentSnapshots() } catch { snapshots = [] }
    }

    async function deleteSnapshot(id: string): Promise<void> {
        if (deleting || !await alertConfirm(strings.deleteSnapshotConfirm)) return
        deleting = id
        try { await deleteNativePersistentSnapshot(id) } catch (error) { showFailure(error) }
        await loadSnapshots()
        deleting = null
    }

    onMount(() => { void loadSnapshots() })
</script>

<!-- The rows stay mounted while hidden, so they can measure before anything shows. -->
<div class:hidden={!holdsAnything}>
    <SettingGroup title={boot.reclaimTitle} description={boot.reclaimHelp} panelProps={{ 'data-boot-reclaim': '' }}>
        <KeptStorageRows onmeasure={(bytes) => { kept = bytes }} onerror={showFailure} />
        {#if snapshots.length > 0}
            <SettingRow data-boot-reclaim-snapshots label={strings.snapshots} help={strings.snapshotDeleteNote}>
                {#snippet below()}
                    <div class="mt-2 divide-y divide-darkborderc/55 rounded-md border border-darkborderc/55">
                        {#each snapshots as snapshot (snapshot.id)}
                            <div data-boot-reclaim-snapshot class="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-1.5 text-sm">
                                <span class="min-w-0 flex-1 break-words tabular-nums">{new Date(snapshot.modifiedAt).toLocaleString()}<span class="ml-2 text-subtext">{snapshotReasonLabel(strings.snapshotReasons, snapshot.reason)}</span></span>
                                <span class="text-subtext tabular-nums">{formatRisuNestStorageBytes(snapshot.bytes)}</span>
                                <SettingButton variant="secondary" busy={deleting === snapshot.id} disabled={deleting !== null} onclick={() => deleteSnapshot(snapshot.id)}>{language.remove}</SettingButton>
                            </div>
                        {/each}
                    </div>
                {/snippet}
            </SettingRow>
        {/if}
    </SettingGroup>
</div>
