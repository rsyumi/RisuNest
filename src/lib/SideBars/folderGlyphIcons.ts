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
import {
    WandSparkles, Orbit, Telescope, CloudSun, Snowflake, TreePine, Flower2, Leaf,
    Castle, Mountain, Compass, MapPin, Tent, Ship, Rocket, KeyRound,
    Coffee, Cake, Cherry, Fish, Rabbit, Bird, Feather, Dice5,
    Puzzle, Headphones, Camera, CodeXml, Languages, Bot, NotebookPen, MessageCircle,
} from '@lucide/svelte'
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
    wand: WandSparkles, orbit: Orbit, telescope: Telescope, weather: CloudSun, snow: Snowflake,
    tree: TreePine, flower: Flower2, leaf: Leaf,
    castle: Castle, mountain: Mountain, compass: Compass, pin: MapPin, tent: Tent, ship: Ship, rocket: Rocket, key: KeyRound,
    coffee: Coffee, cake: Cake, cherry: Cherry, fish: Fish, rabbit: Rabbit, bird: Bird, feather: Feather, dice: Dice5,
    puzzle: Puzzle, headphones: Headphones, camera: Camera, code: CodeXml, languages: Languages, bot: Bot, notes: NotebookPen, chat: MessageCircle,
}
