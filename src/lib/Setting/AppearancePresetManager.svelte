<script lang="ts">
    import { onMount } from 'svelte'
    import HardDriveUploadIcon from '@lucide/svelte/icons/hard-drive-upload'
    import PlusIcon from '@lucide/svelte/icons/plus'
    import SearchIcon from '@lucide/svelte/icons/search'
    import Share2Icon from '@lucide/svelte/icons/share-2'
    import { language } from 'src/lang'
    import { alertConfirm, alertError, alertInput, alertToast } from 'src/ts/alert'
    import { DBState } from 'src/ts/stores.svelte'
    import type { ColorScheme } from 'src/ts/gui/colorscheme'
    import {
        AppearancePresetImportError,
        DEFAULT_APPEARANCE_COLOR_SCHEME,
        addAppearancePreset,
        captureAppearancePresetFromDatabase,
        commitAppearancePresetMutation,
        downloadAppearancePreset,
        duplicateAppearancePreset,
        flushActiveAppearancePreset,
        importAppearancePresetFile,
        moveAppearancePreset,
        removeAppearancePreset,
        renameAppearancePreset,
        selectAppearancePreset,
        type AppearancePreset,
    } from 'src/ts/gui/appearancePresets'
    import { PresetListChangedError, capturePresetNames } from 'src/ts/storage/presetWorkingSetOperations'
    import { RISU_APPEARANCE_PRESET_DRAG_TYPE } from 'src/ts/dragTypes'
    import PresetListPopup, { type PresetGuard, type PresetListActions } from '../UI/PresetListPopup.svelte'
    import { reportPresetOperation } from './presetOperation'

    interface Props {
        close: () => void
    }

    let { close }: Props = $props()

    const listText = $derived(language.risuNest.presetList)
    const appearanceText = $derived(language.risuNest.appearancePresets)

    let query = $state('')
    let needle = $derived(query.trim().toLocaleLowerCase())

    let visiblePresets = $derived<AppearancePreset[]>(
        DBState.db.appearancePresets?.length
            ? DBState.db.appearancePresets
            : [captureAppearancePresetFromDatabase(DBState.db, appearanceText.defaultPresetName)],
    )
    let activeIndex = $derived(DBState.db.appearancePresets?.length ? DBState.db.appearancePresetId : 0)

    const snapshot = () => capturePresetNames(DBState.db.appearancePresets ?? [])
    const run = (operation: () => Promise<unknown>) =>
        reportPresetOperation(operation, () => alertError(language.presetActionFailed))

    onMount(() => {
        flushActiveAppearancePreset(DBState.db)
    })

    const themeLabels: Record<string, string> = {
        '': 'Standard Risu',
        waifu: 'Waifulike',
        mobilechat: 'Mobile Chat',
        cardboard: 'CardBoard',
        aurora: 'Aurora',
        customHTML: 'Custom HTML',
    }

    const subtitle = (preset: AppearancePreset) => themeLabels[preset.theme] ?? (preset.theme || 'Standard Risu')

    const swatchStyle = (preset: AppearancePreset, index: number) => {
        const scheme: ColorScheme =
            index === activeIndex
                ? (DBState.db.colorScheme ?? preset.colorScheme ?? DEFAULT_APPEARANCE_COLOR_SCHEME)
                : (preset.colorScheme ?? DEFAULT_APPEARANCE_COLOR_SCHEME)
        return `background: conic-gradient(from 45deg, ${scheme.bgcolor} 0deg 90deg, ${scheme.darkbg} 90deg 180deg, ${scheme.borderc} 180deg 270deg, ${scheme.selected} 270deg 360deg);`
    }

    const format = (template: string, value: string) => template.replace('{0}', value)

    const actions: PresetListActions = {
        async rename(index) {
            const expected = snapshot()
            const previous = visiblePresets[index]?.name ?? ''
            const name = (await alertInput(language.renamePreset, [], previous))?.trim()
            if (!name || name === previous) return false
            let renamed = false
            if (!(await run(async () => {
                renamed = await commitAppearancePresetMutation(DBState.db, 'appearance-preset-rename', () =>
                    renameAppearancePreset(DBState.db, index, name, expected),
                )
            }))) return false
            if (!renamed) return false
            alertToast(language.presetRenamed(previous, name))
            return true
        },
        async duplicate(index) {
            const expected = snapshot()
            let added = -1
            if (!(await run(async () => {
                added = await commitAppearancePresetMutation(DBState.db, 'appearance-preset-duplicate', () =>
                    duplicateAppearancePreset(DBState.db, index, ' (Copy)', expected),
                )
            }))) return false
            if (added < 0) return false
            const name = DBState.db.appearancePresets[added]?.name
            if (name !== undefined) alertToast(language.presetDuplicated(name))
            return true
        },
        async remove(index) {
            if (visiblePresets.length <= 1) {
                alertError(appearanceText.cannotDeleteLast)
                return false
            }
            const expected = snapshot()
            const name = visiblePresets[index]?.name ?? ''
            if (!(await alertConfirm(`${language.removeConfirm}${name}`))) return false
            if (!(await run(() =>
                commitAppearancePresetMutation(DBState.db, 'appearance-preset-remove', () =>
                    removeAppearancePreset(DBState.db, index, expected),
                ),
            ))) return false
            alertToast(language.presetDeleted(name))
            return true
        },
        async move(from, to) {
            const expected = snapshot()
            let moved = false
            if (!(await run(async () => {
                moved = await commitAppearancePresetMutation(DBState.db, 'appearance-preset-move', () =>
                    moveAppearancePreset(DBState.db, from, to, expected),
                )
            }))) return false
            return moved
        },
    }

    async function apply(_preset: AppearancePreset, index: number) {
        if (!DBState.db.appearancePresets?.length && index === 0) {
            close()
            return
        }
        const expected = snapshot()
        let selected = false
        if (!(await run(async () => {
            selected = await commitAppearancePresetMutation(DBState.db, 'appearance-preset-select', () =>
                selectAppearancePreset(DBState.db, index, expected),
            )
        }))) return
        if (selected) close()
    }

    async function addNew() {
        await run(() =>
            commitAppearancePresetMutation(DBState.db, 'appearance-preset-add', () =>
                addAppearancePreset(DBState.db, appearanceText.newPresetName),
            ),
        )
    }

    async function exportPreset(index: number) {
        const expected = snapshot()
        try {
            const name = await downloadAppearancePreset(DBState.db, index, expected)
            if (name) {
                alertToast(format(appearanceText.exported, name))
            }
        } catch (error) {
            alertError(error instanceof PresetListChangedError ? language.presetActionFailed : appearanceText.exportError)
        }
    }

    async function importFromFile() {
        try {
            const imported = await importAppearancePresetFile(() => DBState.db)
            if (imported) {
                alertToast(format(appearanceText.imported, imported.name))
            }
        } catch (error) {
            if (error instanceof AppearancePresetImportError) {
                if (error.code === 'background-too-large') {
                    alertError(appearanceText.importBackgroundTooLarge)
                } else if (error.code === 'background-save-failed') {
                    alertError(appearanceText.importBackgroundSaveError)
                } else {
                    alertError(appearanceText.importError)
                }
            } else {
                alertError(language.presetActionFailed)
            }
        }
    }
</script>

<PresetListPopup
    title={appearanceText.title}
    {close}
    list={() => visiblePresets}
    presets={visiblePresets}
    emptyFiltered={listText.noMatch}
    filter={(preset) => !needle || preset.name.toLocaleLowerCase().includes(needle)}
    movable={!needle}
    {subtitle}
    selected={(_preset, index) => index === activeIndex}
    {apply}
    {actions}
    dragType={RISU_APPEARANCE_PRESET_DRAG_TYPE}
    width="w-[28rem]"
    listScroll
    touchTargets
>
    {#snippet header()}
        <label class="relative block">
            <span class="sr-only">{language.search}</span>
            <SearchIcon
                size={16}
                class="absolute left-2.5 top-1/2 -translate-y-1/2 text-textcolor2 pointer-events-none"
            />
            <input
                class="border border-darkborderc focus:border-borderc rounded-md shadow-xs text-textcolor bg-transparent focus:ring-borderc focus:ring-2 focus:outline-hidden transition-colors duration-200 w-full pl-8 pr-2 py-1.5 pointer-coarse:py-2 text-sm"
                placeholder={language.search}
                bind:value={query}
            />
        </label>
    {/snippet}
    {#snippet rowLeading(preset: AppearancePreset, index: number)}
        <span
            class="size-6 shrink-0 rounded-full border border-darkborderc"
            style={swatchStyle(preset, index)}
            aria-hidden="true"
        ></span>
    {/snippet}
    {#snippet rowActionsEnd(_preset: AppearancePreset, index: number, guarded: PresetGuard, small: string)}
        <button class={small} onclick={() => guarded(() => exportPreset(index))}
            ><Share2Icon size={14} />{listText.export}</button
        >
    {/snippet}
    {#snippet footer(guarded: PresetGuard, action: string)}
        <div class="flex flex-wrap items-center gap-2">
            <button class={action} onclick={() => guarded(addNew)}
                ><PlusIcon size={16} class="shrink-0" />{language.add}</button
            >
            <button class={action} onclick={() => guarded(importFromFile)}
                ><HardDriveUploadIcon size={16} class="shrink-0" />{listText.import}</button
            >
        </div>
    {/snippet}
</PresetListPopup>
