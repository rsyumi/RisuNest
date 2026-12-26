import { getStartupExclusions } from '../storage/deviceSettings'
import { isStartupExcluded } from '../storage/recoveryMode.svelte'
import { APPEARANCE_PRESET_FIELD_SET, flushActiveAppearancePreset } from './appearancePresets'

const colorFields: ReadonlySet<string> = new Set(['colorScheme', 'colorSchemeName', 'customColorScheme'])
const sizeFields: ReadonlySet<string> = new Set(['sideBarSize', 'textAreaSize', 'textAreaTextSize'])
const textFields: ReadonlySet<string> = new Set(['textTheme', 'customTextTheme', 'customCSS', 'font', 'customFont'])

/** Whether this start leaves the text theme and custom CSS off. */
export function isThemeExcluded(): boolean {
    return isStartupExcluded('theme', getStartupExclusions())
}

/** Applies the display settings a received change set in the working set, the way startup applies them. */
export async function applyReceivedDisplaySettings(fields: ReadonlySet<string>): Promise<void> {
    if (fields.has('language')) {
        const { getDatabase } = await import('../storage/database.svelte')
        const { changeLanguage } = await import('src/lang')
        await changeLanguage(getDatabase().language)
    }
    const presetChanged = fields.has('appearancePresets') || fields.has('appearancePresetId')
    if (!presetChanged && [...fields].some((field) => APPEARANCE_PRESET_FIELD_SET.has(field))) {
        const { getDatabase } = await import('../storage/database.svelte')
        flushActiveAppearancePreset(getDatabase())
    }
    const colors = presetChanged || [...fields].some((field) => colorFields.has(field))
    // The standard text colors follow the color scheme's light or dark type.
    const text = (colors || [...fields].some((field) => textFields.has(field))) && !isThemeExcluded()
    if (colors || text) {
        const { updateColorScheme, updateTextThemeAndCSS } = await import('./colorscheme')
        if (colors) updateColorScheme()
        if (text) updateTextThemeAndCSS()
    }
    if (presetChanged || fields.has('animationSpeed')) {
        const { updateAnimationSpeed } = await import('./animation')
        updateAnimationSpeed()
    }
    if (presetChanged || fields.has('radiusScale')) {
        const { updateRadiusScale } = await import('./radius')
        updateRadiusScale()
    }
    if (fields.has('heightMode')) {
        const { updateHeightMode } = await import('./heightMode')
        updateHeightMode()
    }
    if (presetChanged || [...fields].some((field) => sizeFields.has(field))) {
        const { updateGuisize } = await import('./guisize')
        updateGuisize()
    }
}
