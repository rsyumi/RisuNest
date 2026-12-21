<script lang="ts">
    import { getCharImage } from 'src/ts/characters'
    import { folderFillImage, type FolderAppearance } from 'src/ts/gui/folderAppearance'
    import { observeNearViewport } from 'src/ts/ui/observeNearViewport'
    import FolderIconFace from '../SideBars/FolderIconFace.svelte'

    interface Props {
        appearance: FolderAppearance
        /** The uploaded folder image, shown when the icon type is image. */
        image?: string | null
        /** Width of the face in px; the sidebar's 56 px face is scaled to it. */
        size: number
        open?: boolean
        /** Only the colour, for a small mark. */
        plain?: boolean
        class?: string
    }

    let { appearance, image, size, open = false, plain = false, class: className = '' }: Props = $props()

    const presets: Record<string, string> = {
        red: 'bg-red-700/50', yellow: 'bg-yellow-700/50', green: 'bg-green-700/50', blue: 'bg-blue-700/50',
        indigo: 'bg-indigo-700/50', purple: 'bg-purple-700/50', pink: 'bg-pink-700/50',
    }
    const reference = $derived(!plain && appearance.iconType === 'image' ? image ?? '' : '')
    let element: HTMLSpanElement | undefined = $state()
    let near = $state(false)
    let source = $state('')

    $effect(() => {
        if (!element || near || !reference) return
        return observeNearViewport(element, () => { near = true })
    })
    $effect(() => {
        if (!near || !reference) {
            source = ''
            return
        }
        let current = true
        getCharImage(reference, 'plain').then(value => { if (current) source = value || '' }, () => { if (current) source = '' })
        return () => { current = false }
    })
</script>

<span
    bind:this={element}
    class="catalog-folder-face {presets[appearance.preset] ?? 'bg-darkbg/50'} {className}"
    style:background-image={source ? `url("${source}")` : folderFillImage(appearance)}
    style:--face-scale={size / 56}
>
    {#if !source && !plain}
        <span class="face-box"><FolderIconFace {appearance} round={false} {open} /></span>
    {/if}
</span>

<style>
    .catalog-folder-face {
        position: relative;
        display: block;
        overflow: hidden;
        background-size: cover;
        background-position: center;
        color: var(--risu-theme-textcolor);
        box-shadow: inset 0 0 0 1px var(--risu-theme-selected);
    }
    .face-box {
        position: absolute;
        left: 50%;
        top: 50%;
        width: 56px;
        height: 56px;
        transform: translate(-50%, -50%) scale(var(--face-scale));
    }
</style>
