<script lang="ts">
    import { CheckIcon, CopyIcon } from '@lucide/svelte'
    import { onDestroy } from 'svelte'
    import { language } from 'src/lang'

    let { value, label, showLabel = false }: { value: string, label?: string, showLabel?: boolean } = $props()
    let status = $state<'copied' | 'error' | null>(null)
    let timer: ReturnType<typeof setTimeout>
    onDestroy(() => clearTimeout(timer))
    async function copy() {
        try {
            await navigator.clipboard.writeText(value)
            status = 'copied'
        } catch {
            status = 'error'
        }
        clearTimeout(timer)
        timer = setTimeout(() => { status = null }, 1600)
    }
</script>

<button type="button" class="inline-flex shrink-0 items-center gap-1.5 rounded-md p-1.5 text-xs text-subtext hover:bg-selected hover:text-textcolor"
    onclick={copy} aria-label={label ?? language.copy} title={label ?? language.copy}>
    {#if status === 'copied'}<CheckIcon size={15} />{:else}<CopyIcon size={15} />{/if}
    {#if showLabel}<span class="hidden sm:inline">{label}</span>{/if}
    <span aria-live="polite" class:sr-only={status !== 'error'}>{status === 'copied' ? language.clipboardSuccess : status === 'error' ? language.error : ''}</span>
</button>
