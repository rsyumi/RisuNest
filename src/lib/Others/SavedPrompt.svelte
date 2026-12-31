<script lang="ts">
    import { CheckIcon, ChevronDownIcon } from '@lucide/svelte'
    import { language } from 'src/lang'
    import type { MessagePresetInfo } from 'src/ts/storage/database.svelte'
    import InspectorCopy from './InspectorCopy.svelte'

    let { preset }: { preset: MessagePresetInfo } = $props()
    let showText = $state(false)
    let byName = $state(false)
    const t = $derived(language.dialogs.inspector)
    const toggles = $derived(preset.promptToggles ?? [])
    const sorted = $derived(byName ? [...toggles].sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true })) : toggles)
    const enabled = $derived(sorted.filter(toggle => toggle.value === 'ON'))
    const values = $derived(sorted.filter(toggle => toggle.value !== 'ON'))
    const text = $derived(showText || !toggles.length)
</script>

<div class="flex min-h-14 shrink-0 flex-wrap items-center gap-3 border-b border-darkborderc px-3 sm:px-8">
    {#if toggles.length && preset.promptText?.length}
        <button class="self-stretch border-b-2 py-2" class:border-transparent={text} aria-pressed={!text} onclick={() => showText = false}>{language.dialogs.toggles} {toggles.length}</button>
        <button class="self-stretch border-b-2 py-2" class:border-transparent={!text} aria-pressed={text} onclick={() => showText = true}>{language.dialogs.promptText}</button>
    {:else}
        <span>{text ? language.dialogs.promptText : language.dialogs.toggles + ' ' + toggles.length}</span>
    {/if}
    {#if !text}
        <select class="my-1 ml-auto max-w-full rounded-md border border-darkborderc bg-darkbg p-2 text-xs" aria-label={language.dialogs.toggles} bind:value={byName}>
            <option value={false}>{t.savedOrder}</option>
            <option value={true}>{t.nameOrder}</option>
        </select>
    {/if}
</div>
{#key text}
    <div class="min-h-0 flex-1 overflow-y-auto px-4 [overflow-wrap:anywhere] sm:px-8">
        {#if text}
            {#each preset.promptText ?? [] as block, i}
                <article class="border-b border-darkborderc py-5 last:border-0">
                    <div class="mb-2 flex items-center justify-between font-mono text-sm text-subtext">{block.role} #{i + 1}<InspectorCopy value={block.content} /></div>
                    <div class="whitespace-pre-wrap leading-7">{block.content}</div>
                </article>
            {/each}
        {:else}
            {#each [values, enabled] as group, i}
                {#if group.length}
                    <details open class="group border-b border-darkborderc py-5 last:border-0">
                        <summary class="flex cursor-pointer list-none items-center gap-2 font-medium">
                            <ChevronDownIcon size={15} class="-rotate-90 group-open:rotate-0" />
                            {i ? t.enabled : t.values}<span class="text-xs text-subtext">{group.length}</span>
                        </summary>
                        {#if i === 0}
                            <dl class="mt-3 grid grid-cols-1 gap-x-8 sm:grid-cols-2 lg:grid-cols-3">
                                {#each group as pair}
                                    <div class="flex items-start justify-between gap-3 border-b border-darkborderc/60 py-2.5">
                                        <dt class="text-subtext">{pair.key}</dt>
                                        <dd class="whitespace-pre-wrap text-right font-medium">{pair.value}</dd>
                                    </div>
                                {/each}
                            </dl>
                        {:else}
                            <ul class="mt-5 grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
                                {#each group as pair}
                                    <li class="flex items-start gap-2"><CheckIcon size={16} class="mt-0.5 shrink-0 text-teal-500" />{pair.key}</li>
                                {/each}
                            </ul>
                        {/if}
                    </details>
                {/if}
            {/each}
        {/if}
    </div>
{/key}
