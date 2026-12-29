<script lang="ts">
    import { language } from "src/lang";
    
    import { presetEditorDBState as DBState } from 'src/ts/storage/presetEditor.svelte';
    import Button from "src/lib/UI/GUI/Button.svelte";
    import ModuleMenu from "src/lib/Setting/Pages/Module/ModuleMenu.svelte";
    import { exportModule, exportModuleLegacy, importModule } from "src/ts/process/modules";
    import ModuleCatalog from "./catalog/ModuleCatalog.svelte";
    import { applyModuleOrder, moduleGroups, moduleRows, moveModules, orderedRecords, type CatalogAction } from './catalog/moduleCatalog'
    import { withModules } from 'src/ts/process/moduleSelection'
    import { onDestroy } from "svelte";
    import { v4 } from "uuid";
    import { alertError, alertNormal, alertSelect } from "src/ts/alert";
    import { importMCPModule } from "src/ts/process/mcp/mcp";
    import { forgetLocalMCPApproval } from "src/ts/process/mcp/stdioApproval";
    import { convertModuleToCharacter } from "src/ts/interchangeability";
    import { commitDetachedCharacter } from "src/ts/characters";
    import { commitModuleCharacterConversion } from "./moduleCharacterConversion";
    import { collectOwnedAssetKeys, scheduleDeletedOwnerAssetCleanup } from "src/ts/storage/deletedOwnerAssetCleanup";
    import { assetAliasCleanupTarget } from "src/ts/storage/persistentDataRuntime.svelte";
    let mode = $state(0)
    let editModuleId = $state('')
    const editIndex = $derived(DBState.db.modules.findIndex(module => module.id === editModuleId))
    const currentModule = $derived(DBState.db.modules[editIndex])
    let collapsed = $state<string[]>([])
    const folders = $derived(moduleGroups(DBState.db.moduleFolders))
    const rows = $derived(moduleRows(DBState.db, DBState.db))
    // The first start of a local server can take minutes.
    let addingMCP = $state.raw<AbortController>()
    onDestroy(() => addingMCP?.abort())

    $effect(() => {
        if (mode !== 0 && !currentModule) mode = 0
    })

    async function handle(action: CatalogAction) {
        const db = DBState.db
        const modules = db.modules
        const module = 'id' in action ? modules.find(item => item.id === action.id) : undefined
        const started = Date.now()
        switch (action.type) {
            case 'toggle':
                if (module) db.enabledModules = withModules(db.enabledModules, [module.id], !db.enabledModules.includes(module.id))
                return
            case 'scope':
                db.enabledModules = withModules(db.enabledModules, action.ids, action.on)
                return
            case 'move':
                if (action.folderId && !folders.some(group => group.id === action.folderId)) return
                moveModules(db, action.ids, action.folderId, action.before)
                return
            case 'groupOrder':
                db.moduleFolders = orderedRecords(db.moduleFolders ?? [], action.ids)
                return
            case 'applyOrder':
                applyModuleOrder(db, action.ids)
                return
            case 'saveGroup': {
                const { group, ids } = action
                if (group.id) {
                    const old = db.moduleFolders?.find(item => item.id === group.id)
                    if (!old) return
                    db.moduleFolders = db.moduleFolders.map(item => item.id === group.id ? group : item)
                    if (old.imgFile && old.imgFile !== group.imgFile) {
                        scheduleDeletedOwnerAssetCleanup([old.imgFile], started, 'module-group-image', assetAliasCleanupTarget)
                    }
                } else {
                    const id = v4()
                    db.moduleFolders = [...(db.moduleFolders ?? []), { ...group, id }]
                    if (ids.length) moveModules(db, ids, id)
                }
                return
            }
            case 'removeGroup': {
                const old = db.moduleFolders?.find(group => group.id === action.id)
                if (!old) return
                db.moduleFolders = db.moduleFolders.filter(group => group.id !== action.id)
                for (const item of modules) if (item.folderId === action.id) delete item.folderId
                collapsed = collapsed.filter(id => id !== action.id)
                if (old.imgFile) scheduleDeletedOwnerAssetCleanup([old.imgFile], started, 'module-group-delete', assetAliasCleanupTarget)
                return
            }
            case 'create': {
                const id = v4()
                modules.push({ id, name: '', description: '', ...(action.folderId && { folderId: action.folderId }) })
                editModuleId = id
                mode = 1
                return
            }
            case 'edit':
                if (!module || module.mcp) return
                editModuleId = module.id
                mode = 2
                return
            case 'import':
                await importModule()
                return
            case 'mcp':
                if (addingMCP) return addingMCP.abort()
                addingMCP = new AbortController()
                try {
                    await importMCPModule(addingMCP.signal)
                } finally {
                    addingMCP = undefined
                }
                return
            case 'convert': {
                if (!module || module.mcp) return
                const char = convertModuleToCharacter(module)
                await commitModuleCharacterConversion(char, {
                    commit: commitDetachedCharacter,
                    onSuccess: () => alertNormal(language.successfullyConverted),
                    onError: alertError,
                })
                return
            }
            case 'update': {
                if (!module || module.mcp) return
                const { importAsContentUpdate } = await import('src/ts/contentUpdate/flow.svelte')
                await importAsContentUpdate('module', module.id, () => importModule())
                return
            }
            case 'export': {
                if (!module || module.mcp) return
                const format = await alertSelect([`CharX (${language.recommended})`, 'RisuM (Legacy)'])
                if (format === '0') await exportModule(module)
                else if (format === '1') await exportModuleLegacy(module)
                return
            }
            case 'removeModule': {
                if (!module) return
                const keys = collectOwnedAssetKeys(module)
                db.enabledModules = db.enabledModules.filter(id => id !== module.id)
                db.modules = modules.filter(item => item.id !== module.id)
                if (db.moduleDisplayOrder) db.moduleDisplayOrder = db.moduleDisplayOrder.filter(id => id !== module.id)
                scheduleDeletedOwnerAssetCleanup(keys, started, 'module-delete', assetAliasCleanupTarget)
                if (module.mcp?.url) {
                    await forgetLocalMCPApproval(module.mcp.url, db.modules.flatMap(item => item.mcp?.url ? [item.mcp.url] : []))
                }
            }
        }
    }

    function send(action: CatalogAction) {
        void handle(action).catch(alertError)
    }
</script>
{#if mode === 0}
    <div class="min-h-0 flex-1 w-full overflow-hidden" style="height: min(80dvh, 64rem)">
        <ModuleCatalog view="manage" {rows} {folders} bind:collapsed {send}
            applyOrder={DBState.db.modules.map(module => module.id)} addingMCP={!!addingMCP}/>
    </div>
{:else if mode === 1 && currentModule}
    <h2 class="mb-2 text-2xl font-bold mt-2">{language.createModule}</h2>
    <ModuleMenu bind:currentModule={DBState.db.modules[editIndex]}/>
    <Button className="mt-6" onclick={() => {
        mode = 0
    }}>{language.createModule}</Button>
{:else if mode === 2 && currentModule}
    <h2 class="mb-2 text-2xl font-bold mt-2">{language.editModule}</h2>
    <ModuleMenu bind:currentModule={DBState.db.modules[editIndex]}/>
    {#if currentModule.name !== ''}
        <Button className="mt-6" onclick={() => {
            mode = 0
        }}>{language.editModule}</Button>
    {/if}
{/if}
