<script lang="ts">
    import { language } from 'src/lang'
    import { DBState } from 'src/ts/stores.svelte'
    import { modalNavigation } from 'src/ts/ui/modalNavigation'
    import ModuleCatalog from './catalog/ModuleCatalog.svelte'
    import { moduleGroups, moduleRows, type CatalogAction } from './catalog/moduleCatalog'

    let { close }: { close: (id: string) => void } = $props()

    const folders = $derived(moduleGroups(DBState.db.moduleFolders))
    // applyModule copies these three collections into the character.
    const rows = $derived(moduleRows({
        modules: DBState.db.modules.filter(module => module.lorebook?.length || module.regex?.length || module.trigger?.length),
        moduleDisplayOrder: DBState.db.moduleDisplayOrder,
    }, {}))

    function cancel() {
        close('')
    }
    function send(action: CatalogAction) {
        if (action.type === 'select') close(action.id)
    }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div
    class="absolute inset-0 z-modal flex items-center justify-center bg-black/50 sm:p-6"
    onclick={(event) => { if (event.target === event.currentTarget) cancel() }}
>
    <div
        role="dialog"
        aria-modal="true"
        aria-label={language.applyModule}
        class="risunest-ui risunest-dialog risunest-dialog-full flex h-full w-full flex-col overflow-hidden bg-bgcolor text-textcolor sm:max-h-[88dvh] sm:max-w-2xl sm:rounded-lg sm:border sm:border-darkborderc sm:shadow-2xl"
        use:modalNavigation={{ close: cancel, alertType: 'selectModule' }}
    >
        <ModuleCatalog view="select" {rows} {folders} {send} applyOrder={[]} onclose={cancel}/>
    </div>
</div>
