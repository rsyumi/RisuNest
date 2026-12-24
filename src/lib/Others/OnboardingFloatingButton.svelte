<script lang="ts">
    import { CompassIcon } from "@lucide/svelte";
    import { language } from "src/lang";
    import { DBState, ReloadGUIPointer } from "src/ts/stores.svelte";
    import type { character, CharacterOnboarding } from "src/ts/storage/database.svelte";
    import { getChatVarFromConversation } from "src/ts/parser/chatVar.svelte";
    import OnboardingHTML from "./OnboardingHTML.svelte";

    interface Props {
        char: character;
        onboarding: CharacterOnboarding;
        onclick: () => void;
    }

    let { char, onboarding, onclick }: Props = $props();

    const customHTML = $derived(onboarding.floatingButtonHTML?.trim() ?? '');
    const currentChat = $derived(char.chats[char.chatPage]);
</script>

{#if customHTML}
    <OnboardingHTML
        html={customHTML}
        {char}
        getChatVar={(name) => currentChat ? getChatVarFromConversation(DBState.db, char.chaId, currentChat, name) : 'null'}
        revision={$ReloadGUIPointer}
        class="chattext max-w-[260px] max-h-[160px] overflow-hidden cursor-pointer"
        role="button"
        tabindex={0}
        title={onboarding.title || language.onboarding}
        aria-label={onboarding.title || language.onboarding}
        onclick={onclick}
        onkeydown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onclick();
            }
        }}
    />
{:else}
    <button
        class="risunest-cta bg-blue-500 text-white px-4 py-2 rounded-full shadow-lg flex items-center gap-2 hover:bg-blue-600 transition-colors"
        title={onboarding.title || language.onboarding}
        aria-label={onboarding.title || language.onboarding}
        onclick={onclick}
    >
        <CompassIcon size={20} />
    </button>
{/if}
