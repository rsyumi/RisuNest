import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mount, tick, unmount } from 'svelte'
import { languageEnglish } from 'src/lang/en'
import { DBState } from 'src/ts/stores.svelte'
import ModuleSettings from './ModuleSettings.svelte'
import ModuleChatMenu from './ModuleChatMenu.svelte'
import ModuleCatalog from './catalog/ModuleCatalog.svelte'
import { moduleGroups, moduleRows, type CatalogAction } from './catalog/moduleCatalog'
import { importRegex } from 'src/ts/process/scripts'
const labels = languageEnglish.risuNest.moduleCatalog

vi.mock('src/ts/stores.svelte', () => {
    const DBState = $state({ db: { modules: [], enabledModules: [] } })
    return { DBState }
})
const downloads = vi.hoisted(() => ({
    select: vi.fn<() => Promise<string>>(),
    charx: vi.fn(),
    risum: vi.fn(),
}))
vi.mock('src/ts/process/modules', () => ({ exportModule: downloads.charx, exportModuleLegacy: downloads.risum }))
vi.mock('src/ts/gui/tooltip', () => ({ tooltip: () => {} }))
vi.mock('src/ts/alert', () => ({ alertConfirm: vi.fn(async () => true), alertError: vi.fn(), alertSelect: downloads.select }))
vi.mock('src/ts/storage/database.svelte', () => ({ saveImage: vi.fn() }))
const mcp = vi.hoisted(() => ({ importMCPModule: vi.fn() }))
vi.mock('src/ts/process/mcp/mcp', () => mcp)
vi.mock('src/ts/interchangeability', () => ({}))
vi.mock('src/ts/characters', () => ({}))
vi.mock('src/lib/SideBars/LoreBook/LoreBookList.svelte', () => ({ default: () => {} }))
vi.mock('src/lib/SideBars/Scripts/RegexList.svelte', () => ({ default: () => {} }))
vi.mock('src/lib/SideBars/Scripts/TriggerList.svelte', () => ({ default: () => {} }))
vi.mock('src/lib/UI/GUI/TextAreaInput.svelte', () => ({ default: () => {} }))
vi.mock('src/lib/Others/Help.svelte', () => ({ default: () => {} }))
// The editor itself is covered by ToggleDefinitionEditor.svelte.test.ts; here it exposes what it receives.
const toggleEditor = vi.hoisted(() => ({ props: {} as { value?: unknown, onChange?: (value: string) => void } }))
vi.mock('src/lib/UI/ToggleDefinitionEditor.svelte', () => ({
    default: (_anchor: unknown, props: typeof toggleEditor.props) => { toggleEditor.props = props },
}))
vi.mock('src/lib/Gallery/AssetGallery.svelte', () => ({ default: () => {} }))
vi.mock('src/ts/process/lorebook.svelte', () => ({}))
vi.mock('src/ts/globalApi.svelte', () => ({}))
vi.mock('src/ts/process/scripts', () => ({ importRegex: vi.fn() }))
vi.mock('src/ts/util', () => ({}))
vi.mock('src/ts/platform', async () => (await import('src/ts/platform.testSupport')).platformModule({ runtime: 'tauri', os: 'windows' }))
const core = vi.hoisted(() => ({ invoke: vi.fn(async () => ({})) }))
vi.mock('@tauri-apps/api/core', async (importOriginal) => ({ ...await importOriginal<typeof import('@tauri-apps/api/core')>(), invoke: core.invoke }))
const runtime = vi.hoisted(() => ({ flushPendingData: vi.fn(async (_reason: string) => {}) }))
vi.mock('src/ts/storage/persistentDataRuntime.svelte', async () => {
    const { createAssetAliasCleanupTarget } = await import('src/ts/storage/deletedOwnerAssetCleanup.testSupport')
    return { ...runtime, assetAliasCleanupTarget: () => createAssetAliasCleanupTarget(runtime.flushPendingData) }
})

let instance: ReturnType<typeof mount>
beforeEach(() => {
    DBState.db = { modules: [], enabledModules: [] } as any
    vi.clearAllMocks()
})
afterEach(async () => {
    if (instance) await unmount(instance)
    instance = undefined as never
    document.body.replaceChildren()
})

function byLabel(label: string) {
    return [...document.querySelectorAll('button')].find(button => button.getAttribute('aria-label') === label)!
}

function action(label: string) {
    return [...document.querySelectorAll('button')].find(button => button.textContent.trim() === label)!
}

async function requestRemoval(name: string) {
    byLabel(name + ' ' + labels.more).click()
    await tick()
    action(labels.remove).click()
    await tick()
}

it('sends row commands for the chosen module and offers only supported actions on MCP connections', async () => {
    const modules = [
        { id: 'm', name: 'Example', description: '', folderId: 'group' },
        { id: 'c', name: 'Connection', description: '', mcp: { url: 'stdio:test' } },
    ]
    const sent: CatalogAction[] = []
    instance = mount(ModuleCatalog, { target: document.body, props: {
        view: 'manage', rows: moduleRows({ modules }, {}), folders: moduleGroups([{ id: 'group', name: 'Group' }]),
        applyOrder: ['m', 'c'], send: (value: CatalogAction) => { sent.push(value) },
    } })
    await tick()
    const commands = [
        [languageEnglish.editModule, 'edit'],
        [languageEnglish.risuNest.contentUpdate.updateAction, 'update'],
        [languageEnglish.download, 'export'],
        [labels.convert, 'convert'],
    ] as const
    for (const [label, type] of commands) {
        byLabel('Example ' + labels.more).click()
        await tick()
        action(label).click()
        await tick()
        expect(sent.pop()).toEqual({ type, id: 'm' })
        expect(document.querySelector('dialog[open]')).toBeNull()
    }
    byLabel('Connection ' + labels.more).click()
    await tick()
    for (const [label] of commands) expect(action(label)).toBeUndefined()
    expect(action(labels.toGroup)).toBeDefined()
    expect(action(labels.remove)).toBeDefined()
})

it.each([
    ['cancel', ''],
    ['CharX', '0'],
    ['RisuM', '1'],
])('exports only the explicitly selected module format (%s)', async (choice, response) => {
    const module = { id: 'm', name: 'Example', description: '' }
    DBState.db.modules = [module]
    downloads.select.mockResolvedValueOnce(response)
    instance = mount(ModuleSettings, { target: document.body })
    await tick()
    byLabel(module.name + ' ' + labels.more).click()
    await tick()
    action(languageEnglish.download).click()
    await tick()
    expect(downloads.select).toHaveBeenCalled()
    if (choice === 'CharX') expect(downloads.charx).toHaveBeenCalledWith(module)
    else expect(downloads.charx).not.toHaveBeenCalled()
    if (choice === 'RisuM') expect(downloads.risum).toHaveBeenCalledWith(module)
    else expect(downloads.risum).not.toHaveBeenCalled()
})

it('keeps a modified group open on an outside click until the user saves or cancels', async () => {
    DBState.db.moduleFolders = [{ id: 'group', name: 'Original' }]
    instance = mount(ModuleSettings, { target: document.body })
    await tick()
    const openEditor = async () => {
        byLabel('Original ' + labels.more).click()
        await tick()
        action(labels.groupEdit).click()
        await tick()
    }
    const outside = () => document.querySelector<HTMLElement>('dialog .backdrop')!.click()
    await openEditor()
    outside()
    await tick()
    expect(document.querySelector('dialog[open]')).toBeNull()
    await openEditor()
    const name = document.querySelector<HTMLInputElement>('dialog input')!
    name.value = 'Edited'
    name.dispatchEvent(new Event('input', { bubbles: true }))
    await tick()
    outside()
    await tick()
    expect(document.querySelector<HTMLInputElement>('dialog[open] input')?.value).toBe('Edited')
    expect(DBState.db.moduleFolders[0].name).toBe('Original')
    action(languageEnglish.cancel).click()
    await tick()
    expect(document.querySelector('dialog[open]')).toBeNull()
    expect(DBState.db.moduleFolders[0].name).toBe('Original')
})

it('lets the character picker search collapsed groups and choose a single applicable module in display order', async () => {
    const db = DBState.db
    db.moduleFolders = [{ id: 'f', name: 'Style' }, { id: 'g', name: 'Other' }]
    db.modules = ['Alpha', 'Beta', 'Gamma'].map(name => ({
        id: name.toLowerCase(), name, description: '', folderId: name === 'Gamma' ? undefined : 'f',
        regex: [{ comment: name, in: '', out: '', type: 'editinput' }],
    }))
    db.modules.push({ id: 'theme', name: 'Theme', description: '', folderId: 'g', backgroundEmbedding: 'body {}' })
    db.moduleDisplayOrder = ['gamma', 'beta', 'alpha']
    db.enabledModules = ['alpha']
    const before = JSON.stringify(db)
    let result: string | undefined
    instance = mount(ModuleChatMenu, { target: document.body, props: { close: (id: string) => { result = id } } })
    await tick()
    const entries = () => [...document.querySelectorAll<HTMLElement>('.entry')].map(el => el.dataset.item)
    expect(entries()).toEqual(['beta', 'alpha', 'gamma'])
    expect(document.querySelector('[role="switch"], .batch-actions, .grip')).toBeNull()
    expect(document.querySelector('[data-folder="g"]')).toBeNull()
    byLabel(labels.collapse).click()
    await tick()
    expect(entries()).toEqual([])
    const search = document.querySelector<HTMLInputElement>('input[type="search"]')!
    search.value = 'Style'
    search.dispatchEvent(new Event('input', { bubbles: true }))
    await tick()
    expect(entries()).toEqual(['beta', 'alpha'])
    document.querySelector<HTMLButtonElement>('.entry button')!.click()
    await tick()
    expect(result).toBe('beta')
    expect(JSON.stringify(db)).toBe(before)
})

it('can cancel the character picker when no installed module can be applied', async () => {
    DBState.db.modules = [{ id: 'theme', name: 'Theme', description: '', backgroundEmbedding: 'body {}' }]
    let result: string | undefined
    instance = mount(ModuleChatMenu, { target: document.body, props: { close: (id: string) => { result = id } } })
    await tick()
    expect(document.body.textContent).toContain(labels.noApplicable)
    byLabel(languageEnglish.close).click()
    expect(result).toBe('')
})

it('groups modules independently of run order and keeps the custom list after changing that order', async () => {
    const db = DBState.db
    db.moduleFolders = [{id:'f', name:'First group'}, {id:'g', name:'Other group'}]
    db.modules = ['A','B','C'].map(id => ({ id, name:id, description:'', folderId: id === 'C' ? 'missing' : 'f' }))
    db.enabledModules = ['A']
    instance = mount(ModuleSettings, { target: document.body })
    await tick()
    const list = () => [...document.querySelectorAll<HTMLElement>('.entry')].map(el => el.dataset.item)
    const menu = async (name: string, command: string) => {
        byLabel(name + ' ' + labels.more).click()
        await tick()
        action(command).click()
        await tick()
    }
    await menu('B', labels.up)
    expect(list()).toEqual(['B', 'A', 'C'])
    expect(db.moduleDisplayOrder).toEqual(['B', 'A', 'C'])
    expect(db.modules[0]).toEqual({ id: 'A', name: 'A', description: '', folderId: 'f' })
    expect(db.modules.map(item => item.id)).toEqual(['A','B','C'])
    action(labels.enable).click()
    await tick()
    expect(db.enabledModules).toEqual(['A','B'])
    action(labels.undo).click()
    await tick()
    expect(db.enabledModules).toEqual(['A'])
    await menu('C', labels.toGroup)
    const group = [...document.querySelectorAll<HTMLButtonElement>('dialog button')].find(button => button.textContent.includes('Other group'))!
    group.click()
    await tick()
    expect(db.modules[2].folderId).toBe('g')
    await menu('Other group', labels.up)
    expect(db.moduleFolders.map(item => item.id)).toEqual(['g','f'])
    expect(list()).toEqual(['C','B','A'])
    expect(db.modules.map(item => item.id)).toEqual(['A','B','C'])
    byLabel(labels.order).click()
    await tick()
    byLabel('A ' + labels.down).click()
    await tick()
    action(labels.save).click()
    await tick()
    expect(db.modules.map(item => item.id)).toEqual(['B','A','C'])
    expect(list()).toEqual(['C','B','A'])
    await menu('First group', labels.groupDelete)
    action(labels.delete).click()
    await tick()
    expect(db.modules.map(item => item.folderId)).toEqual([undefined, undefined, 'g'])
    expect(db.enabledModules).toEqual(['A'])
})

it('creates one module and keeps the same record when creation finishes', async () => {
    instance = mount(ModuleSettings, { target: document.body })
    byLabel(labels.add).click()
    await tick()
    expect(DBState.db.modules).toHaveLength(1)
    const module = DBState.db.modules[0]
    module.name = 'Synthetic module'
    const finish = [...document.querySelectorAll('button')].find(button => button.textContent === languageEnglish.createModule)!
    finish.click()
    await tick()
    expect(DBState.db.modules).toHaveLength(1)
    expect(DBState.db.modules[0]).toBe(module)
    expect(document.body.textContent?.match(/Synthetic module/g)).toHaveLength(1)
})

async function editSecondModule() {
    DBState.db.modules = ['First', 'Second', 'Third'].map(id => ({ id, name: id, description: '' }))
    instance = mount(ModuleSettings, { target: document.body })
    await tick()
    byLabel('Second ' + labels.more).click()
    await tick()
    action(languageEnglish.editModule).click()
    await tick()
}

it('keeps edits on the current module after the root list is published again', async () => {
    await editSecondModule()
    const name = document.querySelector<HTMLInputElement>('input')!
    name.focus()
    DBState.db.modules = DBState.db.modules.map(module => ({ ...module, description: 'Published', customModuleToggle: `${module.id}=On` }))
    await tick()
    expect(document.querySelector('input')).toBe(name)
    expect(document.activeElement).toBe(name)
    expect(document.querySelectorAll('input')[1].value).toBe('Published')
    name.value = 'Edited'
    name.dispatchEvent(new Event('input', { bubbles: true }))
    await tick()
    expect(DBState.db.modules[1].name).toBe('Edited')
    expect(toggleEditor.props.value).toBe('Second=On')
    toggleEditor.props.onChange!('edited=Edited')
    expect(DBState.db.modules.map(module => module.customModuleToggle)).toEqual(['First=On', 'edited=Edited', 'Third=On'])
})

it('does not overwrite another module when an earlier record is removed during editing', async () => {
    await editSecondModule()
    DBState.db.modules.splice(0, 1)
    await tick()
    const finish = [...document.querySelectorAll('button')].find(button => button.textContent === languageEnglish.editModule)!
    finish.click()
    await tick()
    expect(DBState.db.modules.map(module => module.id)).toEqual(['Second', 'Third'])
})

it('closes an editor when its module is removed instead of recreating it', async () => {
    await editSecondModule()
    DBState.db.modules.splice(1, 1)
    await tick()
    expect(document.querySelector('h2')?.textContent).toBe(languageEnglish.modules)
    expect(DBState.db.modules.map(module => module.id)).toEqual(['First', 'Third'])
})

it('keeps concurrent regex edits when an import finishes after publication', async () => {
    let finish!: () => void
    const selected = new Promise<void>(resolve => { finish = resolve })
    vi.mocked(importRegex).mockImplementationOnce(async (scripts = []) => {
        await selected
        scripts.push({ comment: 'Imported', in: '', out: '', type: 'editinput' })
        return scripts
    })
    await editSecondModule()
    const regexTab = [...document.querySelectorAll('button')].find(button => button.textContent?.trim() === languageEnglish.regexScript)!
    regexTab.click()
    await tick()
    Array.from(document.querySelectorAll<HTMLButtonElement>('button.font-medium')).at(-1)!.click()
    DBState.db.modules = DBState.db.modules.map(module => ({ ...module, regex: [
        { comment: 'Concurrent', in: '', out: '', type: 'editinput' },
    ] }))
    await tick()
    finish()
    await vi.waitFor(() => expect(DBState.db.modules[1].regex?.map(script => script.comment)).toEqual(['Concurrent', 'Imported']))
})

it('does not remove the last module when a pending deletion target has already disappeared', async () => {
    DBState.db.modules = ['First', 'Second'].map(id => ({ id, name: id, description: '' }))
    instance = mount(ModuleSettings, { target: document.body })
    await tick()
    await requestRemoval('First')
    DBState.db.modules.splice(0, 1)
    await tick()
    action(labels.delete).click()
    await tick()
    expect(DBState.db.modules.map(module => module.id)).toEqual(['Second'])
    expect(runtime.flushPendingData).not.toHaveBeenCalled()
})

it('deletes the assets of a removed module once the removal is saved', async () => {
    DBState.db.modules = [
        { id: 'First', name: 'First', description: '', assets: [['map', 'assets/first-map.png', 'png']] },
        { id: 'Second', name: 'Second', description: '', assets: [['map', 'assets/second-map.png', 'png']] },
    ] as any
    instance = mount(ModuleSettings, { target: document.body })
    await tick()
    await requestRemoval('First')
    action(labels.delete).click()
    await vi.waitFor(() => expect(core.invoke).toHaveBeenCalledWith('pds_asset_delete_orphaned_aliases', {
        expectedRevision: 1, owner: { keys: ['assets/first-map.png'], startedAtMs: expect.any(Number) },
    }))
    expect(runtime.flushPendingData).toHaveBeenCalledWith('module-delete')
    expect(runtime.flushPendingData.mock.invocationCallOrder[0]).toBeLessThan(core.invoke.mock.invocationCallOrder[0])
    expect(DBState.db.modules.map(module => module.id)).toEqual(['Second'])
})

it('drops the approval of a local MCP command once no remaining module runs it', async () => {
    const { approveLocalMCP } = await import('src/ts/process/mcp/stdioApproval')
    const { getDeviceMarkers } = await import('src/ts/storage/deviceMarkers')
    const shared = { command: 'node', args: ['shared.js'] }
    const single = { command: 'node', args: ['single.js'] }
    await approveLocalMCP(shared)
    await approveLocalMCP(single)
    const approvals = () => JSON.parse(getDeviceMarkers().getItem('mcpStdioApprovals') ?? '[]') as string[]
    const [sharedKey, singleKey] = approvals()
    DBState.db.modules = [
        { id: 'A', name: 'Shared A', description: '', mcp: { url: `stdio:${JSON.stringify(shared)}` } },
        { id: 'B', name: 'Shared B', description: '', mcp: { url: `stdio:${JSON.stringify(shared)}` } },
        { id: 'C', name: 'Single', description: '', mcp: { url: `stdio:${JSON.stringify(single)}` } },
    ] as any
    instance = mount(ModuleSettings, { target: document.body })
    await tick()
    const remove = async (name: string) => {
        await requestRemoval(name)
        action(labels.delete).click()
        await vi.waitFor(() => expect(DBState.db.modules.some(module => module.name === name)).toBe(false))
    }
    // Removed first, so its approval check has settled once the later removal shows.
    await remove('Shared A')
    await remove('Single')
    await vi.waitFor(() => expect(approvals()).toEqual([sharedKey]))
    expect(singleKey).not.toBe(sharedKey)
    await remove('Shared B')
    await vi.waitFor(() => expect(getDeviceMarkers().getItem('mcpStdioApprovals')).toBeNull())
})

it.each(['the same button', 'leaving the page'])('stops the start of a tool server with %s', async (way) => {
    let stopped: AbortSignal
    mcp.importMCPModule.mockImplementation((signal: AbortSignal) => {
        stopped = signal
        return new Promise<void>(resolve => signal.addEventListener('abort', () => resolve()))
    })
    instance = mount(ModuleSettings, { target: document.body })
    const button = byLabel(labels.mcp)
    button.click()
    await tick()
    expect(stopped!.aborted).toBe(false)
    if (way === 'leaving the page') await unmount(instance)
    else document.querySelector<HTMLButtonElement>(`button[aria-label="${languageEnglish.cancel}"]`)!.click()
    expect(stopped!.aborted).toBe(true)
    if (way === 'leaving the page') instance = undefined as never
})
