<script lang="ts">
    import { language } from "src/lang";
    import Help from "src/lib/Others/Help.svelte";
    import Accordion from "src/lib/UI/Accordion.svelte";
    import NumberInput from "src/lib/UI/GUI/NumberInput.svelte";
    import { prepareHypaV3RatioEstimate, type HypaV3RatioEstimate } from "src/ts/process/promptOverhead";
    import { presetEditorDBState as DBState } from "src/ts/storage/presetEditor.svelte";
    import { selectedCharID } from "src/ts/stores.svelte";

    // Counting a long prompt takes too long to repeat for every key pressed.
    const SETTLE_MS = 300;

    let counted = $state.raw<{ target: unknown[], result: HypaV3RatioEstimate | null }>();
    const character = $derived(DBState.db.characters?.[$selectedCharID]);
    const target = $derived.by(() => {
        const chat = character?.chats?.[character.chatPage];
        return chat && [
            character.chaId,
            chat.id,
            DBState.db.botPresets?.[DBState.db.botPresetsId]?.id,
            DBState.db.hypaV3Presets[DBState.db.hypaV3PresetId],
        ];
    });
    // A count belongs to the character, chat and presets it was made for; null is a count that failed.
    const estimate = $derived(target && counted?.target.every((value, index) => value === target[index]) ? counted.result : undefined);

    $effect(() => {
        const countedTarget = target;
        if (!countedTarget) return;
        const controller = new AbortController();
        const fail = (error: unknown) => {
            if (controller.signal.aborted) return;
            console.error(error);
            counted = { target: countedTarget, result: null };
        };
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const count = prepareHypaV3RatioEstimate(DBState.db, character);
            timer = setTimeout(() => {
                count(controller.signal).then((result) => {
                    if (!controller.signal.aborted) counted = { target: countedTarget, result };
                }, fail);
            }, SETTLE_MS);
        } catch (error) {
            fail(error);
        }
        return () => {
            clearTimeout(timer);
            controller.abort();
        };
    });

    function usage(tokens: number): string {
        const maxContext = DBState.db.maxContext;
        return maxContext > 0 ? `${tokens} (${(tokens / maxContext * 100).toFixed(1)}%)` : `${tokens}`;
    }
</script>

{#if !target}
<span class="mb-4 text-textcolor2 text-sm">{language.hypaV3Settings.maxMemoryTokensRatioNoCharacter}</span>
{:else if estimate === null}
<span class="mb-4 text-red-400">{language.hypaV3Settings.maxMemoryTokensRatioError}</span>
{:else}
<span class="text-textcolor">{language.hypaV3Settings.maxMemoryTokensRatioLabel} <Help key="hypaV3MaxMemoryTokensRatio"/></span>
<NumberInput disabled size="sm" value={estimate && parseFloat(estimate.maxMemoryRatio.toFixed(2))} />
<Accordion name={language.hypaV3Settings.overheadBreakdownLabel} styled>
    {#if estimate}
    <div class="grid min-w-0 grid-cols-2 gap-y-1 gap-x-4 text-textcolor2 text-sm">
        {#each estimate.items.filter((item) => item.tokens > 0) as item (item.key)}
            <span class="min-w-0 wrap-break-word">{language.hypaV3Settings.overheadItems[item.key]}</span>
            <span class="min-w-0 justify-self-end text-right wrap-break-word">{usage(item.tokens)}</span>
        {/each}
        <span class="min-w-0 font-bold wrap-break-word">{language.hypaV3Settings.overheadTotalLabel}</span>
        <span class="min-w-0 font-bold justify-self-end text-right wrap-break-word">{usage(estimate.total)}</span>
    </div>
    {/if}
</Accordion>
<div class="mb-4"></div>
{/if}
