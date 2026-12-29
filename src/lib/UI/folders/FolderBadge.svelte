<script lang="ts">
    import { getCharImage } from 'src/ts/characters'
    import { observeNearViewport } from 'src/ts/ui/observeNearViewport'
    import { folderFillImage, folderTextStyle, type FolderAppearance } from 'src/ts/gui/folderAppearance'
    import FolderIconFace from 'src/lib/SideBars/FolderIconFace.svelte'
    import { folderTint, folderPresetImage } from './folderLook'

    let { appearance, image, size = 42, round = false, open = false, plain = false, stretch = false, class: className = '' }: {
        appearance: FolderAppearance
        image?: string | null
        size?: number
        round?: boolean
        open?: boolean
        plain?: boolean
        stretch?: boolean
        class?: string
    } = $props()
    const custom = $derived(folderFillImage(appearance))
    const tint = $derived(folderTint(appearance.preset))
    const contrast = $derived(folderTextStyle(appearance))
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

<span bind:this={element} class="folder-badge {className}" aria-hidden="true"
    class:neutral={appearance.preset === 'default'} class:custom={!!custom} class:round
    style:--tint={tint} style:--contrast={contrast.color}
    style:width={stretch ? undefined : size+'px'} style:height={stretch ? undefined : size+'px'}
    style:--corner={Math.round(size*10/56)+'px'} style:background-image={custom ?? folderPresetImage(appearance.preset)}>
    {#if source}
        <img src={source} alt="" draggable="false"/>
    {:else if !plain}
        <span class="face" class:glyph={appearance.iconType === 'glyph'} style:transform={'scale(' + size/56 + ')'}>
            <FolderIconFace {appearance} {round} {open}/>
        </span>
    {/if}
</span>

<style>
    .folder-badge {
        --fg:var(--risu-theme-textcolor);
        --hairline:color-mix(in srgb,var(--tint) 36%,transparent);
        position:relative;
        overflow:hidden;
        display:inline-grid;
        place-items:center;
        flex:none;
        color:var(--fg);
        vertical-align:middle;
        border-radius:calc(var(--corner) * var(--risu-radius-scale,1));
    }
    .neutral {
        --hairline:color-mix(in srgb,var(--fg) 17%,transparent);
    }
    .custom { --hairline:color-mix(in srgb,var(--contrast) 20%,transparent) }
    .round { border-radius:50% }
    .folder-badge::after { content:''; position:absolute; inset:0; border-radius:inherit; pointer-events:none; box-shadow:inset 0 0 0 1px var(--hairline) }
    .glyph { color:color-mix(in srgb,var(--tint) 16%,var(--fg)) }
    .face { position:absolute; width:56px; height:56px }
    img { position:absolute; width:100%; height:100%; object-fit:cover }
</style>
