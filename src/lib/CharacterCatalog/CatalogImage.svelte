<script lang="ts">
    import UserIcon from '@lucide/svelte/icons/user'
    import { getCharImage } from 'src/ts/characters'
    import { observeNearViewport } from 'src/ts/ui/observeNearViewport'
    import type { RepresentativeImageList } from 'src/ts/ui/representativeImagePriority'

    interface Props {
        image: string
        imagePriority?: RepresentativeImageList
        class?: string
    }

    let { image, imagePriority, class: className = '' }: Props = $props()

    let element: HTMLSpanElement | undefined = $state()
    let near = $state(false)
    let source = $state<string | null>(null)

    $effect(() => {
        if (element && imagePriority) return imagePriority.observe(element, image)
    })
    $effect(() => {
        if (!element || near || !image) return
        return observeNearViewport(element, () => { near = true })
    })
    $effect(() => {
        if (!near || !image) {
            source = null
            return
        }
        let current = true
        getCharImage(image, 'plain').then(value => { if (current) source = value || null }, () => { if (current) source = null })
        return () => { current = false }
    })
</script>

<span bind:this={element} class="catalog-image {className}">
    {#if source}
        <img src={source} alt="" draggable="false" loading="lazy" decoding="async" />
    {:else}
        <UserIcon class="catalog-image-placeholder" />
    {/if}
</span>

<style>
    .catalog-image {
        display: grid;
        place-items: center;
        overflow: hidden;
        background: var(--risu-theme-darkbutton);
        color: var(--risu-theme-textcolor2);
    }
    .catalog-image img {
        width: 100%;
        height: 100%;
        object-fit: cover;
        object-position: top;
        -webkit-user-drag: none;
        pointer-events: none;
    }
    .catalog-image :global(.catalog-image-placeholder) {
        width: 42%;
        height: 42%;
    }
</style>
