<script lang="ts">
    import { MobileGUIStack, MobileSideBar, selectedCharID } from "src/ts/stores.svelte";
    import RealmMain from "../UI/Realm/RealmMain.svelte";
    import ChatScreen from "../ChatScreens/ChatScreen.svelte";
    import CharConfig from "../SideBars/CharConfig.svelte";
    import SelectedConversationEditor from "../SideBars/SelectedConversationEditor.svelte";
    import { WrenchIcon } from "@lucide/svelte";
    import { language } from "src/lang";
    import SideChatList from "../SideBars/SideChatList.svelte";
    import DevTool from "../SideBars/DevTool.svelte";
    import { isLite } from "src/ts/lite";
    
    import { DBState } from 'src/ts/stores.svelte';
    import LoadingIndicator from '../UI/GUI/LoadingIndicator.svelte';
    import { navigationActivity } from '../../ts/ui/navigationActivity';
    import { backNavigationLayer } from '../../ts/ui/modalNavigation';
    import LazyScreenError from '../UI/LazyScreenError.svelte';

    let settingsPromise: Promise<typeof import('../Setting/Settings.svelte')> | undefined
    let settingsRetry = $state(0)
    let catalogPromise: Promise<typeof import('../CharacterCatalog/CharacterCatalog.svelte')> | undefined
    let catalogRetry = $state(0)
    const hasSelectedCharacter = $derived($selectedCharID >= 0 && !!DBState.db.characters[$selectedCharID])
    const chatScreenVisible = $derived($MobileSideBar === 0 && hasSelectedCharacter)

    const loadSettings = (_retry: number) => settingsPromise ??= import('../Setting/Settings.svelte')
    const loadCatalog = (_retry: number) => catalogPromise ??= import('../CharacterCatalog/CharacterCatalog.svelte')

    $effect(() => {
        if ($MobileGUIStack !== 2) settingsPromise = undefined
    })
</script>

{#if hasSelectedCharacter && $MobileSideBar > 0 && !$isLite}
<div class="w-full px-2 py-1 text-textcolor2 border-b border-b-darkborderc bg-darkbg flex justify-start items-center gap-2">
    <button class="flex-1 border-r border-r-darkborderc" class:text-textcolor={$MobileSideBar === 1} onclick={() => {
        $MobileSideBar = 1
    }}>
        {language.Chat}
    </button>
    <button class="flex-1 border-r border-r-darkborderc" class:text-textcolor={$MobileSideBar === 2} onclick={() => {
        $MobileSideBar = 2
    }}>
        {language.character}
    </button>
    <button class:text-textcolor={$MobileSideBar === 3} onclick={() => {
        $MobileSideBar = 3
    }}>
        <WrenchIcon size={18} />
    </button>
</div>
{/if}
<div class="w-full flex-1 overflow-y-auto bg-bgcolor relative risu-mobile-body" aria-busy={$navigationActivity !== null && !chatScreenVisible}>
    <div class="w-full h-full">
    {#if hasSelectedCharacter && $MobileSideBar > 0}
        <div class="w-full flex flex-col p-2 mt-2 h-full" use:backNavigationLayer={{ close: () => { $MobileSideBar = 0 } }}>
            {#if $MobileSideBar === 1}
                <SideChatList bind:chara={DBState.db.characters[$selectedCharID]} />
            {:else if $MobileSideBar === 2}
                <SelectedConversationEditor>
                    <CharConfig />
                </SelectedConversationEditor>
            {:else if $MobileSideBar === 3}
                <DevTool />
            {/if}
        </div>
    {:else if hasSelectedCharacter}
        <ChatScreen />
    {:else if $MobileGUIStack === 0}
        <RealmMain />
    {:else if $MobileGUIStack === 1}
        {#await loadCatalog(catalogRetry)}
            <div class="w-full h-full flex items-center justify-center text-textcolor">
                <LoadingIndicator label={language.loading} />
            </div>
        {:then module}
            {@const CharacterCatalog = module.default}
            <CharacterCatalog compact />
        {:catch}
            <LazyScreenError message={language.risuNest.lazy.screen} onRetry={() => { catalogPromise = undefined; catalogRetry += 1 }} backLabel={language.goback} onBack={() => { catalogPromise = undefined; $MobileGUIStack = 0 }} />
        {/await}
    {:else if $MobileGUIStack === 2}
        {#await loadSettings(settingsRetry)}
            <div class="w-full h-full flex items-center justify-center text-textcolor">
                <LoadingIndicator label={language.loading} />
            </div>
        {:then module}
            {@const Settings = module.default}
            <Settings />
        {:catch}
            <LazyScreenError message={language.risuNest.lazy.settings} onRetry={() => { settingsPromise = undefined; settingsRetry += 1 }} backLabel={language.goback} onBack={() => { settingsPromise = undefined; $MobileGUIStack = 1 }} />
        {/await}
    {/if}
    </div>
    {#if $navigationActivity && !chatScreenVisible}
        <div class="pointer-events-none absolute inset-x-0 top-2 z-30 flex justify-center">
            <div class="rounded-md border border-darkborderc bg-darkbg/90 px-3 py-2 text-textcolor shadow-sm">
                <LoadingIndicator label={language.loadingChatData} compact />
            </div>
        </div>
    {/if}
</div>
