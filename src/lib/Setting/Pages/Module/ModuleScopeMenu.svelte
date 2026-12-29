<script lang="ts">
    import ModuleCatalog from './catalog/ModuleCatalog.svelte'
    import { moduleGroups, moduleRows, type CatalogAction } from './catalog/moduleCatalog'
    import { language } from "src/lang";
    import { DBState, selectedCharID, SettingsMenuIndex, settingsOpen } from "src/ts/stores.svelte";
    import { modalNavigation } from "src/ts/ui/modalNavigation";
    import { isConversationSummaryStub } from "src/ts/storage/conversationResidency";
    import { setModuleScopes } from 'src/ts/moduleScopes'
    import { withModules, type ModuleScope } from 'src/ts/process/moduleSelection'

    let { close }: { close: () => void } = $props();

    const character = $derived(DBState.db.characters[$selectedCharID])
    const chat = $derived(character?.chats?.[character.chatPage])
    const chatAvailable = $derived(!!chat && !isConversationSummaryStub(chat))
    const available = $derived<ModuleScope[]>(['global', ...(character ? ['character' as const] : []), ...(chatAvailable ? ['chat' as const] : [])])
    const folders = $derived(moduleGroups(DBState.db.moduleFolders))
    const target = $derived(JSON.stringify([character?.chaId, chat?.id]))
    type ScopeEdit = Extract<CatalogAction, { type: 'scope' }> & { target: string }
    let pending = $state.raw<ScopeEdit[]>([])
    function effective(scope: ModuleScope, list?: string[]) {
        return pending.reduce((ids, edit) => edit.target === target && edit.scope === scope ? withModules(ids, edit.ids, edit.on) : ids, list)
    }
    const rows = $derived(moduleRows(DBState.db, {
        enabledModules: effective('global', DBState.db.enabledModules),
        moduleIntergration: DBState.db.moduleIntergration,
        characterModules: effective('character', character?.modules),
        chatModules: effective('chat', chatAvailable ? chat?.modules : undefined),
    }))

    async function send(action: CatalogAction) {
        if ((action.type !== 'scope' && action.type !== 'toggle') || !available.includes(action.scope)) return false
        // A second tap can arrive before Svelte has rendered the pending first tap.
        const edit: ScopeEdit = action.type === 'scope' ? { ...action, target } : {
            type: 'scope', scope: action.scope, ids: [action.id], target,
            on: !rows.find(row => row.id === action.id)?.scope[action.scope],
        }
        pending = [...pending, edit]
        try {
            return await setModuleScopes(edit.scope, edit.ids, edit.on)
        } finally {
            pending = pending.filter(item => item !== edit)
        }
    }

    function openModuleSettings() {
        $SettingsMenuIndex = 14;
        $settingsOpen = true;
        close();
    }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div
    class="absolute inset-0 z-40 flex items-center justify-center bg-black/50 sm:p-6"
    onclick={(event) => { if (event.target === event.currentTarget) close() }}
>
    <div
        role="dialog"
        aria-modal="true"
        aria-label={language.modules}
        class="risunest-ui risunest-dialog risunest-dialog-full module-scope-menu flex h-full w-full flex-col overflow-hidden bg-bgcolor text-textcolor sm:max-h-[88dvh] sm:max-w-2xl sm:rounded-lg sm:border sm:border-darkborderc sm:shadow-2xl"
        use:modalNavigation={{ close }}
    >
        {#key target}
            <ModuleCatalog view="chat" {rows} {folders} {available} {send} applyOrder={[]}
                onmanage={openModuleSettings} onclose={close}/>
        {/key}
    </div>
</div>
