import FolderIcon from '@lucide/svelte/icons/folder'
import StarIcon from '@lucide/svelte/icons/star'
import HeartIcon from '@lucide/svelte/icons/heart'
import SparklesIcon from '@lucide/svelte/icons/sparkles'
import FlameIcon from '@lucide/svelte/icons/flame'
import MoonIcon from '@lucide/svelte/icons/moon'
import SunIcon from '@lucide/svelte/icons/sun'
import CrownIcon from '@lucide/svelte/icons/crown'
import GemIcon from '@lucide/svelte/icons/gem'
import BookOpenIcon from '@lucide/svelte/icons/book-open'
import MusicIcon from '@lucide/svelte/icons/music'
import Gamepad2Icon from '@lucide/svelte/icons/gamepad-2'
import SwordIcon from '@lucide/svelte/icons/sword'
import GhostIcon from '@lucide/svelte/icons/ghost'
import CatIcon from '@lucide/svelte/icons/cat'
import PawPrintIcon from '@lucide/svelte/icons/paw-print'
import type { FolderGlyph } from 'src/ts/gui/folderAppearance'

export const folderGlyphIcons: Record<FolderGlyph, typeof FolderIcon> = {
    folder: FolderIcon,
    star: StarIcon,
    heart: HeartIcon,
    sparkles: SparklesIcon,
    flame: FlameIcon,
    moon: MoonIcon,
    sun: SunIcon,
    crown: CrownIcon,
    gem: GemIcon,
    book: BookOpenIcon,
    music: MusicIcon,
    gamepad: Gamepad2Icon,
    sword: SwordIcon,
    ghost: GhostIcon,
    cat: CatIcon,
    paw: PawPrintIcon,
}
