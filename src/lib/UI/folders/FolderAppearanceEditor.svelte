<script lang="ts">
    import { Check } from '@lucide/svelte'
    import ColorPicker from 'svelte-awesome-color-picker'
    import { tick } from 'svelte'
    import { language } from 'src/lang'
    import { alertError } from 'src/ts/alert'
    import { imageAliases } from 'src/ts/media/imageFormats'
    import { saveImage } from 'src/ts/storage/database.svelte'
    import { selectSingleFile } from 'src/ts/util'
    import { canvasLineMeasure, fitFolderIconText } from 'src/ts/gui/folderIconFit'
    import {
        applyFolderDraft,
        chosenTextContrast,
        folderColorAngles,
        folderGlyphs,
        folderPresetStops,
        folderPresetColors,
        folderTextStyle,
        minimumTextContrast,
        normalizeHexColor,
        resolveFolderAppearance,
        type FolderColorMode,
        type FolderIconType,
        type FolderPresetColor,
        type FolderDraft, type FolderFields,
    } from 'src/ts/gui/folderAppearance'
    import { themeColors } from 'src/ts/gui/folderManager.svelte'
    import { folderGlyphIcons } from 'src/lib/SideBars/folderGlyphIcons'
    import FolderBadge from './FolderBadge.svelte'
    import { folderPresetImage } from './folderLook'
    type Picker = 'solid' | 'start' | 'end' | 'text'

    const text = $derived(language.risuNest.folderManager)
    const arrows: Record<number, string> = { 90: '→', 135: '↘', 180: '↓', 45: '↗' }
    let { draft = $bindable(), stored, nameLabel, round = false, picking = $bindable(false) }: {
        draft: FolderDraft
        stored: FolderFields
        nameLabel?: string
        round?: boolean
        picking?: boolean
    } = $props()
    let body: HTMLDivElement
    let openPicker: Picker | null = $state(null)
    const appearance = $derived(resolveFolderAppearance(applyFolderDraft(stored, draft)))
    // Styles are read once: a style read after every edit recalculates the styles of the whole sidebar.
    const theme = themeColors()
    let panelFont = $state('')
    const clipped = $derived.by(() => {
        if (!appearance || appearance.iconType !== 'text' || !panelFont) return false
        return fitFolderIconText(appearance.text, round, canvasLineMeasure(panelFont)).clipped
    })
    const lowContrast = $derived.by(() => {
        if (!appearance || draft.textMode !== 'manual') return false
        const contrast = chosenTextContrast(appearance, theme)
        return contrast !== null && contrast < minimumTextContrast
    })

    $effect(() => {
        if (body) panelFont = getComputedStyle(body).fontFamily
    })

    function chooseIcon(type: FolderIconType) {
        draft.iconType = type
    }

    // A folder without its own colours starts them from what it shows, and they follow that until they are changed.
    const edited = new Set<Picker>()

    function chooseColorMode(mode: FolderColorMode) {
        if (draft.colorMode === 'preset' && mode !== 'preset' && stored && !resolveFolderAppearance(stored).stops) {
            const [start, end] = folderPresetStops(draft.preset, theme)
            if (!edited.has('solid')) draft.solid = start
            if (!edited.has('start')) draft.gradient[0] = start
            if (!edited.has('end')) draft.gradient[1] = end
        }
        draft.colorMode = mode
        openPicker = null
    }

    function chooseTextMode(mode: 'auto' | 'manual') {
        if (mode === 'manual' && draft.textMode === 'auto' && appearance && stored && !resolveFolderAppearance(stored).textColor) {
            const automatic = folderTextStyle({ ...appearance, textColor: null }).color
                ?? normalizeHexColor(getComputedStyle(document.documentElement).getPropertyValue('--risu-theme-textcolor')) ?? '#ffffff'
            if (!edited.has('text')) draft.textColor = automatic
        }
        draft.textMode = mode
        if (mode === 'auto' && openPicker === 'text') openPicker = null
    }

    async function togglePicker(picker: Picker) {
        openPicker = openPicker === picker ? null : picker
        if (!openPicker) return
        await tick()
        body?.querySelector('[data-folder-color-picker]')?.scrollIntoView({ block: 'nearest' })
    }

    function pickerColor(picker: Picker): string {
        return picker === 'solid' ? draft.solid : picker === 'start' ? draft.gradient[0] : picker === 'end' ? draft.gradient[1] : draft.textColor
    }

    function setPickerColor(picker: Picker, hex: string | null) {
        const value = normalizeHexColor(hex)
        if (!value || value === pickerColor(picker)) return
        edited.add(picker)
        if (picker === 'solid') draft.solid = value
        else if (picker === 'start') draft.gradient[0] = value
        else if (picker === 'end') draft.gradient[1] = value
        else draft.textColor = value
    }

    async function chooseImage() {
        if (picking) return
        const target = draft
        const before = draft.imgFile
        picking = true
        try {
            const file = await selectSingleFile(imageAliases, { image: true })
            if (!file) return
            const saved = await saveImage(file.data)
            if (draft === target && draft.iconType === 'image' && draft.imgFile === before) draft.imgFile = saved
        } catch (error) {
            alertError(error)
        } finally {
            picking = false
        }
    }
</script>

{#snippet segmented(options: [string, string][], current: string, choose: (value: string) => void, label: string)}
    <div class="tabs" role="group" aria-label={label}>
        {#each options as [value, name] (value)}
            <button type="button" aria-pressed={current===value} onclick={() => choose(value)}>{name}</button>
        {/each}
    </div>
{/snippet}

{#snippet colorDot(picker: Picker, label: string)}
    <button
        type="button"
        class="color-dot size-7 shrink-0 rounded-full"
        class:open={openPicker === picker}
        style:background={pickerColor(picker)}
        aria-label={label}
        aria-expanded={openPicker === picker}
        onclick={() => togglePicker(picker)}
    ></button>
{/snippet}

{#snippet pickerFor(picker: Picker)}
    {#if openPicker === picker}
        <div class="folder-color-picker w-max max-w-full" data-folder-color-picker>
            <ColorPicker
                label=""
                isDialog={false}
                isAlpha={false}
                hex={pickerColor(picker)}
                onInput={(color) => setPickerColor(picker, color.hex)}
            />
        </div>
    {/if}
{/snippet}

<div bind:this={body} class="appearance">
    <label class="name">
        <FolderBadge {appearance} image={draft.imgFile} {round} size={52}/>
        <span>
            <span class="caption">{nameLabel ?? text.name}</span>
            <input class="field" type="text" bind:value={draft.name} placeholder={nameLabel ?? text.name} aria-label={nameLabel ?? text.name}/>
        </span>
    </label>
    <div class="heading">
        <span>{text.icon}</span>
        {@render segmented([['glyph', text.iconGlyph], ['text', text.iconText], ['image', text.iconImage]], draft.iconType, (value) => chooseIcon(value as FolderIconType), text.icon)}
    </div>
    {#if draft.iconType === 'glyph'}
        <div class="picker" role="group" aria-label={text.iconGlyph}>
            {#each folderGlyphs as glyph}
                {@const Icon = folderGlyphIcons[glyph]}
                <button type="button" title={text.glyphNames[glyph]} aria-label={text.glyphNames[glyph]}
                    data-folder-glyph={glyph} aria-pressed={draft.icon === glyph}
                    onclick={() => draft.icon = glyph}><Icon size={19}/></button>
            {/each}
        </div>
    {:else if draft.iconType === 'text'}
        <textarea class="field resize-none" rows="3" aria-label={text.iconTextLabel} placeholder={draft.name} bind:value={draft.iconText}></textarea>
        {#if clipped}<p class="hint">{text.clipped}</p>{/if}
    {:else}
        <div class="image-actions">
            <button type="button" disabled={picking} onclick={chooseImage}>{text.selectImage}</button>
            {#if draft.imgFile}
                <button type="button" onclick={() => draft.imgFile = null}>{text.removeImage}</button>
            {/if}
        </div>
    {/if}
    <div class="heading">
        <span>{text.color}</span>
        {@render segmented([['preset', text.colorPreset], ['solid', text.colorSolid], ['gradient', text.colorGradient]], draft.colorMode, (value) => chooseColorMode(value as FolderColorMode), text.color)}
    </div>
    {#if draft.colorMode === 'preset'}
        <div class="picker colors" role="group" aria-label={text.colorPreset}>
            {#each folderPresetColors as preset}
                <button type="button" aria-pressed={draft.preset===preset}
                    aria-label={text.presetNames[preset]} title={text.presetNames[preset]}
                    style:background-image={folderPresetImage(preset)}
                    onclick={() => draft.preset = preset}>
                    {#if draft.preset===preset}<Check size={18} strokeWidth={2.6}/>{/if}
                </button>
            {/each}
        </div>
    {:else if draft.colorMode === 'solid'}
        <div class="custom">{@render colorDot('solid', text.solidColor)}{draft.solid}</div>
        {@render pickerFor('solid')}
    {:else}
        <div class="custom">
            {@render colorDot('start', text.gradientStart)}{draft.gradient[0]}
            {@render colorDot('end', text.gradientEnd)}{draft.gradient[1]}
        </div>
        {@render pickerFor('start')}
        {@render pickerFor('end')}
        <div class="tabs angle">
            {#each folderColorAngles as angle}
                <button type="button" aria-label={text.directions[angle]} aria-pressed={draft.angle===angle}
                    title={text.directions[angle]} onclick={() => draft.angle=angle}>{arrows[angle]}</button>
            {/each}
        </div>
    {/if}
    {#if draft.iconType !== 'image'}
        {@const glyph = draft.iconType === 'glyph'}
        {@const colorLabel = glyph ? text.iconColor : text.textColor}
        <div class="heading">
            <span>{colorLabel}</span>
            {#if draft.textMode === 'manual'}{@render colorDot('text', colorLabel)}{/if}
            {@render segmented([['auto', text.textAuto], ['manual', text.textManual]], draft.textMode, (value) => chooseTextMode(value as 'auto' | 'manual'), colorLabel)}
        </div>
        {#if draft.textMode === 'manual'}{@render pickerFor('text')}{/if}
        {#if lowContrast}<p class="hint">{glyph ? text.iconLowContrast : text.lowContrast}</p>{/if}
    {/if}
</div>

<style>
    .appearance {
        --fg: var(--risu-theme-textcolor);
        --soft: color-mix(in srgb,var(--fg) 6%,transparent);
        --line: color-mix(in srgb,var(--fg) 14%,transparent);
        --accent: var(--aurora-accent,var(--risu-theme-borderc));
        display:grid; grid-template-columns:minmax(0,1fr); gap:12px; font-size:14px; color:var(--fg);
        container-type:inline-size;
    }
    button { display:inline-flex; justify-content:center; align-items:center; gap:6px; background:none; border:0; margin:0; padding:0; border-radius:var(--radius-lg); cursor:pointer; color:inherit; font:inherit; white-space:nowrap }
    button:hover { background:var(--soft) }
    button:focus-visible, .field:focus { outline:2px solid var(--accent); outline-offset:1px }
    .heading, .name, .custom, .image-actions { display:flex; gap:10px; align-items:center }
    .name { gap:13px; margin-bottom:5px }
    .name > span { flex:1; min-width:0; display:grid; gap:5px }
    .caption { color:var(--color-subtext); font-size:12px }
    .field { width:100%; min-width:0; font:inherit; font-size:16px; border:1px solid var(--line); background:var(--risu-theme-darkbg); color:var(--fg); border-radius:var(--radius-lg); padding:7px 10px }
    .heading { justify-content:space-between; padding-top:15px; border-top:1px solid var(--line) }
    .heading > span { margin-right:auto; font-weight:600; white-space:nowrap }
    .tabs { display:flex; align-items:center; padding:3px; gap:2px; border-radius:var(--radius-lg); background:var(--risu-theme-darkbg) }
    .tabs button { padding:0 7px; min-height:31px; min-width:46px; border-radius:var(--radius-md); font-size:13px; color:var(--color-subtext) }
    .tabs button[aria-pressed=true] { color:var(--fg); background:var(--risu-theme-selected); font-weight:600 }
    .picker { display:grid; grid-template-columns:repeat(8,minmax(0,1fr)); gap:5px; margin:0 0 5px }
    .picker button { width:100%; min-width:0; aspect-ratio:1; max-height:43px; color:color-mix(in srgb,var(--fg) 86%,transparent); background:var(--soft) }
    .picker button:hover { box-shadow:inset 0 0 0 1px var(--color-subtext) }
    .picker button[aria-pressed=true] { box-shadow:inset 0 0 0 1.5px var(--accent); background:color-mix(in srgb,var(--accent) 17%,transparent); color:var(--accent) }
    .colors { gap:7px; padding:2px }
    .colors button, .colors button[aria-pressed=true] { color:var(--fg); box-shadow:inset 0 0 0 1px var(--line) }
    .colors button[aria-pressed=true] { outline:2px solid var(--fg); outline-offset:2px }
    .image-actions button { flex:1; border:1px solid var(--line); border-radius:var(--radius-lg); padding:6px 10px; font-size:13px; min-height:40px }
    .angle button { flex:1 }
    .angle button { font-size:17px }
    .heading { flex-wrap:wrap }
    .tabs { flex-wrap:wrap; max-width:100% }
    .tabs button { white-space:normal; overflow-wrap:anywhere }
    @container (width < 330px) {
        .tabs button { min-width:36px; padding:0 6px; font-size:12px }
        .picker { gap:4px }
        .colors { gap:7px }
        .heading { gap:6px; font-size:13px }
    }

    .hint {
        font-size: 12px;
        color: color-mix(in srgb, #f59e0b 60%, var(--risu-theme-textcolor));
    }
    .color-dot {
        border: 3px solid #fff;
        box-shadow: 0 0 0 1px var(--risu-theme-darkborderc);
    }
    .color-dot.open {
        box-shadow: 0 0 0 2px var(--risu-theme-borderc);
    }
    .folder-color-picker {
        --cp-bg-color: var(--risu-theme-bgcolor);
        --cp-border-color: var(--risu-theme-darkborderc);
        --cp-text-color: var(--risu-theme-textcolor);
        --cp-input-color: var(--risu-theme-darkbutton);
        --cp-button-hover-color: var(--risu-theme-selected);
        --focus-color: var(--risu-theme-borderc);
    }
</style>
