<script lang="ts">
    import ListIcon from '@lucide/svelte/icons/list'
    import { language } from 'src/lang'
    import { DBState } from 'src/ts/stores.svelte'
    import { type ColorScheme } from 'src/ts/gui/colorscheme'
    import { DEFAULT_APPEARANCE_COLOR_SCHEME } from 'src/ts/gui/appearancePresets'
    import Button from 'src/lib/UI/GUI/Button.svelte'
    import AppearancePresetManager from '../../AppearancePresetManager.svelte'

    let open = $state(false)

    let activePreset = $derived(DBState.db.appearancePresets?.[DBState.db.appearancePresetId ?? 0])
    let activeScheme = $derived<ColorScheme>(
        DBState.db.colorScheme ?? activePreset?.colorScheme ?? DEFAULT_APPEARANCE_COLOR_SCHEME,
    )

    const swatchStyle = (scheme: ColorScheme) =>
        `background: conic-gradient(from 45deg, ${scheme.bgcolor} 0deg 90deg, ${scheme.darkbg} 90deg 180deg, ${scheme.borderc} 180deg 270deg, ${scheme.selected} 270deg 360deg);`
</script>

<div class="risunest-ui risunest-panel flex items-center gap-3 rounded-md border border-darkborderc bg-darkbg p-2 mb-4">
    <span
        class="size-9 shrink-0 rounded-full border border-darkborderc shadow-xs"
        style={swatchStyle(activeScheme)}
        aria-hidden="true"
    ></span>
    <div class="min-w-0 flex-1">
        <div class="text-xs text-subtext">{language.risuNest.appearancePresets.title}</div>
        <div class="font-medium truncate">{activePreset?.name ?? language.risuNest.appearancePresets.defaultPresetName}</div>
    </div>
    <Button
        size="md"
        className="text-sm inline-flex items-center gap-1.5 shrink-0"
        onclick={() => { open = true }}
    >
        <ListIcon size={16} />{language.risuNest.presetList.change}
    </Button>
</div>

{#if open}
    <AppearancePresetManager close={() => { open = false }} />
{/if}
