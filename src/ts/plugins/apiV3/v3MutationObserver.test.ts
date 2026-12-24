import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
    api: null as any,
    database: { aiModel: 'test-model', characters: [], plugins: [{ name: 'mutation-observer', script: '' }] } as any,
}))

vi.mock('./factory', async () => (await import('./v3Host.testSupport')).sandboxHostModule((api) => { mocks.api = api }))
vi.mock('../plugins.svelte', async () => (await import('./v3Host.testSupport')).pluginsModule())
vi.mock('src/ts/storage/database.svelte', async () => (await import('./v3Host.testSupport')).databaseModule({ read: () => mocks.database }))
vi.mock('../pluginSafeClass', async () => (await import('./v3Host.testSupport')).pluginSafeClassModule())
vi.mock('src/ts/stores.svelte', async () => (await import('./v3Host.testSupport')).storesModule({ read: () => mocks.database }))
vi.mock('src/ts/alert', async () => (await import('./v3Host.testSupport')).alertModule())
vi.mock('src/ts/util', async () => (await import('./v3Host.testSupport')).utilModule())
vi.mock('src/ts/globalApi.svelte', async () => (await import('./v3Host.testSupport')).globalApiModule())
vi.mock('src/ts/gui/colorscheme', async () => (await import('./v3Host.testSupport')).colorschemeModule())
vi.mock('src/ts/platform', async () => (await import('src/ts/platform.testSupport')).platformModule({ runtime: 'web', os: 'windows' }))
vi.mock('src/ts/process/mcp/pluginmcp', async () => (await import('./v3Host.testSupport')).pluginMcpModule())
vi.mock('src/ts/process/files/inlays', async () => (await import('./v3Host.testSupport')).inlaysModule())
vi.mock('src/ts/translator/translator', async () => (await import('./v3Host.testSupport')).translatorModule())
vi.mock('src/ts/parser/parser.svelte', async () => (await import('src/ts/parser/parser.testSupport')).parserStubModule())
vi.mock('localforage', async () => (await import('../localforage.testSupport')).localforageModule())
vi.mock('src/ts/process/index.svelte', async () => (await import('./v3Host.testSupport')).processIndexModule())
vi.mock('src/ts/model/modellist', async () => (await import('./v3Host.testSupport')).modellistModule())
vi.mock('src/ts/process/request/request', async () => (await import('./v3Host.testSupport')).requestModule())
vi.mock('src/ts/process/modules', async () => (await import('./v3Host.testSupport')).modulesModule())
vi.mock('src/ts/process/ttsHooks', async () => (await import('./v3Host.testSupport')).ttsHooksModule())
vi.mock('src/ts/storage/persistentDataRuntime.svelte', async () => (await import('./v3Host.testSupport')).persistentRuntimeModule())
vi.mock('../pluginDatabaseAccess', async () => (await import('./v3Host.testSupport')).pluginDatabaseAccessModule())

import { executePluginV3, loadV3Plugins } from './v3.svelte'

type DescribedRecord = { type: string, target: string, added: string[] }

const describeRecords = (records: any): DescribedRecord[] =>
    Array.from({ length: records.length() }, (_, index) => {
        const record = records.at(index)
        const added = record.getAddedNodes()
        return {
            type: record.getType(),
            target: record.getTarget().getOuterHTML(),
            added: Array.from({ length: added.length() }, (_, at) => added.at(at).getOuterHTML()),
        }
    })

describe('V3 SafeMutationObserver', () => {
    let batches: DescribedRecord[][]
    let text: Text

    beforeEach(async () => {
        batches = []
        document.body.innerHTML = '<div id="mutation-root"><span>initial</span></div>'
        text = document.querySelector('#mutation-root span')!.firstChild as Text
        await executePluginV3({ name: 'mutation-observer', script: '' } as any)
        const root = (await mocks.api.getRootDocument()).querySelector('#mutation-root')
        mocks.api.createMutationObserver((records: any) => { batches.push(describeRecords(records)) })
            .observe(root, { characterData: true, childList: true, subtree: true })
    })

    afterEach(async () => {
        await loadV3Plugins([])
        document.body.innerHTML = ''
    })

    it('reports a changed text node as its parent and keeps the rest of the batch', async () => {
        text.data = 'changed'
        const child = document.createElement('b')
        child.textContent = 'child'
        document.querySelector('#mutation-root')!.append(child)

        await vi.waitFor(() => expect(batches).toHaveLength(1))
        expect(batches[0]).toEqual([
            { type: 'characterData', target: '<span>changed</span>', added: [] },
            { type: 'childList', target: expect.stringContaining('id="mutation-root"'), added: ['<b>child</b>'] },
        ])
    })

    it('drops only the record of a text node that no longer has a parent', async () => {
        text.data = 'changed'
        text.remove()

        await vi.waitFor(() => expect(batches).toHaveLength(1))
        expect(batches[0]).toEqual([{ type: 'childList', target: '<span></span>', added: [] }])
    })
})
