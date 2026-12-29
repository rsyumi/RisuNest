<script lang="ts">
    import { tick } from 'svelte'
    import {
        ArrowDown, ArrowLeft, ArrowUp, ArrowUpDown, ArrowUpToLine, ArrowDownToLine, BookOpen, Check,
        CheckCheck, ChevronDown, ChevronsDownUp, ChevronsUpDown, Ellipsis, FolderInput, FolderPlus,
        Globe, GripVertical, ListChecks, ListOrdered, MessageSquare, Package, Palette, Pencil, Plus,
        Regex, Search, Settings, SlidersHorizontal, Trash2, Undo2, UserRound, Waypoints, X, Zap, Download, RefreshCw, User, Upload
    } from '@lucide/svelte'
    import FolderAppearanceEditor from 'src/lib/UI/folders/FolderAppearanceEditor.svelte'
    import FolderBadge from 'src/lib/UI/folders/FolderBadge.svelte'
    import { folderTint } from 'src/lib/UI/folders/folderLook'
    import { language } from 'src/lang'
    import { applyFolderDraft, folderDraftFrom, resolveFolderAppearance, type FolderDraft } from 'src/ts/gui/folderAppearance'
    import { themeColors } from 'src/ts/gui/folderManager.svelte'
    import { modalNavigation } from 'src/ts/ui/modalNavigation'
    import type { ModuleScope } from 'src/ts/process/moduleSelection'
    import { groupedModules, insertBefore, type Group, type ModuleRow, type CatalogAction } from './moduleCatalog'
    import { moduleCatalogText } from './moduleCatalogText'
    import { moduleDrag, type Drop } from './moduleDrag'

    let { rows, folders, applyOrder, view, send, onmanage, onclose, addingMCP = false, collapsed = $bindable([]), available = ['global', 'character', 'chat'] }: {
        onclose?: () => void
        addingMCP?: boolean
        rows: ModuleRow[]
        folders: Group[]
        applyOrder: string[]
        view: 'manage' | 'chat' | 'select'
        send: (action: CatalogAction) => void | Promise<boolean>
        onmanage?: () => void
        collapsed?: string[]
        available?: ModuleScope[]
    } = $props()

    const t = $derived(moduleCatalogText())
    let draft = $state<FolderDraft>()
    let initialGroupDraft = ''
    let picking = $state(false)
    let batchVersion = 0
    const types = { regex: Regex, trigger: Zap, theme: Palette, lorebook: BookOpen, module: Package, mcp: Waypoints }
    const scopeIcons = { global: Globe, character: UserRound, chat: MessageSquare }
    const scopes: ModuleScope[] = ['global', 'character', 'chat']
    type Filter = 'all' | 'applied' | 'integrated' | 'ungrouped' | ModuleScope
    type Panel = 'batch' | 'group' | 'move' | 'folderMenu' | 'rowMenu' | 'removeGroup' | 'removeModule' | 'resetOrder' | 'sort'
    let width = $state(0)
    let search = $state('')
    let filter = $state<Filter>('all')
    let alphabetical = $state(false)
    let selecting = $state(false)
    let selected = $state<string[]>([])
    let ordering = $state(false)
    let draftOrder = $state<string[]>([])
    let sheet: HTMLDialogElement
    let panel = $state<Panel>()
    let folder = $state<Group>()
    let current = $state<ModuleRow>()
    let lastBatch = $state<{
        name: string
        scope: ModuleScope
        ids: string[]
        on: boolean
        remaining: number
    }>()
    const compact = $derived(width < 560)
    const chat = $derived(view === 'chat')
    const picker = $derived(view === 'select')
    const managing = $derived(view === 'manage')
    const filters = $derived<Filter[]>(chat
        ? ['all', 'applied', 'global', 'character', 'chat', 'integrated']
        : ['all', 'global', 'integrated', 'ungrouped'])
    const query = $derived(search.trim().toLocaleLowerCase())
    const filtered = $derived(!!query || filter !== 'all')
    const sortable = $derived(managing && !filtered && !alphabetical && !selecting)
    const groups = $derived(groupedModules(folders, alphabetical
        ? [...rows].sort((a, b) => a.name.localeCompare(b.name))
        : rows, t.ungrouped))
    const byId = $derived(new Map(rows.map(row => [row.id, row])))
    const orderRows = $derived(draftOrder.map(id => byId.get(id)).filter(Boolean))
    const scoped = $derived(groups.find(group => group.folder.id === folder?.id)?.items ?? [])
    $effect(() => {
        if (!lastBatch) return
        const timer = setTimeout(() => lastBatch = undefined, 6500)
        return () => clearTimeout(timer)
    })
    const visible = $derived.by(() => {
        const list = groups.map(({ folder, items }) => {
            const match = folder.name.toLocaleLowerCase().includes(query)
            const shown = items.filter(row => (
                filter === 'all' || (filter === 'ungrouped' ? !folder.id : row.scope[filter])
            ) && (match || (row.name + ' ' + row.description).toLocaleLowerCase().includes(query)))
            return { folder, items, shown }
        })
        return list.filter(group => group.shown.length || (!filtered && managing && (group.folder.id || rows.length)))
    })
    const shownIds = $derived(visible.flatMap(group => group.shown.map(row => row.id)))
    const allOpen = $derived(visible.every(group => !collapsed.includes(group.folder.id)))
    const allPicked = $derived(shownIds.length > 0 && shownIds.every(id => selected.includes(id)))
    const count = (n: number) => t.modules.replace('{0}', String(n))
    const activeCount = (items: ModuleRow[]) => items.filter(row => chat ? row.scope.applied : row.scope.global).length
    const groupIds = $derived(folders.map(group => group.id))
    const groupOrder = $derived(groups.flatMap(group => group.items.map(row => row.id)))
    const batchScopes = $derived<ModuleScope[]>(chat ? scopes : ['global'])

    function resetFilters() {
        search = ''
        filter = 'all'
    }
    function finishSelection() {
        selecting = false
        selected = []
    }
    function pick(ids: string[]) {
        const remove = ids.every(id => selected.includes(id))
        selected = remove ? selected.filter(id => !ids.includes(id)) : [...new Set([...selected, ...ids])]
    }
    function expand(id: string) {
        collapsed = collapsed.filter(value => value !== id)
    }
    function toggle(id: string) {
        if (collapsed.includes(id)) expand(id)
        else collapsed = [...collapsed, id]
    }
    async function show(next: Panel) {
        panel = next
        await tick()
        if (!sheet?.isConnected || panel !== next) return
        const target = sheet.querySelector('input') ?? sheet.querySelector('button')
        target?.focus({ preventScroll: true })
    }
    function close() {
        panel = undefined
        if (!selecting) selected = []
    }
    function dismissBackdrop() {
        if (panel === 'group' && (picking || JSON.stringify(draft) !== initialGroupDraft)) return
        close()
    }
    function chooseAction(action: CatalogAction) {
        close()
        send(action)
    }
    function changeScope(row: ModuleRow, scope: ModuleScope) {
        if (lastBatch?.scope === scope && lastBatch.ids.includes(row.id)) lastBatch = undefined
        batchVersion++
        send({ type: 'toggle', id: row.id, scope })
    }

    async function changeGroup(group: Group, items: ModuleRow[], scope: ModuleScope, on: boolean) {
        const changed = items.filter(row => row.scope[scope] !== on)
        if (!changed.length || !available.includes(scope)) return
        const ids = changed.map(row => row.id)
        if (panel === 'batch') close()
        const version = ++batchVersion
        lastBatch = undefined
        const applied = send({ type: 'scope', ids, scope, on })
        if (applied && !await applied) return
        const remaining = !on && chat ? ids.filter(id => byId.get(id)?.scope.applied).length : 0
        if (version === batchVersion) lastBatch = { name: group.name, scope, ids, on, remaining }
    }

    function undoBatch() {
        if (!lastBatch) return
        const { ids, scope, on } = lastBatch
        const restore = ids.filter(id => byId.get(id)?.scope[scope] === on)
        if (restore.length && available.includes(scope)) {
            send({ type: 'scope', ids: restore, scope, on: !on })
        }
        lastBatch = undefined
    }
    function editGroup(group?: Group) {
        folder = group ? $state.snapshot(group) : { id: '', name: '', color: 'blue', iconType: 'glyph' }
        draft = folderDraftFrom(folder, themeColors())
        initialGroupDraft = JSON.stringify(draft)
        picking = false
        show('group')
    }
    function inListOrder(ids: string[]) {
        if (ids.length < 2) return ids
        const picked = new Set(ids)
        return groupOrder.filter(id => picked.has(id))
    }
    function move(ids: string[], target: string, before?: string) {
        send({ type: 'move', ids: inListOrder(ids), folderId: target || undefined, before })
        expand(target)
        finishSelection()
    }
    function reorderGroup({ id, before }: Drop) {
        send({ type: 'groupOrder', ids: insertBefore(groupIds, id, before) })
    }
    function saveOrder() {
        send({ type: 'applyOrder', ids: draftOrder })
        ordering = false
    }
    function startOrder() {
        draftOrder = [...applyOrder]
        ordering = true
    }
    function submitGroup() {
        if (picking || !draft?.name.trim()) return
        const group = applyFolderDraft(folder, { ...draft, name: draft.name.trim() })
        if (draft.iconType === 'text') group.iconType = 'text'
        send({ type: 'saveGroup', group, ids: folder.id ? [] : inListOrder(selected) })
        resetFilters()
        finishSelection()
        close()
    }
</script>

{#snippet badge(group: Group, size = compact ? 36 : 42)}
    <FolderBadge appearance={resolveFolderAppearance(group)} image={group.imgFile} {size}/>
{/snippet}

{#snippet checkmark(on: boolean)}
    <span class="box" class:on>{#if on}<Check size={14} strokeWidth={3} />{/if}</span>
{/snippet}

{#snippet foldAll()}
    <button class="ib" disabled={filtered || !visible.length} title={allOpen ? t.collapse : t.expand}
        aria-label={allOpen ? t.collapse : t.expand}
        onclick={() => collapsed = allOpen ? visible.map(group => group.folder.id) : []}>
        {#if allOpen}<ChevronsDownUp size={18}/>{:else}<ChevronsUpDown size={18}/>{/if}
    </button>
{/snippet}

{#snippet scopeButtons(row: ModuleRow)}
    <div class="scopes" role="group" aria-label={row.name}>
        {#each scopes as scope}
            {@const on = row.scope[scope]}
            <button class="chip scope-chip" data-module-scope={scope} class:on aria-pressed={on} disabled={!available.includes(scope)}
                onclick={() => changeScope(row, scope)}>
                {@render checkmark(on)}{t[scope]}
            </button>
        {/each}
    </div>
{/snippet}

{#snippet entry(row: ModuleRow, group: Group)}
    {@const Icon = types[row.kind]}
    {@const picked = selecting && selected.includes(row.id)}
    <div data-item={row.id} data-module-scope-row={chat ? row.id : undefined} class="entry" class:picked class:scoped={chat}>
        {#if sortable}<span class="grip module-grip"><GripVertical size={16}/></span>{/if}
        <button class="identity" class:readonly={chat} disabled={chat || (managing && !selecting && row.kind === 'mcp')} aria-pressed={selecting ? picked : undefined}
            onclick={() => selecting ? pick([row.id]) : send({ type: picker ? 'select' : 'edit', id: row.id })}>
            {#if selecting}{@render checkmark(picked)}{/if}
            <span class="type"><Icon size={18}/></span>
            <span class="lines">
                <span class="name"><span class="clip" title={row.name}>{row.name}</span>
                    {#if row.scope.integrated}<span class="tag">{t.integrated}</span>{/if}
                </span>
                {#if !chat && row.description}<span class="meta clip" title={row.description}>{row.description}</span>{/if}
            </span>
            {#if picker}<span class="choose"><Check size={17}/></span>{/if}
        </button>
        {#if chat}
            {@render scopeButtons(row)}
        {:else if managing && !selecting}
            <button class="toggle" class:enabled={row.scope.global} role="switch" aria-checked={row.scope.global}
                aria-label={row.name + ' ' + t.global} title={t.global}
                onclick={() => changeScope(row, 'global')}>
                <span>{t.global}</span><span class="track"></span>
            </button>
            <button class="ib" aria-label={row.name + ' ' + t.more} onclick={() => {
                current = row
                folder = group
                show('rowMenu')
            }}><Ellipsis size={19}/></button>
        {/if}
    </div>
{/snippet}

{#snippet batchActions(group: Group, items: ModuleRow[], scope: ModuleScope, enabled: number)}
    <div class="batch-actions" role="group" aria-label={group.name + ' ' + t[scope]}>
        {#each [true, false] as on}
            {@const n = on ? items.length - enabled : enabled}
            <button class:turn-on={on} disabled={!n || !available.includes(scope)}
                title={(on ? t.turnOn : t.turnOff).replace('{0}', String(n))}
                onclick={() => changeGroup(group, items, scope, on)}>
                {on ? t.enable : t.disable}
            </button>
        {/each}
    </div>
{/snippet}

{#snippet folderSection(group: Group, items: ModuleRow[], shown: ModuleRow[])}
    {@const open = filtered || !collapsed.includes(group.id)}
    {@const appearance = resolveFolderAppearance(group)}
    <section data-item={group.id || undefined} class="section" style:--tint={appearance.stops?.[0] ?? folderTint(appearance.preset)}>
        <div class="heading">
            {#if sortable}
                <span class="grip folder-grip">{#if group.id}<GripVertical size={17}/>{/if}</span>
            {/if}
            <button class="group-label" aria-expanded={open} disabled={filtered} onclick={() => toggle(group.id)}>
                {@render badge(group)}
                <span class="lines">
                    <span class="name"><strong class="clip">{group.name}</strong>
                        <ChevronDown class={open ? '' : '-rotate-90'} size={16}/>
                    </span>
                    <span class="meta clip">{count(items.length)}{#if !picker} · {chat ? t.applied : t.global} {activeCount(items)}{/if}</span>
                </span>
            </button>
            {#if selecting}
                <button class="btn" disabled={!shown.length} onclick={() => pick(shown.map(row => row.id))}>
                    {shown.length && shown.every(row => selected.includes(row.id)) ? t.clear : t.selectAll}
                </button>
            {:else if !picker}
                {#if items.length && (chat || items.length !== shown.length)}
                    <button class="btn batch" aria-label={group.name + ' ' + t.batch} aria-haspopup="dialog"
                        onclick={() => { folder = group; show('batch') }}><SlidersHorizontal size={15}/>{t.batch}</button>
                {:else if items.length}
                    {@render batchActions(group, items, 'global', activeCount(items))}
                {/if}
                {#if !chat && group.id}
                    <button class="ib" aria-label={group.name + ' ' + t.more}
                        onclick={() => { folder = group; show('folderMenu') }}><Ellipsis size={19}/></button>
                {/if}
            {/if}
        </div>
        {#if open}
            <div class="entries" data-folder={group.id} use:moduleDrag={{
                kind: 'module', disabled: !sortable, drop: ({ id, target, before }) => move([id], target, before)
            }}>
                {#each shown as row (row.id)}
                    {@render entry(row, group)}
                {:else}
                    <button class="add-empty" onclick={() => send({ type:'create', folderId: group.id })}><Plus size={15}/>{t.add}</button>
                {/each}
            </div>
        {/if}
    </section>
{/snippet}

<div class="catalog" class:compact class:narrow={width < 440} class:chat class:picker bind:clientWidth={width}>
    {#if ordering}
        <div class="top">
            <div class="row">
                <button class="ib" aria-label={t.cancel} onclick={() => ordering = false}><ArrowLeft size={20}/></button>
                <h2>{t.order}</h2>
                <button class="btn" onclick={() => show('resetOrder')}><ListChecks size={16}/>{t.useList}</button>
            </div>
            <p class="info">{t.orderInfo}</p>
        </div>
        <div class="body" use:moduleDrag={{ kind: 'order', disabled: false, drop: ({ id, before }) => {
            draftOrder = insertBefore(draftOrder, id, before)
        } }}>
            {#each orderRows as row, i (row.id)}
                <div class="order-row" data-item={row.id}>
                    <span class="grip order-grip"><GripVertical size={16}/></span>
                    <span class="number">{i + 1}</span>
                    <span class="lines"><span class="clip name">{row.name}</span>
                        <span class="clip meta">{folders.find(f => f.id === row.folderId)?.name ?? t.ungrouped}</span>
                    </span>
                    <button class="ib" aria-label={row.name + ' ' + t.up} disabled={!i}
                        onclick={() => draftOrder = insertBefore(draftOrder, row.id, orderRows[i-1].id)}><ArrowUp size={17}/></button>
                    <button class="ib" aria-label={row.name + ' ' + t.down} disabled={i === orderRows.length - 1}
                        onclick={() => draftOrder = insertBefore(draftOrder, row.id, orderRows[i+2]?.id)}><ArrowDown size={17}/></button>
                </div>
            {/each}
        </div>
        <div class="foot">
            <button class="btn" onclick={() => ordering = false}>{t.cancel}</button>
            <button class="btn primary" onclick={saveOrder}>{t.save}</button>
        </div>
    {:else}
        <div class="top">
            {#if selecting}
                <div class="row selection">
                    <button class="ib" aria-label={t.cancel} onclick={finishSelection}><X size={20}/></button>
                    <b>{t.selected.replace('{0}', String(selected.length))}</b>
                    <button class="btn" onclick={() => pick(shownIds)}><CheckCheck size={16}/>{allPicked ? t.clear : t.selectAll}</button>
                    <button class="btn primary" disabled={!selected.length} onclick={() => show('move')}>
                        <FolderInput size={16}/>{t.move}
                    </button>
                </div>
            {:else}
                <div class="row title">
                    <h2>{picker ? language.applyModule : t.title}</h2><span class="meta">{rows.length}</span>
                    {#if !managing}
                        {#if chat}<button class="btn" onclick={onmanage}><Settings size={16}/>{t.manage}</button>{/if}
                        <button class="ib" aria-label={t.close} onclick={onclose}><X size={19}/></button>
                    {:else}
                        <button class="ib" aria-label={language.importModule} title={language.importModule} onclick={() => send({type: 'import'})}><Upload size={18}/></button>
                        <button class="ib" aria-label={addingMCP ? t.cancel : t.mcp} title={addingMCP ? t.cancel : t.mcp} onclick={() => send({type: 'mcp'})}>
                            {#if addingMCP}<X size={18}/>{:else}<Waypoints size={18}/>{/if}
                        </button>
                        <button class="btn order" aria-label={t.order} title={t.order} onclick={startOrder}><ListOrdered size={17}/>{#if !compact}{t.order}{/if}</button>
                        <button class="btn primary" aria-label={t.add} title={t.add} onclick={() => send({type: 'create'})}>
                            <Plus size={17}/>{#if !compact}{t.add}{/if}
                        </button>
                    {/if}
                </div>
                {#if chat}<p class="info">{t.chatInfo}</p>{/if}
            {/if}
            <div class="row tools">
                <label class="search">
                    <Search size={18}/><input type="search" placeholder={t.search} aria-label={t.search} bind:value={search} />
                </label>
                {#if picker}
                    {@render foldAll()}
                {:else if managing && !selecting}
                    <button class="btn" aria-label={t.newGroup} title={t.newGroup} onclick={() => editGroup()}>
                        <FolderPlus size={18}/>{#if !compact}{t.newGroup}{/if}
                    </button>
                    <button class="btn" aria-label={t.select} title={t.select} onclick={() => selecting = true}>
                        <ListChecks size={18}/>{#if !compact}{t.select}{/if}
                    </button>
                {/if}
            </div>
            {#if !picker}
                <div class="row filters">
                    <div class="tabs">
                        {#each filters as value}
                            <button class:on={filter === value} aria-pressed={filter === value} onclick={() => filter = value}>
                                {t[value]}
                            </button>
                        {/each}
                    </div>
                    {@render foldAll()}
                    <button class="sort" title={t.sort} aria-label={t.sort} class:sorted={alphabetical}
                        onclick={() => show('sort')}>
                        <ArrowUpDown size={15}/>{#if !compact}{alphabetical ? t.nameOrder : t.defaultOrder}{/if}
                    </button>
                </div>
            {/if}
        </div>

        {#key view}
            <div class="body">
                <div class="sections" use:moduleDrag={{ kind: 'folder', disabled: !sortable, drop: reorderGroup }}>
                    {#each visible.filter(g => g.folder.id) as g (g.folder.id)}
                        {@render folderSection(g.folder, g.items, g.shown)}
                    {/each}
                </div>
                {#each visible.filter(g => !g.folder.id) as g (g.folder.id)}
                    {@render folderSection(g.folder, g.items, g.shown)}
                {/each}
                {#if !visible.length}
                    <div class="empty">
                        <Package size={30}/>
                        {filtered ? t.noMatch : picker ? t.noApplicable : t.empty}
                        {#if filtered}<button class="btn" onclick={resetFilters}>{t.reset}</button>{/if}
                    </div>
                {/if}
            </div>
        {/key}
    {/if}

    {#if lastBatch && !ordering && !panel}
        <div class="batch-result">
            <div class="lines" role="status">
                <b class="clip">{lastBatch.name} · {t[lastBatch.scope]}</b>
                <span>{(lastBatch.on ? t.enabled : t.disabled).replace('{0}', String(lastBatch.ids.length))}</span>
                {#if chat && lastBatch.remaining}
                    <span class="meta">{t.otherScopes.replace('{0}', String(lastBatch.remaining))}</span>
                {/if}
            </div>
            <button onclick={undoBatch}><Undo2 size={16}/>{t.undo}</button>
            <button class="ib" aria-label={t.close} onclick={() => lastBatch = undefined}><X size={16}/></button>
        </div>
    {/if}
    <dialog open={!!panel} bind:this={sheet} aria-modal="true" aria-labelledby="module-sheet-heading"
        use:modalNavigation={{close, enabled: !!panel}}>
        {#if panel}
            {@const heading = {
                group: folder?.id ? t.groupEdit : t.newGroup, rowMenu: current?.name, folderMenu: folder?.name,
                move: t.toGroup, batch: t.batch, removeModule: t.remove, removeGroup: t.groupDelete,
                resetOrder: t.useList, sort: t.sort,
            }[panel]}
            <div class="sheet">
                <div class="sheet-title">
                    <h3 id="module-sheet-heading">{heading}</h3>
                    <button class="ib" aria-label={t.close} onclick={close}><X size={19}/></button>
                </div>
                {#if panel === 'batch'}
                    <div class="panel batch-panel">
                        <div class="row target">
                            {@render badge(folder)}
                            <span class="lines">
                                <b class="clip">{folder.name}</b>
                                <span class="meta">{t.groupSize.replace('{0}', String(scoped.length))}</span>
                            </span>
                        </div>
                        <div class="batch-rows">
                            {#each batchScopes as scope}
                                {@const Icon = scopeIcons[scope]}
                                {@const enabled = scoped.filter(row => row.scope[scope]).length}
                                <div class="batch-row">
                                    <span class="scope-name"><Icon size={17}/>{t[scope]}</span>
                                    <span class="scope-total" role="img" aria-label={t.onCount.replace('{0}', String(scoped.length)).replace('{1}', String(enabled))}>
                                        {enabled}<span>/{scoped.length}</span>
                                    </span>
                                    {@render batchActions(folder, scoped, scope, enabled)}
                                </div>
                            {/each}
                        </div>
                    </div>
                {:else if panel === 'group'}
                    <form onsubmit={event => { event.preventDefault(); submitGroup() }}>
                        <div class="panel">
                            <FolderAppearanceEditor bind:draft stored={folder} nameLabel={t.groupName} bind:picking/>
                        </div>
                        <div class="foot">
                            <button type="button" class="btn" onclick={close}>{t.cancel}</button>
                            <button class="btn primary" disabled={picking || !draft.name.trim()}>{folder.id ? t.save : t.create}</button>
                        </div>
                    </form>
                {:else if panel === 'move'}
                    <div class="options">
                        <button onclick={() => editGroup()}><FolderPlus size={18}/>{t.newGroup}</button>
                        {#each groups as target}
                            <button onclick={() => { move(selected, target.folder.id); close() }}>
                                {@render badge(target.folder, 34)}<span class="clip">{target.folder.name}</span>
                                <span class="meta">{target.items.length}</span>
                            </button>
                        {/each}
                    </div>
                {:else if panel === 'sort'}
                    <div class="options">
                        {#each [false,true] as alpha}
                            <button onclick={() => { alphabetical = alpha; close() }}>
                                {alpha ? t.nameOrder : t.defaultOrder}{#if alpha === alphabetical}<Check size={16}/>{/if}
                            </button>
                        {/each}
                    </div>

                {:else if panel === 'rowMenu' || panel === 'folderMenu'}
                    {@const isRow = panel === 'rowMenu'}
                    {@const ids = isRow ? scoped.map(row => row.id) : groupIds}
                    {@const id = isRow ? current.id : folder.id}
                    {@const index = ids.indexOf(id)}
                    <div class="options">
                        {#if isRow}
                            {#if current.kind !== 'mcp'}
                                <button onclick={() => chooseAction({ type: 'edit', id })}><Pencil size={17}/>{t.edit}</button>
                                <button onclick={() => chooseAction({ type: 'update', id })}><RefreshCw size={17}/>{language.risuNest.contentUpdate.updateAction}</button>
                                <button onclick={() => chooseAction({ type: 'export', id })}><Download size={17}/>{language.download}</button>
                                <button onclick={() => chooseAction({ type: 'convert', id })}><User size={17}/>{t.convert}</button>
                            {/if}
                            <button onclick={() => { selected = [id]; show('move') }}><FolderInput size={17}/>{t.toGroup}</button>
                        {:else}
                            <button onclick={() => editGroup(folder)}><Pencil size={17}/>{t.groupEdit}</button>
                            <button onclick={() => chooseAction({ type: 'create', folderId: id })}><Plus size={17}/>{t.add}</button>
                        {/if}
                        {#if sortable && ids.length > 1}
                            <hr/>
                            {#each [
                                { icon: ArrowUpToLine, label: t.first, dest: 0 },
                                { icon: ArrowUp, label: t.up, dest: index-1 },
                                { icon: ArrowDown, label: t.down, dest: index+1 },
                                { icon: ArrowDownToLine, label: t.last, dest: ids.length-1 },
                            ] as option, i}
                                {#if i === 1 || i === 2 || ids.length > 3}
                                    <button disabled={option.dest < 0 || option.dest >= ids.length || index === option.dest} onclick={() => {
                                        const before = ids[option.dest > index ? option.dest+1 : option.dest]
                                        if (isRow) move([id], folder.id, before)
                                        else reorderGroup({ id, target: '', before })
                                        close()
                                    }}><option.icon size={17}/>{option.label}</button>
                                {/if}
                            {/each}
                        {/if}
                        <hr/>
                        <button class="danger" onclick={() => show(isRow ? 'removeModule' : 'removeGroup')}>
                            <Trash2 size={17}/>{isRow ? t.remove : t.groupDelete}
                        </button>
                    </div>
                {:else}
                    <div class="panel">
                        {#if panel !== 'resetOrder'}<b>{panel === 'removeGroup' ? folder.name : current.name}</b>{/if}
                        <p>{panel === 'resetOrder' ? t.orderConfirm : panel === 'removeGroup'
                            ? t.groupDeleteInfo.replace('{0}', String(scoped.length)) : t.removeInfo}</p>
                    </div>
                    <div class="foot">
                        <button class="btn" onclick={close}>{t.cancel}</button>
                        <button class="btn" class:danger={panel !== 'resetOrder'} onclick={() => {
                            if (panel === 'resetOrder') draftOrder = groupOrder
                            else if (panel === 'removeGroup') send({ type: 'removeGroup', id: folder.id })
                            else send({ type: 'removeModule', id: current.id })
                            close()
                        }}>{panel === 'resetOrder' ? t.change : t.delete}</button>
                    </div>
                {/if}
            </div>
            <div class="backdrop" role="presentation" onclick={dismissBackdrop}></div>
        {/if}
    </dialog>
</div>
<style>
    .catalog {
        position:relative;
        --fg: var(--risu-theme-textcolor);
        --muted: var(--color-subtext);
        --line: var(--risu-theme-darkborderc);
        --edge: color-mix(in srgb, var(--fg) 10%, transparent);
        --fill: color-mix(in srgb, var(--fg) 5%, transparent);
        --active: var(--risu-theme-selected);
        --accent: var(--aurora-accent, color-mix(in srgb, var(--risu-theme-borderc) 38%, var(--fg)));
        --face: var(--risu-theme-bgcolor);
        --round: var(--radius-lg);
        color: var(--fg);
        background: var(--face);
        display:flex;
        flex-direction:column;
        min-height:0;
        height:100%;
        width:100%;
        font-size:14px;
        line-height:1.45;
    }
    .catalog :is(button, input) { font:inherit; color:inherit; }
    button {
        display:inline-flex;
        align-items:center;
        justify-content:center;
        gap:7px;
        background:none;
        border:0;
        padding:0;
        cursor:pointer;
        flex:none;
        border-radius:var(--round);
        transition:background-color .14s ease,color .14s ease;
        white-space:nowrap;
    }
    button:disabled { opacity:.4; cursor:default }
    button:focus-visible, input:focus-visible { outline:2px solid var(--accent); outline-offset:-2px }
    .catalog :global(svg) { flex:none }
    .catalog .ib, .catalog .sort { color:var(--muted); min-height:36px; min-width:36px }
    .catalog .title h2 { margin-right:0; flex:none }
    .catalog .title .meta { margin-right:auto }
    .catalog .title, .selection { flex-wrap:wrap }
    .selection b { min-width:max-content }
    .catalog .sort { font-size:13px; padding:0 9px }
    .catalog .sort.sorted { color:var(--accent); background:var(--fill) }
    .catalog .btn { min-height:36px; border:1px solid var(--line); padding:0 12px; font-weight:500 }
    .catalog .primary { background:var(--accent); color:var(--risu-theme-darkbg); border-color:transparent; font-weight:700 }
    .catalog .danger { color:var(--risu-theme-draculared) }
    .row, .foot, .sheet-title, .order-row { display:flex; align-items:center; gap:8px; min-width:0 }
    .top { padding:20px 22px 10px; border-bottom:1px solid var(--edge); display:grid; gap:12px; flex:none }
    h2, h3, p { margin:0 }
    h2, h3, .selection b { flex:1; min-width:0; font-weight:700 }
    h2 { font-size:23px; display:flex; align-items:center; gap:9px; letter-spacing:-.04em }
    .title { margin-bottom:5px }
    .info { font-size:13px; color:var(--muted); word-break:keep-all; line-height:1.65 }
    .title + .info { margin-top:-10px }
    .catalog .search { height:40px; display:flex; flex:1; align-items:center; gap:9px; min-width:0; padding:0 12px; border:1px solid var(--line); border-radius:var(--round); color:var(--muted); background:var(--risu-theme-darkbg) }
    .search:focus-within { border-color:var(--accent) }
    .catalog input { color:var(--fg); background:transparent; flex:1; min-width:0; font-size:15px; border:0; outline:0; padding:0 }
    .search input::placeholder { color:var(--muted); opacity:1 }
    .tools .btn { height:40px }
    .filters { gap:3px; margin:0 -4px }
    .tabs { display:flex; align-items:center; flex:1; gap:3px; overflow:auto; scrollbar-width:none; min-width:0 }
    .catalog .tabs button { font-size:14px; border-radius:999px; color:var(--muted); min-height:34px; padding:0 13px }
    .catalog .tabs .on { color:var(--fg); background:var(--active); font-weight:600 }
    .body { padding:12px 20px 28px; flex:1; overflow-y:auto; overscroll-behavior:contain; scrollbar-width:thin; min-height:0 }
    .section { --tint:var(--risu-theme-borderc); margin:0 0 8px; border-radius:var(--radius-xl) }
    .heading, .entry { display:flex; align-items:center; min-width:0; min-height:62px; gap:6px; padding:4px 5px; border-radius:var(--round) }
    .heading { padding-block:7px; background:var(--fill) }
    .catalog .group-label, .catalog .identity { display:flex; align-items:center; gap:12px; min-width:0; text-align:left; flex:1; min-height:46px; white-space:normal }
    .group-label:disabled, .identity:disabled { opacity:1 }
    .chat .heading, .heading:not(:has(.grip)) { padding-inline:10px }
    .catalog .batch { font-size:13px; min-height:32px; padding:0 10px; margin-inline:4px; gap:6px; border-color:color-mix(in srgb,var(--fg) 19%,transparent) }
    .lines { display:flex; flex-direction:column; flex:1; min-width:0; gap:3px }
    .name { display:flex; align-items:center; gap:7px; min-width:0; font-weight:600; font-size:14px }
    .name strong { font-size:15px }
    .name :global(svg) { color:var(--muted) }
    .clip { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0 }
    .meta { font-size:12px; color:var(--muted); font-weight:400 }
    .tag { font-size:11px; background:var(--fill); color:var(--muted); padding:2px 6px; border-radius:var(--radius-md); white-space:nowrap }
    .entries { border-left:3px solid color-mix(in srgb,var(--tint) 42%,var(--edge)); padding:0 0 0 8px; margin:4px 0 12px 25px; min-height:44px }
    .type, .number { display:grid; place-items:center; flex:none; width:34px; height:34px; background:var(--fill); color:var(--muted); border-radius:var(--round) }
    .entry { min-height:58px; position:relative }
    .catalog.picker .entry { padding:0 }
    .catalog.picker .identity { align-self:stretch; padding:7px 10px }
    .choose { display:grid; place-items:center; width:28px; height:28px; color:var(--accent); border-radius:50%; background:var(--fill) }
    .identity:is(:hover,:focus-visible) .choose { color:var(--face); background:var(--accent) }
    .entry + .entry::before { content:""; position:absolute; top:0; left:30px; right:6px; border-top:1px solid var(--edge); pointer-events:none }
    .entry.picked { background:color-mix(in srgb,var(--active) 66%,transparent) }
    .grip { align-self:stretch; min-width:22px; display:grid; place-items:center; cursor:grab; touch-action:none; color:var(--muted); opacity:.7; user-select:none }
    .grip:empty { cursor:auto; touch-action:auto }
    .catalog :global(.module-ghost) { background:var(--active); opacity:.58 }
    .catalog .toggle { gap:9px; color:var(--muted); font-size:12px; min-height:40px; padding:0 4px }
    .track { width:34px; height:20px; border-radius:var(--radius-track); background:color-mix(in srgb,var(--fg) 24%,var(--face)); padding:3px; display:block }
    .track::after { content:""; display:block; border-radius:50%; width:14px; height:14px; background:var(--fg); transition:transform .17s }
    .enabled .track { background:var(--accent) }
    .enabled .track::after { transform:translateX(14px); background:var(--face) }
    .catalog .enabled { color:var(--accent) }
    .catalog .add-empty { min-height:44px; width:100%; color:var(--muted) }
    .empty { display:flex; align-items:center; justify-content:center; gap:12px; min-height:180px; flex-direction:column; color:var(--muted) }
    .scopes { display:flex; gap:5px }
    .catalog .chip { border:1px solid var(--edge); color:var(--muted); min-height:36px; min-width:80px; font-size:13px; gap:6px }
    .catalog .chip.on { color:var(--fg); background:color-mix(in srgb,var(--accent) 13%,transparent); border-color:color-mix(in srgb,var(--accent) 52%,transparent) }
    .box { display:grid; place-items:center; flex:none; height:17px; width:17px; border:1.5px solid var(--muted); border-radius:var(--radius-check) }
    .box.on { background:var(--accent); border-color:var(--accent); color:var(--face) }
    .order-row { min-height:57px; border-bottom:1px solid var(--edge) }
    .number { font-variant-numeric:tabular-nums; font-size:13px }
    .catalog dialog[open] { position:fixed; inset:0; z-index:5; display:grid; place-items:center; margin:0; padding:0; border:0; background:rgb(0 0 0 / .52); color:var(--fg); width:100%; height:100%; max-width:none; max-height:none; overflow:hidden }
    .catalog .backdrop { position:absolute; inset:0; cursor:default; background:none; touch-action:none }
    .sheet { position:relative; z-index:1; width:min(408px, calc(100vw - 24px)); background:var(--face); border:1px solid var(--line); border-radius:var(--radius-2xl); box-shadow:0 18px 72px rgb(0 0 0 / .3); overflow:auto; max-height:90dvh; overscroll-behavior:contain }
    .sheet-title { padding:14px 14px 10px 20px; position:sticky; top:0; background:var(--face); z-index:1 }
    h3 { font-size:17px; overflow-wrap:anywhere }
    .panel { padding:4px 20px 18px; display:grid; gap:14px; overflow-wrap:anywhere }
    .target { gap:12px }
    .foot { justify-content:flex-end; padding:14px 20px; border-top:1px solid var(--edge); flex:none }
    .foot .btn { min-width:80px; height:40px }
    .sheet form .foot { position:sticky; bottom:0; background:var(--face); z-index:1 }
    .sheet:has(form) { scroll-padding-block:56px 70px }
    .batch-actions { display:flex; align-items:center; gap:6px }
    .catalog .batch-actions button {
        font-size:13px;
        font-weight:500;
        padding:0 11px;
        min-height:38px;
        border:1px solid color-mix(in srgb,var(--fg) 20%,transparent);
    }
    .catalog .batch-actions .turn-on:not(:disabled) {
        color:var(--accent);
        background:color-mix(in srgb,var(--accent) 10%,transparent);
        border-color:color-mix(in srgb,var(--accent) 35%,transparent);
    }
    .catalog .batch-actions button:enabled:hover { background:var(--active); color:var(--fg) }
    .heading .batch-actions { margin-inline:3px }
    .catalog .heading .batch-actions button { min-height:32px; font-size:13px; padding:0 10px }
    .batch-panel { gap:12px; padding-bottom:12px }
    .batch-panel .target { padding-bottom:3px }
    .batch-row { display:flex; align-items:center; min-height:60px; border-top:1px solid var(--edge); gap:9px; flex-wrap:wrap; padding-block:6px }
    .scope-name { display:flex; gap:8px; align-items:center; font-weight:600; white-space:nowrap; min-width:calc(3em + 25px) }
    .scope-name :global(svg) { color:var(--muted) }
    .scope-total { font-size:13px; font-variant-numeric:tabular-nums; margin-right:auto }
    .scope-total span { color:var(--muted); margin-left:2px }
    .batch-result {
        position:absolute;
        left:50%;
        bottom:14px;
        transform:translateX(-50%);
        z-index:4;
        display:flex;
        align-items:center;
        width:max-content;
        max-width:calc(100% - 20px);
        gap:5px;
        padding:10px 6px 10px 15px;
        font-size:13px;
        border:1px solid var(--line);
        border-radius:var(--radius-xl);
        background:var(--risu-theme-darkbg);
        box-shadow:0 8px 28px rgb(0 0 0 / .27);
    }
    .batch-result .lines { margin-right:10px; gap:1px; word-break:keep-all }
    .catalog .batch-result button:not(.ib) { min-height:40px; font-weight:600; color:var(--accent); padding:0 5px }
    .options { display:grid; grid-template-columns:minmax(0,1fr); padding:0 10px 12px; gap:2px }
    .options .meta { margin-left:auto }
    .options button { min-height:44px; padding:6px 11px; gap:12px; justify-content:flex-start; white-space:normal; text-align:left; overflow-wrap:anywhere }
    .options hr { margin:5px 0; border-color:var(--edge) }
    @media (hover:hover) {
        .entry:hover, .order-row:hover, .ib:hover:not(:disabled), .sort:hover, .btn:hover:not(:disabled,.primary), .options button:hover:not(:disabled), .chip:hover:not(.on), .group-label:hover:not(:disabled) { background:var(--fill); color:var(--fg) }
        .primary:hover:not(:disabled) { filter:brightness(1.1) }
        .tabs button:hover { color:var(--fg) }
        .grip:hover { opacity:1 }
    }
    .compact .top { padding:13px 12px 7px; gap:9px }
    .compact h2 { font-size:20px; gap:6px }
    .compact .title { margin-bottom:3px }
    .compact .body { padding:9px 9px 18px }
    .compact .row { gap:6px }
    .compact .btn { font-size:13px; padding:0 9px; gap:5px }
    .compact .tools .btn { width:40px }
    .compact .tabs { gap:0 }
    .compact .tabs button { padding:0 9px; font-size:13px }
    .compact .filters { gap:0; margin:0 -2px }
    .compact .search input { font-size:16px }
    .compact .heading, .compact .entry { gap:2px; padding-inline:2px }
    .compact .group-label, .compact .identity { gap:8px }
    .compact .grip { min-width:22px }
    .compact .batch { font-size:12px; margin:0; padding:0 8px; min-height:36px }
    .compact .heading .batch-actions { gap:4px; margin:0 }
    .catalog.compact .heading .batch-actions button { padding:0 7px; font-size:12px; min-height:36px }
    .compact .batch-panel { padding-inline:15px }
    .compact .batch-row { gap:6px }
    .compact .scope-name { gap:6px; font-size:13px }
    .compact .batch-row button { min-height:41px; padding:0 9px }
    .narrow .heading { flex-wrap:wrap; row-gap:6px }
    .narrow .heading .batch-actions { order:1; flex-basis:100%; padding:0 6px 3px }
    .narrow .heading .batch-actions button { flex:1 }
    .compact .entries { margin:4px 0 9px 10px; padding-left:3px; border-left-width:2px }
    .compact .entry .type { display:none }
    .compact .identity { padding:0 4px }
    .catalog.compact .toggle { padding-inline:4px; font-size:11px; flex-direction:column-reverse; gap:2px; min-height:46px }
    .compact .scoped { display:block; padding:6px 5px 10px }
    .compact .scoped .identity { min-height:32px; width:100% }
    .compact .scoped .scopes { margin-top:4px }
    .compact .chip { flex:1; min-height:39px; min-width:0 }
    .compact.chat .heading, .compact .heading:not(:has(.grip)) { padding-inline:7px }
    .compact .entry + .entry::before { left:8px }
    .compact .sheet { align-self:end; width:min(100vw, 390px); border-bottom:0; border-radius:var(--radius-2xl) var(--radius-2xl) 0 0; padding-bottom:env(safe-area-inset-bottom,0px) }
    .compact .sheet-title::before { content:''; width:36px; height:4px; border-radius:18px; background:var(--line); position:absolute; left:calc(50% - 18px); top:7px }
</style>
