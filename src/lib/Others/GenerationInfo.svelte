<script lang="ts">
    import { ArrowLeftIcon, ChevronDownIcon, ExpandIcon, FileTextIcon, XIcon } from '@lucide/svelte'
    import { language } from 'src/lang'
    import type { AlertGenerationInfoStoreData } from 'src/ts/alert'
    import { aiLawApplies } from 'src/ts/globalApi.svelte'
    import { tokenize } from 'src/ts/tokenizer'
    import { modalNavigation } from 'src/ts/ui/modalNavigation'
    import { tick } from 'svelte'
    import { requestsForGeneration } from 'src/ts/network/generationRequests'
    import type { PromptTokenSource } from 'src/ts/storage/database.svelte'
    import InspectorCopy from './InspectorCopy.svelte'
    import GenerationRequestLog from './GenerationRequestLog.svelte'
    import SavedPrompt from './SavedPrompt.svelte'

    let { info, onclose }: { info: AlertGenerationInfoStoreData, onclose: () => void } = $props()
    let page = $state<'summary' | 'log' | 'prompt'>('summary')
    let timingOpen = $state(false)
    let breakdownOpen = $state(false)
    const t = $derived(language.dialogs.inspector)
    const gen = $derived(info.genInfo)
    const message = $derived(info.message)
    const preset = $derived(message.promptInfo)
    const toggles = $derived((preset?.promptToggles ?? []).filter(toggle => typeof toggle?.value === 'string' && toggle.value.trim()))
    const plugin = $derived(gen.pluginProvider)
    const model = $derived(plugin?.name || gen.model?.replace(/^pluginmodel:::/, ''))
    const stages = $derived([gen.stageTiming?.stage1, gen.stageTiming?.stage2, gen.stageTiming?.stage3, gen.stageTiming?.stage4])
    const total = $derived(stages.reduce<number>((sum, value) => sum + (value ?? 0), 0))
    const estimated = $derived(gen.inputTokens != null && gen.outputTokens != null ? gen.inputTokens + gen.outputTokens : undefined)
    const breakdown = $derived({
        prompt: language.prompt,
        description: language.formating.description,
        persona: language.formating.personaPrompt,
        lorebook: language.formating.lorebook,
        authorNote: language.formating.authorNote,
        memory: language.formating.memory,
        chat: language.Chat,
        postEverything: language.formating.postEverything,
        other: language.tokenBreakdownOther,
    } satisfies Record<PromptTokenSource, string>)
    const sources = $derived(Object.keys(breakdown) as PromptTokenSource[])
    const bytes = $derived(new TextEncoder().encode(JSON.stringify(message)).byteLength)
    const tokens = $derived(tokenize(message.data))
    let logButton = $state<HTMLButtonElement>()
    let promptButton = $state<HTMLButtonElement>()

    function backToSummary() {
        if (page === 'summary') return false
        const previous = page
        page = 'summary'
        void tick().then(() => (previous === 'log' ? logButton : promptButton)?.focus())
        return true
    }

    function seconds(ms: number) {
        return (Math.round(ms / 100) / 10).toFixed(1) + t.seconds
    }
</script>

{#snippet modelName()}
    <span>{model}</span>
    {#if plugin?.plugin}<span class="text-xs text-subtext"> · {plugin.plugin}</span>{/if}
    {#if plugin?.modelId}<span class="block text-xs text-subtext" class:truncate={page === 'log'} title={plugin.modelId}>{plugin.modelId}</span>{/if}
{/snippet}

{#snippet idRow(label: string, id?: string)}
    {#if id}
        <dt>{label}</dt>
        <dd class="flex items-center justify-end gap-1">
            <code class="text-xs" title={id}>{id.length > 17 ? id.slice(0, 8) + '…' + id.slice(-4) : id}</code>
            <InspectorCopy value={id} label={label + ' · ' + language.copy} />
        </dd>
    {/if}
{/snippet}

<div class="absolute inset-0 z-modal flex items-center justify-center bg-black/50">
    <div role="dialog" aria-modal="true" aria-label={t.title}
        use:modalNavigation={{ alertType: 'requestdata', close: onclose, backWithinAlert: backToSummary }}
        class={'risunest-ui risunest-dialog flex min-h-0 min-w-0 flex-col overflow-hidden border border-darkborderc bg-darkbg text-sm text-textcolor shadow-xl ' +
            (page === 'summary' ? 'max-h-[96%] w-[calc(100%-1rem)] max-w-[29.25rem] rounded-2xl' : 'risunest-dialog-full h-full w-full max-md:rounded-none! max-md:border-0! md:h-[95%] md:w-[96%] md:rounded-2xl')}>
        <header class="flex min-h-14 shrink-0 items-center gap-2 border-b border-darkborderc px-3 sm:px-5">
            {#if page !== 'summary'}
                <button class="flex shrink-0 items-center gap-1 rounded p-1 text-xs text-subtext hover:bg-selected" aria-label={t.title} onclick={backToSummary}>
                    <ArrowLeftIcon size={16} /><span class="hidden sm:inline">{t.title}</span>
                </button>
                <span class="mx-1 hidden h-4 border-l border-darkborderc sm:block"></span>
            {/if}
            <h2 class="shrink-0 font-semibold sm:text-base">{page === 'summary' ? t.title : page === 'prompt' ? language.prompt : t.log}</h2>
            <span class="text-xs text-subtext">#{info.idx}</span>
            <div class="ml-auto min-w-0 flex-1 truncate text-right text-xs">
                {#if page === 'log'}{@render modelName()}{:else if page === 'prompt'}{preset?.promptName ?? ''}{/if}
            </div>
            <button class="shrink-0 rounded-md p-1.5 text-subtext hover:bg-selected" aria-label={language.close} onclick={onclose}><XIcon size={18} /></button>
        </header>
        {#if page === 'summary'}
            <div class="min-h-0 overflow-y-auto px-4 sm:px-5">
                {#if aiLawApplies()}<p class="pt-3">{language.generatedByAIDisclaimer}</p>{/if}
                <dl>
                    {#if model}<dt>{language.model}</dt><dd>{@render modelName()}</dd>{/if}
                    {#if preset?.promptName || toggles.length}
                        <dt>{language.dialogs.preset}</dt>
                        <dd>{preset?.promptName ?? ''}{#if toggles.length}<span class="text-xs text-subtext">{preset?.promptName ? ' · ' : ''}{language.dialogs.toggles} {toggles.length}</span>{/if}</dd>
                    {/if}
                    {#if message.time}
                        <dt>{t.created}</dt><dd>{new Date(message.time).toLocaleString()}</dd>
                    {/if}
                    {#if gen.stageTiming && stages.some(value => value != null)}
                        <dt>{language.dialogs.timing}</dt>
                        <dd><button class="inline-flex items-center gap-1" aria-label={language.dialogs.timing} aria-expanded={timingOpen} onclick={() => timingOpen = !timingOpen}>
                            {seconds(total)}<ChevronDownIcon size={15} class={timingOpen ? 'rotate-180' : ''} />
                        </button></dd>
                        {#if timingOpen}
                            <dd class="col-span-2 flex flex-wrap justify-between gap-1 rounded-lg bg-bgcolor p-2">
                                {#each stages as ms, i}
                                    {#if ms != null}
                                        {@const hint = [t.first, t.second, t.third, t.fourth][i]}
                                        {@const label = [t.prepare, t.memory, t.response, t.postProcess][i]}
                                        <button class="group relative flex flex-1 flex-col items-center rounded px-1 py-1 text-xs hover:bg-selected focus:bg-selected"
                                            aria-label={t.stage.replace('{0}', String(i + 1)) + ' ' + label + ' ' + seconds(ms) + ' ' + hint} onclick={event => event.currentTarget.focus()}>
                                            <span class="text-subtext underline decoration-dotted underline-offset-4">{label}</span>
                                            <span class="mt-1">{seconds(ms)}</span>
                                            <span role="tooltip" class={'absolute bottom-full z-10 hidden w-36 rounded-md border border-darkborderc bg-darkbg p-2 text-left text-textcolor shadow-md group-hover:block group-focus:block ' + (i < 2 ? 'left-0' : 'right-0')}>{hint}</span>
                                        </button>
                                    {/if}
                                {/each}
                            </dd>
                        {/if}
                    {/if}
                </dl>
                <div class="border-y border-darkborderc py-4 tabular-nums">
                    <div class="flex items-center justify-between gap-1 font-medium">
                        <span>{t.estimate}</span>
                        <span>{estimated?.toLocaleString() ?? '?'} <span class="text-subtext" title={language.maxContextSize}>/ {gen.maxContext?.toLocaleString() ?? '?'}</span></span>
                    </div>
                    {#if gen.maxContext && estimated != null}
                        <div class="mt-3 flex h-2 overflow-hidden rounded-full bg-selected">
                            <div class="shrink-0 bg-blue-500" style:width={(gen.inputTokens ?? 0) / gen.maxContext * 100 + '%'}></div>
                            <div class="shrink-0 bg-teal-500" style:width={(gen.outputTokens ?? 0) / gen.maxContext * 100 + '%'}></div>
                        </div>
                    {/if}
                    <div class="mt-2 flex flex-wrap items-center gap-x-5 gap-y-1 text-xs">
                        {#snippet input()}
                            <span class="h-2 w-2 rounded-full bg-blue-500"></span>
                            <span class="text-subtext">{language.inputTokens}</span>{gen.inputTokens?.toLocaleString() ?? '?'}
                        {/snippet}
                        {#if gen.tokenBreakdown}
                            <button class="flex items-center gap-1.5" aria-expanded={breakdownOpen} onclick={() => breakdownOpen = !breakdownOpen}>
                                {@render input()}<ChevronDownIcon size={14} class={breakdownOpen ? 'rotate-180' : ''} />
                            </button>
                        {:else}
                            <span class="flex items-center gap-1.5">{@render input()}</span>
                        {/if}
                        <span class="flex items-center gap-1.5"><span class="h-2 w-2 rounded-full bg-teal-500"></span><span class="text-subtext">{language.outputTokens}</span>{gen.outputTokens?.toLocaleString() ?? '?'}</span>
                    </div>
                    {#if breakdownOpen && gen.tokenBreakdown}
                        <dl class="px-2 text-xs">
                            {#each sources as source}
                                {#if gen.tokenBreakdown[source]}
                                    <dt>{breakdown[source]}</dt><dd>{gen.tokenBreakdown[source]?.toLocaleString()} {language.tokens}</dd>
                                {/if}
                            {/each}
                        </dl>
                    {/if}
                    <p class="mt-2 text-xs text-subtext">{language.tokenWarning}</p>
                </div>
                <dl>
                    {#if info.speaker || message.saying}<dt>{language.dialogs.speaker}</dt><dd title={message.saying}>{info.speaker || message.saying}</dd>{/if}
                    <dt>{t.message}</dt>
                    <dd>{#await tokens}{language.loading}{:then count}{count.toLocaleString()} {language.tokens}{:catch}{language.error}{/await}
                        <span class="text-xs text-subtext"> · {bytes.toLocaleString()} B</span>
                    </dd>
                    {@render idRow(t.messageId, message.chatId)}
                    {@render idRow(language.dialogs.generationId, gen.generationId)}
                </dl>
            </div>
            <footer class="flex shrink-0 gap-2 border-t border-darkborderc p-3 sm:px-5 sm:py-4">
                {#if preset?.promptText?.length || toggles.length}
                    <button bind:this={promptButton} class="flex min-h-11 flex-[2] items-center justify-center gap-2 rounded-lg border border-darkborderc bg-bgcolor px-2 hover:bg-selected" onclick={() => page = 'prompt'}>
                        <FileTextIcon size={16} />{language.prompt}
                    </button>
                {/if}
                <button bind:this={logButton} class="flex min-h-11 flex-[3] items-center justify-center gap-2 rounded-lg bg-primary-600 px-2 font-medium text-white hover:bg-primary-700" onclick={() => page = 'log'}>
                    <ExpandIcon size={16} />{t.open}
                </button>
            </footer>
        {:else if page === 'prompt' && preset}
            <SavedPrompt preset={{ ...preset, promptToggles: toggles }} />
        {:else}
            <GenerationRequestLog requests={requestsForGeneration(gen.generationId)} unsupported={plugin?.reportsRequests === false} />
        {/if}
    </div>
</div>

<style>
    dl { display: grid; grid-template-columns: minmax(0, auto) minmax(0, 1fr); align-items: center; gap: .75rem; padding-block: 1rem; overflow-wrap: anywhere; }
    dt { color: var(--color-subtext); font-size: .8rem; }
    dd { text-align: right; }
</style>
