<script lang="ts">
    import { onMount } from 'svelte'
    import { language } from 'src/lang'

    let { loading }: { loading: boolean } = $props()
    const copy = $derived(language.risuNest.pluginStartup)

    // The activity listener sees the wake key first. Keep it away from document shortcuts.
    onMount(() => {
        function consume(event: KeyboardEvent) {
            event.preventDefault()
            event.stopImmediatePropagation()
        }
        window.addEventListener('keydown', consume, true)
        return () => window.removeEventListener('keydown', consume, true)
    })
</script>

<div class="fixed inset-0 z-[10000] grid touch-none select-none place-items-center bg-bgcolor/75 p-6 text-center text-textcolor backdrop-blur-[2px]"
    role="status" aria-live="polite" data-plugin-idle-screen>
    {#if loading}
        <p class="text-lg font-medium">{copy.reloading}</p>
    {:else}
        <div class="max-w-md break-keep">
            <p class="mb-3 text-xl font-semibold">{copy.idleTitle}</p>
            <p class="text-base leading-relaxed">{copy.idleBody}</p>
        </div>
    {/if}
</div>
