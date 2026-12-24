<script lang="ts">
    import FileDownIcon from '@lucide/svelte/icons/file-down'
    import { language } from 'src/lang'
    import { importDropOverlayGap, type DropGap } from 'src/ts/importIntake/chatMediaDrop'
    import { importDropOverlayVisible } from 'src/ts/importIntake/sheetStore'

    const around = ({ left, top, right, bottom }: DropGap) => 'polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, 0 0, '
        + `${left}px ${top}px, ${right}px ${top}px, ${right}px ${bottom}px, ${left}px ${bottom}px, ${left}px ${top}px)`
</script>

<!-- The overlay never takes pointer events, so the drag keeps reaching the document's drop handlers. -->
{#if $importDropOverlayVisible}
    <div class="pointer-events-none fixed inset-0 z-drop-overlay flex items-center justify-center bg-black/60 p-6" style:clip-path={$importDropOverlayGap && around($importDropOverlayGap)} data-testid="import-drop-overlay">
        <div class="risunest-ui flex h-full w-full flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed border-borderc text-textcolor">
            <FileDownIcon size={40} class="text-textcolor" aria-hidden="true" />
            <span class="text-lg font-bold">{language.risuNest.importIntake.dropHint}</span>
        </div>
    </div>
{/if}
