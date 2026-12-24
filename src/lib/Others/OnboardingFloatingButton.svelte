<script lang="ts">
    import { CompassIcon } from "@lucide/svelte";
    import { onDestroy, tick, untrack } from "svelte";
    import { language } from "src/lang";
    import { ReloadGUIPointer } from "src/ts/stores.svelte";
    import type { character, CharacterOnboarding } from "src/ts/storage/database.svelte";
    import { parseOnboardingHTML } from "src/ts/parser/parser.svelte";
    import { DeferredInlayMarkerRegistry, mountDeferredInlaySources } from "src/ts/process/files/inlayRenderSource";

    interface Props {
        char: character;
        onboarding: CharacterOnboarding;
        onclick: () => void;
    }

    let { char, onboarding, onclick }: Props = $props();

    const customHTML = $derived(onboarding.floatingButtonHTML?.trim() ?? '');
    const currentChat = $derived(char?.chats?.[char.chatPage]);
    const stateFingerprint = $derived(
        `${$ReloadGUIPointer}:${currentChat?.onboardingDone ? '1' : '0'}:${JSON.stringify(currentChat?.scriptstate ?? {})}`
    );

    let renderedHTML = $state('');
    let renderEpoch = $state(0);
    let htmlContainer: HTMLDivElement | undefined = $state();
    let renderSeq = 0;
    let renderRegistry: DeferredInlayMarkerRegistry | null = null;
    let releaseInlays = () => {};

    $effect(() => {
        const html = customHTML;
        const targetChar = char;
        void stateFingerprint;
        if (!html || !targetChar) {
            renderSeq += 1;
            releaseRender();
            renderedHTML = '';
            return;
        }
        untrack(() => {
            void renderButton(html, targetChar);
        });
    });

    onDestroy(() => {
        renderSeq += 1;
        releaseRender();
    });

    function releaseRender() {
        releaseInlays();
        releaseInlays = () => {};
        renderRegistry?.clear();
        renderRegistry = null;
    }

    async function renderButton(html: string, targetChar: character) {
        const seq = ++renderSeq;
        const registry = new DeferredInlayMarkerRegistry();
        let nextHTML: string;
        try {
            nextHTML = await parseOnboardingHTML(html, targetChar, registry);
        } catch (error) {
            registry.clear();
            if (seq === renderSeq) {
                console.error('Onboarding button render failed', error);
            }
            return;
        }
        if (seq !== renderSeq) {
            registry.clear();
            return;
        }
        releaseRender();
        renderRegistry = registry;
        renderedHTML = nextHTML;
        renderEpoch += 1;
        await tick();
        if (seq !== renderSeq || !htmlContainer) {
            return;
        }
        releaseInlays = mountDeferredInlaySources(htmlContainer, registry);
    }
</script>

{#if customHTML}
    <div
        class="chattext max-w-[260px] max-h-[160px] overflow-hidden cursor-pointer"
        role="button"
        tabindex="0"
        bind:this={htmlContainer}
        title={onboarding.title || language.onboarding}
        aria-label={onboarding.title || language.onboarding}
        onclick={onclick}
        onkeydown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onclick();
            }
        }}
    >
        {#key renderEpoch}
            {@html renderedHTML}
        {/key}
    </div>
{:else}
    <button
        class="bg-blue-500 text-white px-4 py-2 rounded-full shadow-lg flex items-center gap-2 hover:bg-blue-600 transition-colors"
        title={onboarding.title || language.onboarding}
        aria-label={onboarding.title || language.onboarding}
        onclick={onclick}
    >
        <CompassIcon size={20} />
    </button>
{/if}
