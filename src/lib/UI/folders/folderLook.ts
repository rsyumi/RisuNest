import { folderFillImage, folderPalette, type FolderAppearance, type FolderPresetColor } from 'src/ts/gui/folderAppearance'

export function folderTint(preset: FolderPresetColor) {
    return folderPalette(preset).tint ?? 'var(--risu-theme-borderc)'
}

export function folderPresetImage(preset: FolderPresetColor, frame = false) {
    const { tint, start, end } = folderPalette(preset)
    const paint = (amount: number) => {
        const fill = `color-mix(in srgb, ${tint ?? 'var(--risu-theme-textcolor)'} ${amount}%, var(--risu-theme-bgcolor))`
        return frame ? `color-mix(in srgb, ${fill} 20%, transparent)` : fill
    }
    return `linear-gradient(145deg, ${paint(start)}, ${paint(end)})`
}

export function folderFrameImage(appearance: FolderAppearance) {
    return appearance.stops
        ? folderFillImage({ stops: appearance.stops.map(stop => stop + '33'), angle: appearance.angle })
        : folderPresetImage(appearance.preset, true)
}
