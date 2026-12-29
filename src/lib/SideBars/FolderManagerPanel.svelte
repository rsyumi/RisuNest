<script lang="ts">
    import { language } from 'src/lang'
    import { DBState } from 'src/ts/stores.svelte'
    import { modalNavigation } from 'src/ts/ui/modalNavigation'
    import {
        closeFolderManager,
        deleteFolderFromManager,
        findFolder,
        folderCharacterCount,
        folderManager,
        saveFolderManager,
    } from 'src/ts/gui/folderManager.svelte'
    import FolderAppearanceEditor from '../UI/folders/FolderAppearanceEditor.svelte'

    const text = $derived(language.risuNest.folderManager)
    let innerWidth = $state(window.innerWidth)
    let innerHeight = $state(window.innerHeight)
    let panel: HTMLDivElement | undefined = $state()
    let panelHeight = $state(0)
    let openedHeight = $state(0)
    let picking = $state(false)
    let saving = $state(false)

    const draft = $derived(folderManager.draft!)
    const stored = $derived(folderManager.folderId ? findFolder(folderManager.folderId)?.folder ?? null : null)
    const round = $derived(DBState.db.roundIcons)
    const sheet = $derived(innerWidth < 640)
    const left = $derived(Math.max(8, Math.min((folderManager.anchor?.right ?? 80) + 8, innerWidth - 368)))
    // Placed once by its first height, so an opening colour picker scrolls the body instead of moving the panel.
    const top = $derived(Math.max(8, Math.min((folderManager.anchor?.top ?? 8) - 12, innerHeight - openedHeight - 8)))
    $effect(() => {
        if (!openedHeight && panelHeight) openedHeight = panelHeight
    })

    // Another device or window may remove the folder while it is open.
    $effect(() => {
        if (!stored) closeFolderManager()
    })

    async function save() {
        if (saving || picking) return
        saving = true
        try {
            await saveFolderManager(draft)
        } finally {
            saving = false
        }
    }
</script>

<svelte:window bind:innerWidth bind:innerHeight />

{#if stored && draft}
    <div class="risunest-ui fixed inset-0 z-[1000]" role="presentation">
        <div class="absolute inset-y-0 right-0 bg-black/45" style:left={sheet ? '0px' : `${folderManager.anchor?.right ?? 0}px`}></div>
        <div
            bind:this={panel}
            bind:offsetHeight={panelHeight}
            class="risunest-dialog absolute flex flex-col overflow-hidden border border-darkborderc bg-bgcolor text-textcolor shadow-2xl"
            class:sheet
            class:desktop={!sheet}
            class:rounded-lg={!sheet}
            style:left={sheet ? null : `${left}px`}
            style:top={sheet ? null : `${top}px`}
            style:max-height={sheet || !openedHeight ? null : `${innerHeight - top - 8}px`}
            role="dialog"
            aria-modal="true"
            aria-label={text.dialog}
            use:modalNavigation={{ close: closeFolderManager }}
        >
            {#if sheet}
                <div class="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-darkborderc"></div>
            {/if}
            <div class="flex shrink-0 items-center justify-between gap-3 border-b border-selected px-4 py-3">
                <span class="text-[15px] font-bold">{text.dialog}</span>
                <span class="text-xs text-subtext">{text.characterCount.replace('{0}', String(folderCharacterCount(stored)))}</span>
            </div>
            <div class="min-h-0 overflow-y-auto px-4 py-3.5">
                {#key folderManager.folderId}
                    <FolderAppearanceEditor bind:draft={folderManager.draft} {stored} {round} bind:picking/>
                {/key}
            </div>
            <div class="footer flex shrink-0 items-center gap-2 border-t border-selected px-4 pt-3">
                <button type="button" class="button danger" disabled={saving} onclick={deleteFolderFromManager}>{text.delete}</button>
                <span class="flex-1"></span>
                <button type="button" class="button" onclick={closeFolderManager}>{language.cancel}</button>
                <button type="button" class="button primary" disabled={saving || picking || !draft.name.trim()} onclick={save}>{text.save}</button>
            </div>
        </div>
    </div>
{/if}

<style>
    .sheet {
        left: 0;
        right: 0;
        bottom: 0;
        max-height: 85dvh;
        border-width: 1px 0 0;
        border-radius: calc(14px * var(--risu-radius-scale, 1)) calc(14px * var(--risu-radius-scale, 1)) 0 0;
    }
    .desktop {
        width: 360px;
    }
    .footer {
        padding-bottom: max(0.75rem, env(safe-area-inset-bottom));
    }
    .button {
        white-space: nowrap;
        border-radius: var(--radius-md);
        border: 1px solid var(--risu-theme-darkborderc);
        background: var(--risu-theme-darkbutton);
        padding: 0.4375rem 1rem;
        font-size: 14px;
        color: var(--risu-theme-textcolor);
    }
    .button:disabled {
        cursor: not-allowed;
        opacity: 0.5;
    }
    .primary {
        border-color: var(--risu-theme-borderc);
        background: var(--risu-theme-selected);
    }
    .danger {
        border-color: color-mix(in srgb, var(--risu-theme-draculared) 50%, transparent);
        background: transparent;
        color: color-mix(in srgb, var(--risu-theme-draculared) 75%, var(--risu-theme-textcolor));
    }
</style>
