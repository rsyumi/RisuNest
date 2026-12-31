<script lang="ts">
    import { BookOpenIcon, BracesIcon } from '@lucide/svelte'
    import { tick } from 'svelte'
    import { language } from 'src/lang'
    import type { GenerationRequest } from 'src/ts/network/generationRequests'
    import { parseRequest, requestJson } from 'src/ts/network/requestMessages'
    import InspectorCopy from './InspectorCopy.svelte'

    let { requests, unsupported }: { requests: GenerationRequest[], unsupported: boolean } = $props()
    let picked = $state<number>()
    const requestIndex = $derived(picked ?? requests.length - 1)
    let selected = $state(0)
    let json = $state(false)
    let responseOpen = $state(false)
    let scroller: HTMLElement = $state()
    let navigation: HTMLElement = $state()
    const t = $derived(language.dialogs.inspector)
    const current = $derived(requests[requestIndex])
    const native = $derived(current?.native?.deref())
    const parsed = $derived(parseRequest(current?.body ?? ''))
    const messages = $derived(parsed.messages)
    const showJson = $derived(json || !messages.length)
    const lines = $derived(requestJson(parsed.root, messages, current?.body ?? ''))
    const preview = $derived(messages.map(message => message.text.slice(0, 100).replace(/\s+/g, ' ').trim()))
    const canJump = $derived(messages.length > 0 && (!showJson || lines.length > 1))
    const copy = $derived(showJson ? current?.body : messages.map(m => m.role + '\n' + m.text).join('\n\n'))

    let anchors: HTMLElement[] = []
    let jumpedTo: number | undefined

    $effect(() => {
        // Anchors are in document order, which can differ from message order in JSON.
        const selector = showJson ? 'code [data-anchor]' : 'article[data-anchor]'
        anchors = canJump && current && scroller ? [...scroller.querySelectorAll<HTMLElement>(selector)] : []
        jumpedTo = undefined
    })

    function followScroll() {
        if (!scroller) return
        const top = scroller.scrollTop
        if (top === jumpedTo || !anchors.length) return
        jumpedTo = undefined
        let low = 0
        let high = anchors.length
        while (low < high) {
            const mid = (low + high) >>> 1
            if (anchors[mid].offsetTop <= top + 1) low = mid + 1
            else high = mid
        }
        const index = Number(anchors[Math.max(0, low - 1)].dataset.anchor)
        if (index !== selected) {
            selected = index
            navigation?.querySelectorAll('button')[index]?.scrollIntoView({ block: 'nearest' })
        }
    }

    function jump(index: number) {
        selected = index
        const target = anchors.find(node => Number(node.dataset.anchor) === index)
        if (!target || !scroller) return
        scroller.scrollTop = target.offsetTop
        // Near the end, the browser may have clamped the scroll before the chosen message.
        jumpedTo = scroller.scrollTop
    }

    async function switchMode(next: boolean) {
        if (json === next) return
        followScroll()
        const index = selected
        json = next
        await tick()
        jump(index)
    }

    function responseText(response: string) {
        try {
            return JSON.stringify(JSON.parse(response), null, 2)
        } catch {
            return response
        }
    }

    function roleColor(role: string) {
        if (role === 'system' || role === 'developer') return 'system'
        if (role === 'assistant' || role === 'model') return 'assistant'
        if (role === 'user') return 'user'
        return 'text-subtext'
    }
</script>

{#if !current}
    <div class="m-auto max-w-md p-5 text-center leading-6">
        {#if unsupported}
            {t.unsupported}
        {:else}
            {language.errors.requestLogRemoved}
            <p class="mt-2 text-subtext">{language.errors.requestLogRemovedDesc}</p>
        {/if}
    </div>
{:else}
    <div class="flex shrink-0 flex-wrap items-center gap-2 border-b border-darkborderc px-2 py-2 sm:px-5">
        {#if requests.length > 1}
            <select aria-label={t.request} class="min-w-0 flex-1 truncate rounded-md border border-darkborderc bg-darkbg p-2 text-xs sm:max-w-64"
                value={requestIndex} onchange={event => {
                    picked = Number(event.currentTarget.value)
                    selected = 0
                    responseOpen = false
                    if (navigation) navigation.scrollTop = 0
                    if (scroller) scroller.scrollTop = 0
                }}>
                {#each requests as request, i}
                    <option value={i}>{t.request} {i + 1} / {requests.length} {request.modelId ?? request.format ?? ''}</option>
                {/each}
            </select>
        {:else if current.format}
            <span class="max-w-[32%] truncate text-xs text-subtext">{current.format}</span>
        {/if}
        {#if messages.length}
            <div class="flex shrink-0 rounded-lg bg-bgcolor p-1 text-xs">
                <button class="mode" aria-pressed={!json} onclick={() => switchMode(false)}><BookOpenIcon size={15} class="hidden sm:block" />{t.read}</button>
                <button class="mode" aria-pressed={json} onclick={() => switchMode(true)}><BracesIcon size={15} class="hidden sm:block" />JSON</button>
            </div>
            {#if canJump}
                <select aria-label={t.message} class="min-w-0 flex-[1_1_72%] truncate rounded-md border border-darkborderc bg-darkbg p-2 text-xs md:hidden"
                    value={selected} onchange={event => jump(Number(event.currentTarget.value))}>
                    {#each messages as message, i}
                        <option value={i}>{i + 1} {message.role} · {preview[i]}</option>
                    {/each}
                </select>
            {/if}
        {:else if current.body}
            <span class="text-subtext">{current.truncated ? t.incomplete : language.dialogs.body}</span>
        {/if}
        {#if current.body}<div class="ml-auto"><InspectorCopy value={copy} label={t.copyAll} showLabel /></div>{/if}
    </div>
    <div class="flex min-h-0 flex-1">
        {#if canJump}
            <nav bind:this={navigation} class="hidden w-60 shrink-0 overflow-y-auto border-r border-darkborderc bg-bgcolor px-2 pb-4 md:block">
                <div class="px-3 py-4 font-medium">{t.message} <span class="text-xs text-subtext">{messages.length}</span></div>
                {#each messages as message, i}
                    <button class="mb-1 flex w-full gap-2 rounded-lg px-2 py-2.5 text-left text-xs hover:bg-selected" class:bg-selected={selected === i}
                        aria-current={selected === i} onclick={() => jump(i)}>
                        <span class="font-mono text-subtext">{String(i + 1).padStart(2, '0')}</span>
                        <span class="min-w-0">
                            <span class={'block truncate font-mono ' + roleColor(message.role)}>{message.role}</span>
                            <span class="mt-1 block truncate text-subtext">{preview[i]}</span>
                        </span>
                    </button>
                {/each}
            </nav>
        {/if}
        <div bind:this={scroller} onscroll={followScroll} class="relative min-w-0 flex-1 overflow-y-auto [overflow-wrap:anywhere]">
            {#if !current.body && current.truncated}
                <p class="flex h-full items-center justify-center p-4 text-center">{t.tooLarge}</p>
            {:else if showJson}
                <code class="block py-3 text-[13px] leading-6">
                    {#each lines as line, i}
                        {@const field = line.text.match(/^(\s*"(?:[^"\\]|\\.)+": )/)}
                        <span class="flex pr-3" class:bg-selected={line.message === selected}
                            data-anchor={line.message !== lines[i - 1]?.message ? line.message : undefined}>
                            <span class="w-10 shrink-0 select-none pr-2 text-right text-xs leading-6 text-subtext sm:w-14">{i + 1}</span>
                            <span class="min-w-0 whitespace-pre-wrap">{#if field}<span class="user">{field[0]}</span><span class:assistant={line.text[field[0].length] === '"'}>{line.text.slice(field[0].length)}</span>{:else}{line.text}{/if}</span>
                        </span>
                    {/each}
                </code>
            {:else}
                {#each messages as message, i}
                    <article data-anchor={i} class="mx-4 border-b border-darkborderc py-5 sm:mx-9">
                        <div class="mb-2 flex items-center gap-2 font-mono text-[13px]">
                            <span class={roleColor(message.role)}>{message.role}</span>
                            <span class="mr-auto text-xs text-subtext">#{i + 1}</span>
                            <InspectorCopy value={message.text} label={language.copy + ' #' + (i + 1)} />
                        </div>
                        <div class="whitespace-pre-wrap leading-7">{message.text}</div>
                    </article>
                {/each}
            {/if}
            {#if native}
                {#key current}
                    <details class="m-4 text-xs text-subtext sm:mx-9" bind:open={responseOpen}>
                        <summary class="cursor-pointer py-2">URL · {language.dialogs.response}</summary>
                        <code class="block py-2">{native.url.replace(/\?.*$/, '?…')}</code>
                        {#if responseOpen}<code class="block whitespace-pre-wrap text-textcolor">{responseText(native.response)}</code>{/if}
                    </details>
                {/key}
            {/if}
        </div>
    </div>
{/if}

<style>
    code, code span { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
    .user { color: color-mix(in srgb, var(--color-blue-500) 60%, var(--color-textcolor)); }
    :is(nav, article) :global(.system) { color: color-mix(in srgb, var(--color-violet-500) 60%, var(--color-textcolor)); }
    .assistant { color: color-mix(in srgb, var(--color-teal-500) 55%, var(--color-textcolor)); }
    .mode { display: flex; align-items: center; gap: .4rem; border-radius: .375rem; padding: .5rem .65rem; color: var(--color-subtext); }
    .mode[aria-pressed="true"] { background-color: var(--color-darkbg); color: var(--color-textcolor); font-weight: 600; box-shadow: 0 1px 4px #0002; }
</style>
