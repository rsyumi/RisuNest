<script lang="ts">
    import { language } from "src/lang";
    import BaseRoundedButton from "src/lib/UI/BaseRoundedButton.svelte";
    import Button from "src/lib/UI/GUI/Button.svelte";
    import Check from "src/lib/UI/GUI/CheckInput.svelte";
    import TextAreaInput from "src/lib/UI/GUI/TextAreaInput.svelte";
    import TextInput from "src/lib/UI/GUI/TextInput.svelte";
    import { alertConfirm, alertSelect } from "src/ts/alert";
    import { getCharImage } from "src/ts/characters";
    import { changeUserPersona, exportUserPersona, importUserPersona, saveUserPersona, selectUserImg } from "src/ts/persona";
    import Sortable from 'sortablejs';
    import { onDestroy, onMount } from "svelte";
    import { sleep, sortableOptions } from "src/ts/util";
    import { destroySortableOnClose, watchSortDrag } from "src/ts/sortableOptions";
    import { DBState } from 'src/ts/stores.svelte';
    import { collectOwnedAssetKeys, scheduleDeletedOwnerAssetCleanup } from 'src/ts/storage/deletedOwnerAssetCleanup';
    import { assetAliasCleanupTarget } from 'src/ts/storage/persistentDataRuntime.svelte';
    import { getDeviceSettings, updateDeviceSettings, type PersonaListView } from 'src/ts/storage/deviceSettings';
    import { v4 } from "uuid"

    let view: PersonaListView = $state(getDeviceSettings().personaListView)
    const setView = (next: PersonaListView) => {
        view = next
        updateDeviceSettings({ personaListView: next })
    }
    // The settings close button reaches the view buttons once it is larger than its default size.
    let closeButtonClearance = $derived(DBState.db.settingsCloseButtonSize > 24 ? `${DBState.db.settingsCloseButtonSize - 8}px` : undefined)

    const addPersona = async () => {
        const sel = parseInt(await alertSelect([language.createfromScratch, language.importCharacter]))
        if(sel === 0){
            DBState.db.personas.push({
                id: v4(),
                name: 'New Persona',
                icon: '',
                personaPrompt: '',
                note: ''
            })
            changeUserPersona(DBState.db.personas.length - 1)
        } else if(sel === 1){
            await importUserPersona()
        }
    }

    let stb: Sortable = null
    let ele: HTMLDivElement = $state()
    let sorted = $state(0)
    let selectedId:string = null
    let dragWatch: ReturnType<typeof watchSortDrag> | null = null
    const createStb = () => {
        // The page can close while the drag that ended waits to rebuild the list.
        if (!ele) return
        stb = Sortable.create(ele, {
            draggable: '> [data-risu-idx]',
            onStart: async () => {
                dragWatch = watchSortDrag()
                selectedId = DBState.db.personas[DBState.db.selectedPersona].id
                saveUserPersona()
            },
            onEnd: async (event) => {
                const cancelled = dragWatch?.cancelled(event)
                dragWatch?.stop()
                dragWatch = null
                let idx:number[] = []
                ele.querySelectorAll('[data-risu-idx]').forEach((e, i) => {
                    idx.push(parseInt(e.getAttribute('data-risu-idx')))
                })
                // An abandoned drag keeps the order the personas had.
                if (cancelled) idx.sort((a, b) => a - b)
                let newValue:{
                    personaPrompt:string
                    name:string
                    icon:string
                    note?:string
                    largePortrait?:boolean
                    id?:string
                }[] = []
                idx.forEach((i) => {
                    newValue.push(DBState.db.personas[i])
                })
                DBState.db.personas = newValue
                const selectedPersona = DBState.db.personas.findIndex((e) => e.id === selectedId)
                changeUserPersona(selectedPersona !== -1 ? selectedPersona : 0, 'noSave')
                // The list drawn again below starts scrolled to the top.
                const scrollTop = ele.scrollTop
                try {
                    stb.destroy()
                } catch (error) {}
                sorted += 1
                await sleep(1)
                if (ele) ele.scrollTop = scrollTop
                createStb()
            },
            ...sortableOptions
        })
    }

    onMount(createStb)

    onDestroy(() => {
        if(stb){
            try {
                destroySortableOnClose(stb)
            } catch (error) {}
        }
    })
</script>
<div class="mb-2 mt-2 flex items-center justify-between gap-2">
    <h2 class="text-2xl font-bold">{language.persona}</h2>
    <div class="flex gap-2" style:margin-right={closeButtonClearance}>
        <Button styled={view === 'grid' ? 'primary' : 'outlined'} size="sm" onclick={() => setView('grid')}>{language.grid}</Button>
        <Button styled={view === 'list' ? 'primary' : 'outlined'} size="sm" onclick={() => setView('list')}>{language.list}</Button>
    </div>
</div>

{#key sorted}
<!-- List columns are at least 15rem wide and at most three to a row. -->
<div class="p-4 rounded-md border-darkborderc border mb-2 gap-2 w-full max-w-full min-w-0 shrink-0 max-h-[min(24rem,50dvh)] overflow-y-auto {view === 'list' ? 'grid grid-cols-[repeat(auto-fill,minmax(min(100%,max(15rem,calc((100%_-_1rem)/3))),1fr))]' : 'flex-wrap flex'}" bind:this={ele}>
    {#each DBState.db.personas as persona, i}
        {#if view === 'list'}
            <button data-risu-idx={i} class="flex items-center gap-2 min-w-0 w-full p-2 rounded-md border text-left cursor-pointer transition-colors {i === DBState.db.selectedPersona ? 'bg-selected border-borderc' : 'border-darkborderc hover:bg-darkbg'}" onclick={() => {
                changeUserPersona(i)
            }}>
                {#if persona.icon === ''}
                    <span class="block rounded-md h-16 w-16 shrink-0 bg-textcolor2"></span>
                {:else}
                    {#await getCharImage(persona.icon, 'css')}
                        <span class="block rounded-md h-16 w-16 shrink-0 bg-textcolor2"></span>
                    {:then im}
                        <span class="block rounded-md h-16 w-16 shrink-0 bg-textcolor2" style={im}></span>
                    {/await}
                {/if}
                <span class="flex flex-col min-w-0 grow">
                    <span class="font-semibold truncate">{persona.name}</span>
                    {#if persona.note}
                        <span class="text-sm opacity-75 line-clamp-2 wrap-anywhere">{persona.note}</span>
                    {/if}
                </span>
            </button>
        {:else}
            <button data-risu-idx={i} onclick={() => {
                changeUserPersona(i)
            }}>
                {#if persona.icon === ''}
                    <div class="rounded-md h-20 w-20 shadow-lg bg-textcolor2 cursor-pointer hover:text-green-500" class:ring-3={i === DBState.db.selectedPersona}></div>
                {:else}
                    {#await getCharImage(persona.icon, 'css')}
                        <div class="rounded-md h-20 w-20 shadow-lg bg-textcolor2 cursor-pointer hover:text-green-500" class:ring-3={i === DBState.db.selectedPersona}></div>
                    {:then im}
                        <div class="rounded-md h-20 w-20 shadow-lg bg-textcolor2 cursor-pointer hover:text-green-500" style={im} class:ring-3={i === DBState.db.selectedPersona}></div>
                    {/await}
                {/if}
            </button>
        {/if}
    {/each}
    {#if view === 'list'}
        <button aria-label={language.add} class="flex items-center justify-center min-h-[5.125rem] rounded-md border border-dashed border-darkborderc text-textcolor2 hover:text-textcolor hover:border-borderc transition-colors cursor-pointer" onclick={addPersona}>
            <svg viewBox="0 0 24 24" width="1.2em" height="1.2em"
                ><path
                fill="none"
                stroke="currentColor"
                stroke-linecap="round"
                stroke-linejoin="round"
                stroke-width="2"
                d="M12 6v6m0 0v6m0-6h6m-6 0H6"
                /></svg
            >
        </button>
    {:else}
        <div class="flex justify-center items-center ml-2 mr-2">
            <BaseRoundedButton
                onClick={addPersona}
                ><svg viewBox="0 0 24 24" width="1.2em" height="1.2em"
                    ><path
                    fill="none"
                    stroke="currentColor"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    stroke-width="2"
                    d="M12 6v6m0 0v6m0-6h6m-6 0H6"
                    /></svg
                >
            </BaseRoundedButton>
        </div>
    {/if}
</div>
{/key}

<div class="flex w-full items-starts rounded-md border-darkborderc border p-4 max-w-full flex-wrap">
    <div class="flex flex-col mt-4 mr-4">
        <button onclick={() => {selectUserImg()}}>
            {#if DBState.db.userIcon === ''}
                <div class="rounded-md h-28 w-28 shadow-lg bg-textcolor2 cursor-pointer hover:text-green-500"></div>
            {:else}
                {#await getCharImage(DBState.db.userIcon, DBState.db.personas[DBState.db.selectedPersona].largePortrait ? 'lgcss' : 'css')}
                    <div class="rounded-md h-28 w-28 shadow-lg bg-textcolor2 cursor-pointer hover:text-green-500"></div>
                {:then im} 
                    <div class="rounded-md h-28 w-28 shadow-lg bg-textcolor2 cursor-pointer hover:text-green-500" style={im}></div>                
                {/await}
            {/if}
        </button>
    </div>
    <div class="flex grow flex-col p-2 max-w-full">
        <span class="text-sm text-textcolor2">{language.name}</span>
        <TextInput marginBottom size="lg" placeholder={language.user} bind:value={() => DBState.db.username, (value) => {
            DBState.db.username = value
            saveUserPersona()
        }}/>
        <span class="text-sm text-textcolor2">{language.note}</span>
        <TextInput marginBottom size="lg" bind:value={() => DBState.db.userNote, (value) => {
            DBState.db.userNote = value
            saveUserPersona()
        }} placeholder={language.personaNotePlaceholder} />
        <span class="text-sm text-textcolor2">{language.description}</span>
        <TextAreaInput autocomplete="off" bind:value={() => DBState.db.personaPrompt, (value) => {
            DBState.db.personaPrompt = value
            saveUserPersona()
        }} placeholder={`Put the description of this persona here.\nExample: [<user> is a 20 year old girl.]`} />
        <div class="flex gap-2 mt-4 max-w-full flex-wrap">
            <Button onclick={exportUserPersona}>{language.export}</Button>
            <Button onclick={importUserPersona}>{language.import}</Button>

            <Button styled="danger" onclick={async () => {
                if(DBState.db.personas.length === 1){
                    return
                }
                const persona = DBState.db.personas[DBState.db.selectedPersona]
                const personaId = persona.id
                const d = await alertConfirm(`${language.removeConfirm}${persona.name}`)
                if(d){
                    const index = DBState.db.personas.findIndex(persona => persona.id === personaId)
                    if (index < 0 || DBState.db.personas.length <= 1) return
                    const startedAtMs = Date.now()
                    saveUserPersona()
                    const assetKeys = collectOwnedAssetKeys(DBState.db.personas[index])
                    const selectedId = DBState.db.personas[DBState.db.selectedPersona]?.id
                    let personas = DBState.db.personas
                    personas.splice(index, 1)
                    DBState.db.personas = personas
                    changeUserPersona(Math.max(0, personas.findIndex(persona => persona.id === selectedId)), 'noSave')
                    scheduleDeletedOwnerAssetCleanup(assetKeys, startedAtMs, 'persona-delete', assetAliasCleanupTarget)
                }
            }}>{language.remove}</Button>
            <Check bind:check={DBState.db.personas[DBState.db.selectedPersona].largePortrait}>{language.largePortrait}</Check>
        </div>
    </div>
</div>
