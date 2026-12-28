<script lang="ts">
    import { flushSync, onMount, untrack } from 'svelte'

    let { message, idx, onDisplaySettled }: { message: string; idx: number; onDisplaySettled?: () => void } = $props()

    // A message names its height. One higher than 300 px is shown some time after its row is there, as one with a picture is.
    // `300+400` is shown at once and grows by 400 px later.
    const [first, later = 0] = $derived(message.split('+').map(Number))
    let shown = $state(untrack(() => first <= 300))
    let grown = $state(false)
    const show = () => {
        flushSync(() => { shown = true })
        onDisplaySettled?.()
    }
    onMount(() => {
        const timers = [setTimeout(show, shown ? 0 : 100), setTimeout(() => { grown = true }, 200)]
        return () => timers.forEach(clearTimeout)
    })
</script>

{#if shown}<div data-message={idx} data-growing={later && !grown ? '' : undefined} style:height="{first + (grown ? later : 0)}px">{message}</div>{/if}
