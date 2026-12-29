<script lang="ts">
    import type { FolderAppearance } from 'src/ts/gui/folderAppearance'
    import FolderBadge from '../UI/folders/FolderBadge.svelte'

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

</script>

<FolderBadge {appearance} {image} {size} {open} {plain} stretch class="catalog-folder-face {className}" />
