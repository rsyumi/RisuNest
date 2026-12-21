<script lang="ts">
    // A row for each kind of kept data that holds something, with its size and a delete.
    import { onMount } from 'svelte'
    import { language } from 'src/lang'
    import { alertConfirm } from 'src/ts/alert'
    import { keptStorageEntries, type KeptStorageEntry, type KeptStorageKind } from 'src/ts/storage/keptStorage'
    import { formatRisuNestStorageBytes } from 'src/ts/storage/risuNestStorageDashboard'
    import SettingButton from './SettingButton.svelte'
    import SettingRow from './SettingRow.svelte'

    interface Props {
        /** Receives the sizes after every measurement, so the page around the rows can count them. */
        onmeasure?: (bytes: Partial<Record<KeptStorageKind, number>>) => void
        onerror: (error: unknown) => void
    }

    let { onmeasure, onerror }: Props = $props()

    const entries = keptStorageEntries()
    let bytes = $state<Partial<Record<KeptStorageKind, number>>>({})
    let deleting = $state<KeptStorageKind | null>(null)

    async function measure(entry: KeptStorageEntry): Promise<void> {
        try { bytes[entry.kind] = await entry.measure() } catch { bytes[entry.kind] = 0 }
        onmeasure?.($state.snapshot(bytes))
    }

    /** Measures every kind again. */
    export function refresh(): Promise<void> {
        return Promise.all(entries.map(measure)).then(() => undefined)
    }

    async function remove(entry: KeptStorageEntry): Promise<void> {
        if (deleting || !await alertConfirm(entry.confirm)) return
        deleting = entry.kind
        try { await entry.remove() } catch (error) { onerror(error) }
        await measure(entry)
        deleting = null
    }

    onMount(() => { void refresh() })
</script>

{#each entries as entry (entry.kind)}
    {#if (bytes[entry.kind] ?? 0) > 0}
        <SettingRow data-storage-kept={entry.kind} label={entry.label} help={entry.help}>
            <span class="text-sm text-subtext tabular-nums">{formatRisuNestStorageBytes(bytes[entry.kind] ?? 0)}</span>
            <SettingButton variant="secondary" busy={deleting === entry.kind} disabled={deleting !== null} onclick={() => remove(entry)}>{language.remove}</SettingButton>
        </SettingRow>
    {/if}
{/each}
