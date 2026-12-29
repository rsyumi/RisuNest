<script module lang="ts">
    import type { FolderAppearance } from 'src/ts/gui/folderAppearance'

    export interface CatalogFolderLook {
        name: string
        appearance: FolderAppearance
        image?: string | null
    }
</script>

<script lang="ts">
    import CheckIcon from '@lucide/svelte/icons/check'
    import ChevronRightIcon from '@lucide/svelte/icons/chevron-right'
    import EllipsisIcon from '@lucide/svelte/icons/ellipsis'
    import type { Snippet } from 'svelte'
    import type { RepresentativeImageList } from 'src/ts/ui/representativeImagePriority'
    import { language } from 'src/lang'
    import CatalogFolderFace from './CatalogFolderFace.svelte'
    import CatalogImage from './CatalogImage.svelte'

    interface Props {
        kind: 'character' | 'folder'
        id: string
        parent?: string
        layout: 'grid' | 'list'
        name: string
        meta: Snippet
        /** Lets a long meta line wrap (archive and trash dates). */
        wrapMeta?: boolean
        image?: string
        archived?: boolean
        /** The folder a character is in, shown in the all tab. */
        tag?: CatalogFolderLook | null
        folder?: CatalogFolderLook
        /** Images of the first members of a folder and how many it holds. */
        preview?: string[]
        total?: number
        open?: boolean
        faceSize: number
        selectable: boolean
        selecting: boolean
        selected: boolean
        marked?: boolean
        /** Its confirmed removal is not saved yet, so it takes no input. */
        removing?: boolean
        imagePriority?: RepresentativeImageList
        press(event: PointerEvent, element: HTMLElement): void
        activate(event: MouseEvent): void
        toggle(event: MouseEvent): void
        menu(at: { x: number, y: number }, element: HTMLElement): void
    }

    let {
        kind, id, parent, layout, name, meta, wrapMeta = false, image = '', archived = false, tag = null, folder, preview = [],
        total = 0, open = false, faceSize, selectable, selecting, selected, marked = false, removing = false, imagePriority,
        press, activate, toggle, menu,
    }: Props = $props()

    const strings = $derived(language.risuNest.catalog)
    const extra = $derived(Math.max(0, total - preview.length))

    function keydown(event: KeyboardEvent & { currentTarget: HTMLElement }) {
        if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return
        event.preventDefault()
        event.currentTarget.click()
    }
    function contextmenu(event: MouseEvent & { currentTarget: HTMLElement }) {
        event.preventDefault()
        if (removing) return
        menu({ x: event.clientX, y: event.clientY }, event.currentTarget)
    }
    function more(event: MouseEvent & { currentTarget: HTMLElement }) {
        event.stopPropagation()
        const box = event.currentTarget.getBoundingClientRect()
        menu({ x: box.right, y: box.bottom }, event.currentTarget.closest<HTMLElement>('[data-catalog-item]')!)
    }
    const stop = (event: Event) => event.stopPropagation()
</script>

{#snippet check()}
    {#if selectable && !removing}
        <button
            type="button"
            class="catalog-check"
            role="checkbox"
            aria-checked={selected}
            aria-label={name}
            tabindex="-1"
            onpointerdown={stop}
            onclick={(event) => { event.stopPropagation(); toggle(event) }}
        >
            <CheckIcon size={14} strokeWidth={3} />
        </button>
    {/if}
{/snippet}

{#snippet face(size: number)}
    {#if folder}
        <CatalogFolderFace appearance={folder.appearance} image={folder.image} {size} {open} class="catalog-face" />
    {:else}
        <CatalogImage {image} {imagePriority} class="catalog-av" />
    {/if}
{/snippet}

<div
    class="catalog-item"
    class:catalog-cell={layout === 'grid'}
    class:catalog-row={layout === 'list'}
    class:catalog-folder={kind === 'folder'}
    class:catalog-open={open}
    class:catalog-selected={selected}
    class:catalog-selecting={selecting}
    class:catalog-archived={archived}
    class:catalog-marked={marked}
    class:catalog-removing={removing}
    data-catalog-item
    data-catalog-kind={kind}
    data-catalog-id={id}
    data-catalog-parent={parent}
    role="button"
    tabindex="0"
    aria-label={name}
    aria-expanded={kind === 'folder' ? open : undefined}
    aria-disabled={removing || undefined}
    onpointerdown={(event) => { if (!removing) press(event, event.currentTarget) }}
    onclick={(event) => { if (!removing) activate(event) }}
    onkeydown={keydown}
    oncontextmenu={contextmenu}
>
    {#if layout === 'grid'}
        <div class="catalog-pic" style:--folder-corner={Math.round(faceSize*10/56)+'px'}>
            {@render face(faceSize)}
            {#if kind === 'folder'}
                {#if preview.length}
                    <span class="catalog-minis">
                        {#each preview as member, index (index)}
                            <CatalogImage image={member} class="catalog-mini" />
                        {/each}
                        {#if extra}<b>+{extra.toLocaleString()}</b>{/if}
                    </span>
                {/if}
                <span class="catalog-fopen"><ChevronRightIcon size={16} /></span>
            {/if}
            {#if tag}
                <span class="catalog-ftag"><CatalogFolderFace appearance={tag.appearance} size={10} plain class="catalog-tag-face" /><span>{tag.name}</span></span>
            {/if}
            {@render check()}
        </div>
        <div class="catalog-nm">{name}</div>
        <div class="catalog-mt" class:wrap={wrapMeta}>{#if removing}{strings.removing}{:else}{@render meta()}{/if}</div>
    {:else}
        {#if selecting}{@render check()}{/if}
        <span class="catalog-lface">{@render face(42)}</span>
        <span class="catalog-ltx">
            <span class="catalog-nm">{name}</span>
            <span class="catalog-mt" class:wrap={wrapMeta}>{#if removing}{strings.removing}{:else}{@render meta()}{/if}</span>
        </span>
        {#if tag}
            <span class="catalog-ltag"><CatalogFolderFace appearance={tag.appearance} size={10} plain class="catalog-tag-face" /><span>{tag.name}</span></span>
        {/if}
        {#if kind === 'folder'}
            <span class="catalog-chev"><ChevronRightIcon size={18} /></span>
        {/if}
        <button type="button" class="catalog-more" aria-label={strings.more} disabled={removing} onpointerdown={stop} onclick={more}>
            <EllipsisIcon size={18} />
        </button>
    {/if}
</div>

<style>
    .catalog-item {
        position: relative;
        cursor: pointer;
        border-radius: calc(10px * var(--risu-radius-scale, 1));
        -webkit-user-select: none;
        user-select: none;
        -webkit-touch-callout: none;
        touch-action: manipulation;
        transition: transform 0.14s ease, background-color 0.14s;
        outline-offset: 2px;
    }
    .catalog-item:focus-visible {
        outline: 2px solid var(--risu-theme-borderc);
    }
    .catalog-cell {
        padding: 4px;
        min-width: 0;
    }
    @media (hover: hover) {
        .catalog-item:hover {
            background: color-mix(in srgb, var(--risu-theme-selected) 45%, transparent);
        }
    }
    .catalog-pic {
        position: relative;
        aspect-ratio: 4 / 5;
        border-radius: var(--radius-lg);
        overflow: hidden;
        background: var(--risu-theme-darkbutton);
    }
    .catalog-pic > :global(.catalog-av),
    .catalog-pic > :global(.catalog-face) {
        position: absolute;
        inset: 0;
        border-radius: inherit;
    }
    .catalog-folder .catalog-pic {
        background: none;
        border-radius: calc(var(--folder-corner) * var(--risu-radius-scale, 1));
    }
    .catalog-open .catalog-pic {
        box-shadow: 0 0 0 2px var(--risu-theme-borderc);
    }
    .catalog-marked .catalog-pic,
    .catalog-row.catalog-marked {
        outline: 2px solid var(--risu-theme-borderc);
        outline-offset: 2px;
    }
    .catalog-nm {
        display: block;
        margin-top: 6px;
        font-size: 13px;
        font-weight: 600;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }
    .catalog-mt {
        display: flex;
        align-items: center;
        gap: 4px;
        margin-top: 1px;
        font-size: 12px;
        color: var(--color-subtext);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
    }
    .catalog-mt.wrap {
        display: block;
        white-space: normal;
        line-height: 1.35;
    }
    :global(.catalog-size-small) .catalog-cell .catalog-mt {
        display: none;
    }
    :global(.catalog-size-small) .catalog-cell .catalog-nm {
        font-size: 12px;
        font-weight: 500;
        text-align: center;
        margin-top: 4px;
    }
    :global(.catalog-size-small) .catalog-pic {
        aspect-ratio: 1;
    }
    :global(.catalog-size-large) .catalog-cell .catalog-nm {
        font-size: 14px;
    }
    .catalog-archived :global(.catalog-av) {
        filter: grayscale(1);
    }
    .catalog-archived {
        opacity: 0.72;
    }
    .catalog-removing {
        opacity: 0.45;
        cursor: progress;
    }
    .catalog-minis {
        position: absolute;
        left: 6px;
        right: 6px;
        bottom: 6px;
        display: flex;
        align-items: center;
    }
    .catalog-minis > :global(.catalog-mini) {
        width: 24px;
        height: 24px;
        flex: none;
        margin-right: -7px;
        border: 2px solid var(--risu-theme-darkbg);
        border-radius: 50%;
    }
    .catalog-minis b {
        position: relative;
        flex: none;
        box-sizing: border-box;
        height: 24px;
        min-width: 24px;
        margin-left: -7px;
        padding: 0 5px;
        border: 2px solid var(--risu-theme-darkbg);
        border-radius: 12px;
        background: #30323f;
        color: #fff;
        font-size: 11px;
        font-weight: 600;
        line-height: 20px;
        text-align: center;
        white-space: nowrap;
    }
    .catalog-minis > :global(.catalog-mini:first-child) {
        margin-left: 0;
    }
    :global(.catalog-size-small) .catalog-minis,
    :global(.catalog-size-small) .catalog-fopen,
    :global(.catalog-size-small) .catalog-ftag {
        display: none;
    }
    .catalog-fopen {
        position: absolute;
        right: 6px;
        top: 6px;
        width: 22px;
        height: 22px;
        display: grid;
        place-items: center;
        border-radius: var(--radius-md);
        background: rgba(0, 0, 0, 0.4);
        color: #fff;
        transition: transform 0.15s;
    }
    .catalog-open .catalog-fopen,
    .catalog-open .catalog-chev {
        transform: rotate(90deg);
    }
    .catalog-ftag {
        position: absolute;
        left: 5px;
        bottom: 5px;
        max-width: calc(100% - 10px);
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 2px 6px 2px 4px;
        border-radius: var(--radius-md);
        background: rgba(10, 11, 16, 0.72);
        color: #fff;
        font-size: 11px;
    }
    .catalog-ftag span,
    .catalog-ltag span {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    .catalog-ftag :global(.catalog-tag-face),
    .catalog-ltag :global(.catalog-tag-face) {
        width: 10px;
        height: 10px;
        flex: none;
        border-radius: calc(3px * var(--risu-radius-scale, 1));
    }
    .catalog-check {
        position: absolute;
        top: 8px;
        left: 8px;
        z-index: 2;
        width: 24px;
        height: 24px;
        display: grid;
        place-items: center;
        border: 2px solid #fff;
        border-radius: 50%;
        background: rgba(0, 0, 0, 0.35);
        color: transparent;
        opacity: 0;
        visibility: hidden;
        transition: opacity 0.12s, visibility 0.12s;
    }
    @media (hover: hover) {
        .catalog-cell:hover .catalog-check {
            opacity: 1;
            visibility: visible;
        }
    }
    .catalog-selecting .catalog-check {
        opacity: 1;
        visibility: visible;
    }
    .catalog-selected .catalog-check {
        background: var(--risu-theme-borderc);
        border-color: var(--risu-theme-borderc);
        color: #fff;
    }
    .catalog-selected .catalog-pic {
        box-shadow: 0 0 0 3px var(--risu-theme-borderc);
    }
    :global(.catalog-size-small) .catalog-check {
        width: 20px;
        height: 20px;
        top: 6px;
        left: 6px;
    }
    .catalog-row {
        display: flex;
        align-items: center;
        gap: 10px;
        min-height: 58px;
        padding: 6px 6px 6px 8px;
        border-radius: var(--radius-lg);
    }
    .catalog-row .catalog-check {
        position: static;
        flex: none;
        opacity: 1;
        border-color: var(--color-subtext);
    }
    .catalog-row.catalog-selected {
        background: color-mix(in srgb, var(--risu-theme-selected) 70%, transparent);
    }
    .catalog-row.catalog-selected .catalog-check {
        border-color: var(--risu-theme-borderc);
    }
    .catalog-lface {
        position: relative;
        width: 42px;
        height: 42px;
        flex: none;
    }
    .catalog-lface > :global(*) {
        position: absolute;
        inset: 0;
    }
    .catalog-lface > :global(.catalog-av) {
        border-radius: var(--radius-lg);
    }
    .catalog-ltx {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
    }
    .catalog-ltx .catalog-nm {
        margin: 0;
        font-size: 14px;
    }
    .catalog-ltag {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        max-width: 34%;
        flex: none;
        padding: 3px 8px;
        border: 1px solid var(--risu-theme-selected);
        border-radius: var(--radius-md);
        color: var(--color-subtext);
        font-size: 12px;
    }
    .catalog-chev {
        display: grid;
        color: var(--color-subtext);
        transition: transform 0.15s;
    }
    .catalog-more {
        width: 38px;
        height: 38px;
        flex: none;
        display: grid;
        place-items: center;
        border-radius: var(--radius-lg);
        color: var(--color-subtext);
    }
    .catalog-more:hover {
        background: var(--risu-theme-selected);
        color: var(--risu-theme-textcolor);
    }
</style>
