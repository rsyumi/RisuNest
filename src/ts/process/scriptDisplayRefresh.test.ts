// @vitest-environment jsdom

import { get, writable } from 'svelte/store'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { Chat, Database, character, customscript } from '../storage/database.svelte'
import { ActiveConversationSession } from '../storage/activeConversationSession'
import { createCbsHistoryAccess } from '../cbsHistoryAccess'
import { InMemoryWorker } from '../../../tests/support/regexWorker'
import * as regexWorkerClient from './regexWorkerClient'

vi.mock('../platform', () => ({ isTauri: false, isNodeServer: false }))

const live = vi.hoisted(() => ({
    database: {} as Database,
    session: null as unknown,
}))
const plugins = vi.hoisted(() => ({
    editinput: new Set<(data: string) => Promise<string | null>>(),
    editoutput: new Set<(data: string) => Promise<string | null>>(),
    editprocess: new Set<(data: string) => Promise<string | null>>(),
    editdisplay: new Set<(data: string) => Promise<string | null>>(),
}))
const lua = vi.hoisted(() => ({
    displayListener: async (_data: string) => {},
}))

vi.mock('../storage/database.svelte', () => ({
    appVer: '1.0.0',
    getDatabase: () => live.database,
    getCurrentCharacter: () => live.database.characters[0],
    getCurrentChat: () => live.database.characters[0]?.chats[0],
}))
vi.mock('../storage/persistentDataRuntime.svelte', async (importOriginal) => ({
    ...await importOriginal<typeof import('../storage/persistentDataRuntime.svelte')>(),
    peekActiveConversationSession: () => live.session,
}))
vi.mock('../stores.svelte', async () => {
    const { writable } = await import('svelte/store')
    return {
        DBState: { get db() { return live.database } },
        selIdState: { selId: 0 },
        selectedCharID: writable(0),
        CharEmotion: writable({}),
        CurrentTriggerIdStore: writable(null),
        ReloadChatPointer: writable({}),
        ScriptDisplayRefreshPointer: writable(0),
        ScriptDisplayRebuildPointer: writable(0),
    }
})
vi.mock('../globalApi.svelte', () => ({
    aiWatermarkingLawApplies: () => false,
    downloadFile: vi.fn(),
    getFileSrc: async (source: string) => source,
}))
vi.mock('./modules', () => ({
    getModules: () => [],
    getModuleLorebooks: () => [],
    getModuleAssets: () => [],
    getModuleRegexScripts: () => [],
}))
// Dynamic asset matching: every unknown asset name resolves to the one synthetic asset.
vi.mock('./memory/hypamemory', () => ({
    HypaProcesser: class {
        async addText() {}
        async similaritySearch() { return ['synthetic-portrait'] }
    },
}))
// The Lua host: a display listener that runs the given reads and keeps the text.
vi.mock('./scriptings', () => ({
    runLuaEditTrigger: async (_char: unknown, _mode: unknown, data: string) => {
        await lua.displayListener(data)
        return data
    },
}))
vi.mock('../plugins/plugins.svelte', () => ({ pluginV2: plugins }))
vi.mock('./triggers', () => ({ runTrigger: vi.fn() }))
vi.mock('../alert', () => ({ alertError: vi.fn(), alertNormal: vi.fn() }))

const { processScriptFull, resetScriptCache } = await import('./scripts')
const { createScriptDisplayRefreshBatch, rebuildScriptDisplayRow, requestScriptDisplayRefresh } = await import('./scriptDisplayRefresh')
const { waitForDisplayRendersIdle } = await import('./displayRenderActivity')
const { DisplayReadRecord, registerDisplayRow } = await import('./scriptVariableReads')
const { getChatVar, getGlobalChatVar } = await import('../parser/chatVar.svelte')
const { CharEmotion, ReloadChatPointer, ScriptDisplayRebuildPointer, ScriptDisplayRefreshPointer } = await import('../stores.svelte')
const { runTrigger } = await import('./triggers')
const { installDisplayRecovery, isDisplayRecoveryMarked } = await import('../displayRecovery.svelte')
const { recoveryStore } = await import('../displayRecovery.testSupport')

const statusPanel: customscript = {
    comment: 'status panel on the last message only',
    type: 'editdisplay',
    in: '\\[상태창\\]',
    out: '{{#if {{equal::{{chat_index}}::{{lastmessageid}}}}}}<b>HP {{getvar::hp}}</b>{{/if}}',
    flag: 'g',
    ableFlag: true,
}

function installConversation(scripts: customscript[]) {
    const chat = {
        id: 'status-panel',
        message: [0, 1, 2].map((index) => ({
            role: 'char',
            data: `turn ${index} [상태창]`,
            chatId: `turn-${index}`,
        })),
        note: '',
        name: '',
        localLore: [],
        fmIndex: -1,
        scriptstate: { $hp: '10', $mood: 'calm' },
    } as unknown as Chat
    const char = {
        type: 'character',
        name: 'Synthetic',
        chaId: 'synthetic',
        firstMessage: 'hello',
        alternateGreetings: [],
        chats: [chat],
        chatPage: 0,
        customscript: scripts,
        globalLore: [],
        additionalAssets: [],
        defaultVariables: '',
    } as unknown as character
    live.database = {
        characters: [char],
        presetRegex: [],
        globalChatVariables: {},
        templateDefaultVariables: '',
        dynamicAssets: false,
    } as unknown as Database
    live.session = new ActiveConversationSession({
        characterId: char.chaId,
        conversationId: chat.id!,
        conversation: chat,
        storeRevision: 1,
    })
    return { char, chat }
}

const rows: Array<{ dispose(): void }> = []

async function renderRow(char: character, chat: Chat, index: number) {
    const reads = new DisplayReadRecord()
    const { data } = await processScriptFull(
        char,
        chat.message[index].data,
        'editdisplay',
        index,
        {},
        { variableReads: reads, regexWorker: false },
    )
    const row = registerDisplayRow(() => index)
    row.track('body', reads)
    rows.push(row)
    return { data, row }
}

/** What a row of a windowed chat is rendered from. */
const capturedContext = (char: character, variables: Record<string, string>, dynamicAssets = false) => ({
    presetRegex: [],
    moduleRegexScripts: [],
    moduleAssets: [],
    dynamicAssets,
    dynamicAssetsEditDisplay: dynamicAssets,
    parserContext: {
        database: live.database,
        character: char,
        userName: 'User',
        personaPrompt: '',
        modules: [],
        moduleLorebooks: [],
        selectedCharID: 0,
        chatVariables: variables,
        globalChatVariables: variables,
        currentTime: 1,
    },
})

async function refreshedRows(request: Parameters<typeof requestScriptDisplayRefresh>[0]) {
    const before = { ...get(ReloadChatPointer) }
    requestScriptDisplayRefresh(request)
    await Promise.resolve()
    const after = get(ReloadChatPointer)
    return Object.keys(after)
        .filter((index) => after[Number(index)] !== before[Number(index)])
        .map(Number)
}

beforeEach(() => {
    resetScriptCache()
    ReloadChatPointer.set({})
})

afterEach(() => {
    for (const row of rows.splice(0)) row.dispose()
    plugins.editdisplay.clear()
    lua.displayListener = async () => {}
    live.session = null
})

test('refreshes only the rows whose display read a changed chat variable', async () => {
    const { char, chat } = installConversation([statusPanel])
    const rendered = []
    for (const index of [0, 1, 2]) rendered.push(await renderRow(char, chat, index))
    expect(rendered.map(({ data }) => data)).toEqual([
        'turn 0 ',
        'turn 1 ',
        'turn 2 <b>HP 10</b>',
    ])

    expect(await refreshedRows({ keys: ['hp'] })).toEqual([2])
    expect(await refreshedRows({ keys: ['mood'] })).toEqual([])
    // An explicit reload reaches every mounted row.
    expect(await refreshedRows({ all: true })).toEqual([0, 1, 2])

    // A row rendered again from the cached regex result keeps its reads.
    rendered[2].row.dispose()
    expect((await renderRow(char, chat, 2)).data).toBe('turn 2 <b>HP 10</b>')
    expect(await refreshedRows({ keys: ['hp'] })).toEqual([2])
})

test.each([false, true])('resolves nested CBS before the next rule, with worker %s', async (regexWorker) => {
    const { char, chat } = installConversation([
        { ...statusPanel, in: 'value', out: '{{getvar::nested}}' },
        { ...statusPanel, in: '10', out: 'done' },
    ])
    chat.scriptstate.$nested = '{{getvar::hp}}'
    const client = new regexWorkerClient.RegexWorkerClient(() => new InMemoryWorker())
    const worker = vi.spyOn(regexWorkerClient, 'getSharedRegexWorkerClient').mockReturnValue(client)
    try {
        const result = await processScriptFull(char, 'value', 'editdisplay', 0, {}, { regexWorker })
        expect(result.data).toBe('done')
    } finally {
        worker.mockRestore()
    }
})

test('limits expanding CBS to five passes and skips unchanged rules', async () => {
    const { char, chat } = installConversation([
        { ...statusPanel, in: 'absent', out: 'unused' },
        { ...statusPanel, in: 'loop', out: 'loop' },
    ])
    chat.scriptstate.$loop = '{{getvar::loop}}!'
    const result = await processScriptFull(char, '{{getvar::loop}}', 'editdisplay', 0, {}, { regexWorker: false })
    expect(result.data).toBe('{{getvar::loop}}!!!!!')
})

test('evaluates CBS added by both move actions', async () => {
    const { char } = installConversation([
        { ...statusPanel, in: 'foo', out: '@@move_top {{getvar::hp}} $&' },
        { ...statusPanel, in: 'bar', out: '{{getvar::hp}} $&', flag: 'g<move_bottom>' },
    ])
    const result = await processScriptFull(char, 'foo bar', 'editdisplay', 0, {}, { regexWorker: false })
    expect(result.data).toBe('10 foo\n \n10 bar')
})

test('coalesces Worker transport tasks until a script boundary without capturing unrelated refreshes', async () => {
    const { char, chat } = installConversation([statusPanel])
    for (const index of [0, 1, 2]) await renderRow(char, chat, index)
    const batch = createScriptDisplayRefreshBatch()
    const before = { ...get(ReloadChatPointer) }
    for (let i = 0; i < 4; i++) {
        batch.run(() => requestScriptDisplayRefresh({ all: true }))
        await Promise.resolve()
    }
    expect(get(ReloadChatPointer)).toEqual(before)
    // A screen reader waits while the script holds its refreshes back.
    let idle: boolean | undefined
    void waitForDisplayRendersIdle({ timeoutMs: 5_000 }).then((value) => { idle = value })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(idle).toBeUndefined()
    // Another invocation is free to refresh while this one waits for transport.
    expect(await refreshedRows({ keys: ['hp'] })).toEqual([2])
    const prior = { ...get(ReloadChatPointer) }
    batch.flush()
    await Promise.resolve()
    for (const index of [0, 1, 2]) expect(get(ReloadChatPointer)[index]).toBe((prior[index] ?? 0) + 1)
    await vi.waitFor(() => expect(idle).toBe(true))
    const after = { ...get(ReloadChatPointer) }
    batch.flush()
    await Promise.resolve()
    expect(get(ReloadChatPointer)).toEqual(after)
    for (let i = 0; i < 4; i++) {
        batch.run(() => rebuildScriptDisplayRow(i % 2 ? '1' : 1))
        await Promise.resolve()
    }
    expect(get(ReloadChatPointer)).toEqual(after)
    batch.flush()
    expect(get(ReloadChatPointer)[1]).toBe((after[1] ?? 0) + 1)
    const rebuilt = { ...get(ReloadChatPointer) }
    batch.run(() => requestScriptDisplayRefresh({ data: true }))
    await Promise.resolve()
    expect(get(ReloadChatPointer)).toEqual(rebuilt)
    batch.flush()
    await Promise.resolve()
    for (const index of [0, 1, 2]) expect(get(ReloadChatPointer)[index]).toBe((rebuilt[index] ?? 0) + 1)
})

test('rebuilds the rows an explicit reload reaches, and not the rows a variable or data change refreshes', async () => {
    const { char, chat } = installConversation([statusPanel])
    const rendered = []
    for (const index of [0, 1, 2]) rendered.push(await renderRow(char, chat, index))
    const revisions = () => rendered.map(({ row }) => row.rebuildRevision)
    const initial = revisions()
    const background = get(ScriptDisplayRebuildPointer)

    expect(await refreshedRows({ keys: ['hp'] })).toEqual([2])
    expect(revisions()).toEqual(initial)
    expect(get(ScriptDisplayRebuildPointer)).toBe(background)

    // A stored settings, preset or character change re-renders every row and the background in place.
    const scripts = get(ScriptDisplayRefreshPointer)
    expect(await refreshedRows({ data: true })).toEqual([0, 1, 2])
    expect(get(ScriptDisplayRefreshPointer)).not.toBe(scripts)
    expect(revisions()).toEqual(initial)
    expect(get(ScriptDisplayRebuildPointer)).toBe(background)

    await refreshedRows({ all: true })
    const reloaded = revisions()
    expect(reloaded.map((revision, index) => revision !== initial[index])).toEqual([true, true, true])
    expect(get(ScriptDisplayRebuildPointer)).not.toBe(background)

    // A reload of one message rebuilds the rows at its index at once.
    const before = { ...get(ReloadChatPointer) }
    rebuildScriptDisplayRow(1)
    expect(get(ReloadChatPointer)[1]).not.toBe(before[1])
    expect(get(ReloadChatPointer)[0]).toBe(before[0])
    expect(revisions().map((revision, index) => revision !== reloaded[index])).toEqual([false, true, false])
})

test('keeps the reload and refresh scope of a chat opened without Modify Display, and its mark', async () => {
    const { char, chat } = installConversation([statusPanel])
    chat.message[1].data = 'turn 1 {{getvar::mood}} [상태창]'
    char.firstMessage = 'hello {{getvar::mood}} {{img::synthetic-portrai}} [상태창]'
    char.additionalAssets = [['synthetic-portrait', 'synthetic-portrait.png', 'png']]
    live.database.dynamicAssets = true
    live.database.dynamicAssetsEditDisplay = true
    const listened: string[] = []
    lua.displayListener = async (data) => { listened.push(data) }
    plugins.editdisplay.add(async (data) => `${data} plugin`)
    vi.mocked(runTrigger).mockClear()
    const target = { characterId: char.chaId, conversationId: chat.id! }
    const device = recoveryStore({ working: [target], marked: [] }, { commitAtOnce: true })
    await installDisplayRecovery(device.store)
    try {
        const rendered = []
        for (const index of [0, 1, 2]) rendered.push(await renderRow(char, chat, index))
        // The background, and a greeting rendered without a parser projection, take the same path.
        const background = await processScriptFull(char, 'background {{getvar::hp}} {{bg::synthetic-portrai}} [상태창]', 'editdisplay', -1, {}, { regexWorker: false })
        const greeting = await processScriptFull(char, char.firstMessage, 'editdisplay', -1, {}, {
            regexWorker: false,
            cache: 'bypass',
            captureContext: capturedContext(char, { mood: 'calm' }, true),
        })
        expect(rendered.map(({ data }) => data)).toEqual(['turn 0 [상태창]', 'turn 1 calm [상태창]', 'turn 2 [상태창]'])
        expect(background.data).toBe('background 10 {{bg::synthetic-portrai}} [상태창]')
        expect(greeting.data).toBe('hello calm {{img::synthetic-portrai}} [상태창]')
        const revisions = () => rendered.map(({ row }) => row.rebuildRevision)
        const initial = revisions()
        const backgroundRebuilds = get(ScriptDisplayRebuildPointer)
        const backgroundRefreshes = get(ScriptDisplayRefreshPointer)

        // A variable change refreshes the rows that read it and the background, without a rebuild.
        expect(await refreshedRows({ keys: ['mood'] })).toEqual([1])
        expect(await refreshedRows({ keys: ['hp'] })).toEqual([])
        expect(revisions()).toEqual(initial)
        expect(get(ScriptDisplayRebuildPointer)).toBe(backgroundRebuilds)
        expect(get(ScriptDisplayRefreshPointer)).toBe(backgroundRefreshes + 2)

        // A full reload rebuilds every row and the background.
        expect(await refreshedRows({ all: true })).toEqual([0, 1, 2])
        const reloaded = revisions()
        expect(reloaded.map((revision, index) => revision !== initial[index])).toEqual([true, true, true])
        expect(get(ScriptDisplayRebuildPointer)).toBe(backgroundRebuilds + 1)

        // A row reload by number or by string, as a clicked message uses, rebuilds that row.
        const before = { ...get(ReloadChatPointer) }
        rebuildScriptDisplayRow(1)
        rebuildScriptDisplayRow('2')
        expect(get(ReloadChatPointer)[1]).not.toBe(before[1])
        expect(get(ReloadChatPointer)['2' as never]).not.toBe(before['2' as never])
        expect(revisions().map((revision, index) => revision !== reloaded[index])).toEqual([false, true, true])

        // Rendering after the reloads still skips Modify Display, and the chat stays marked.
        rendered[1].row.dispose()
        expect((await renderRow(char, chat, 1)).data).toBe('turn 1 calm [상태창]')
        expect(listened).toEqual([])
        expect(runTrigger).not.toHaveBeenCalled()
        expect(isDisplayRecoveryMarked(target)).toBe(true)
        expect(device.record?.marked).toEqual([target])
    } finally {
        await installDisplayRecovery(null)
    }
})

test.each(['chat', 'global', 'local global'])('records the %s variables a Lua display listener reads', async (source) => {
    const { char, chat } = installConversation([])
    live.database.globalChatVariables = { mood: 'calm' }
    if (source === 'local global') chat.GLGlobalVariables = { mood: 'local' }
    lua.displayListener = async () => {
        await Promise.resolve()
        if (source === 'chat') getChatVar('mood')
        else getGlobalChatVar('mood')
    }
    await renderRow(char, chat, 0)

    expect(await refreshedRows({ keys: ['hp'] })).toEqual(source === 'chat' ? [] : [0])
    expect(await refreshedRows({ keys: ['mood'] })).toEqual([0])
    expect(await refreshedRows({ all: true })).toEqual([0])
})

test('refreshes a row whose display ran a plugin hook for any change', async () => {
    const { char, chat } = installConversation([])
    plugins.editdisplay.add(async (data) => data)
    await renderRow(char, chat, 0)
    plugins.editdisplay.clear()
    await renderRow(char, chat, 1)

    expect(await refreshedRows({ keys: ['hp'] })).toEqual([0])
})

test.each(['chat', 'global'])('records the reads of a row rendered from a projected %s variable snapshot', async (source) => {
    const { char, chat } = installConversation([{
        ...statusPanel,
        out: source === 'global' ? statusPanel.out.replace('getvar', 'getglobalvar') : statusPanel.out,
    }])
    const reads = new DisplayReadRecord()
    const { data } = await processScriptFull(char, chat.message[2].data, 'editdisplay', 2, {}, {
        variableReads: reads,
        regexWorker: false,
        captureContext: capturedContext(char, { hp: '7' }),
    })
    const row = registerDisplayRow(() => 2)
    row.track('body', reads)
    rows.push(row)

    expect(data).toBe('turn 2 <b>HP 7</b>')
    expect(await refreshedRows({ keys: ['hp'] })).toEqual([2])
    expect(await refreshedRows({ keys: ['other'] })).toEqual(source === 'global' ? [2] : [])
})

// The match is `x` or `message`, which completes some of the names.
test.each([
    ['{{getglobalvar::hp}}', 'x', '7', '8'],
    ['{{#when::toggle::hp}}on{{/}}', 'x', '', 'on'],
    ['{{? $hp + 1}}', 'x', '11', '12'],
    ['{{#when::hp::vis::10}}ten{{/}}', 'x', 'ten', ''],
    ['{{chardesc}}', 'x', 'first', 'second'],
    ['{{char_persona}}', 'x', 'first', 'second'],
    ['{{last$1}}', 'message', 'turn 2 [상태창]', 'turn 3'],
])('shows what %s reads now for the same text', async (out, text, before, after) => {
    const { char, chat } = installConversation([{ ...statusPanel, in: '\\[(x|message)\\]', out }])
    Object.assign(char, { desc: 'first', personality: 'first' })
    live.database.globalChatVariables = { hp: '7', toggle_hp: '0' }
    chat.message[0].data = `[${text}]`
    const first = await renderRow(char, chat, 0)
    expect(first.data).toBe(before)
    first.row.dispose()
    Object.assign(char, { desc: 'second', personality: 'second' })
    live.database.globalChatVariables = { hp: '8', toggle_hp: '1' }
    chat.scriptstate.$hp = '11'
    ;(live.session as ActiveConversationSession).append({ role: 'char', data: 'turn 3', chatId: 'turn-3' })
    expect((await renderRow(char, chat, 0)).data).toBe(after)
    if (out.includes('hp')) expect(await refreshedRows({ keys: ['hp'] })).toEqual([0])
})

test('keeps the result of rules that read nothing that changes', async () => {
    const { char, chat } = installConversation([
        { ...statusPanel, out: '{{char}} {{random::1::2}} <$&> {{? 1 + 1}}' },
        { ...statusPanel, in: '{{getglobalvar::word}}', out: '{{random::3::4}}', flag: 'g<cbs>' },
    ])
    live.database.globalChatVariables = { word: 'title' }
    // The text shows its own reads before the rules see it, and a pattern's reads choose what it matches.
    chat.message[0].data = '{{? $hp + 1}} [상태창] title heading'
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
    const first = (await renderRow(char, chat, 0)).data
    expect(first).toContain('11 Synthetic 1 ')
    expect(first).toContain(' 3 heading')
    random.mockReturnValue(0.9)
    expect((await renderRow(char, chat, 0)).data).toBe(first)
    live.database.globalChatVariables = { word: 'heading' }
    expect((await renderRow(char, chat, 0)).data).toContain(' title 4')
    random.mockRestore()
})

test('gives every row the message history as it is for that row', async () => {
    const forms = ['{{history}}', '{{history::role}}', '{{history::x}}', '{{userhistory}}', '{{charhistory}}', '{{messageunixtimearray}}', '{{history}}|{{userhistory}}']
    const scripts = (type: 'editdisplay' | 'editprocess') => forms.map((out, index) => ({ ...statusPanel, type, in: `\\[form ${index}\\]`, out }))
    const { char, chat } = installConversation([...scripts('editdisplay'), ...scripts('editprocess')])
    // The parser refuses a text nested in the eighteenth message, and every text after it.
    Object.assign(char, { firstMessage: 'hello {{chat_index}}', personality: 'calm' })
    const session = live.session as ActiveConversationSession
    const texts = ['plain "text" \\ :: é', '{{img::face}} {{unknown}}', '{{chat_index}} {{role}} {{getvar::hp}}', '{{#when::var::flag}}flag{{/}}', '<char>']
    session.replaceRange(session.positionAt(0), 3, Array.from({ length: 25 }, (_, index) => ({
        role: index % 2 ? 'char' : 'user', data: index === 17 ? '{{personality}}' : index === 9 ? 'sum {{? $flag + 1}}' : index > 6 ? `turn ${index}` : texts[index] ?? forms.map((_form, form) => `[form ${form}]`).join('\n'),
        chatId: `turn-${index}`, ...(index % 3 ? { time: index } : {}),
    })))
    const pass = async (index: number, type: 'editdisplay' | 'editprocess') =>
        (await processScriptFull(char, chat.message[index].data, type, index, { chatRole: chat.message[index].role }, { regexWorker: false })).data
    for (const newest of ['turn 24', 'edited']) {
        session.edit(session.locate(24), { ...chat.message[24], data: newest })
        const rows: string[] = []
        for (const index of [5, 6]) {
            chat.scriptstate.$flag = index === 6 ? '1' : '0'
            rows.push(await pass(index, 'editdisplay'))
            // The prompt renders the history for each message alone.
            expect(rows.at(-1)).toBe(await pass(index, 'editprocess'))
            expect(rows.at(-1)).toContain(newest)
        }
        expect(rows[0]).not.toBe(rows[1])
    }
})

test('gives the messages of the open chat after as many changes in another one', async () => {
    const { char, chat } = installConversation([{ ...statusPanel, in: 'all', out: '{{history}}' }])
    const history = async () => (await processScriptFull(char, 'all', 'editdisplay', 0, {}, { regexWorker: false })).data
    const open = (conversation: Chat) => {
        char.chats = [conversation]
        const version = (live.session as ActiveConversationSession).messageVersion
        live.session = new ActiveConversationSession({
            characterId: char.chaId, conversationId: conversation.id!, conversation, storeRevision: 1,
        })
        expect((live.session as ActiveConversationSession).messageVersion).toBe(version)
    }
    expect(await history()).toContain('turn 1')
    const another = { ...chat, id: 'another', message: chat.message.map((row, index) => ({ ...row, data: `other ${index}` })) }
    open(another)
    expect(await history()).toContain('other 1')
    // The same chat, opened again with a changed message.
    another.message[1].data = 'reopened'
    open(another)
    expect(await history()).toContain('reopened')
    // A list that replaced the messages of the open chat.
    char.chats[0].message = another.message.map((row) => ({ ...row, data: 'replaced' }))
    expect(await history()).toContain('replaced')
})

test('renders the history once for the rows of one refresh', async () => {
    vi.useFakeTimers()
    try {
        const { char, chat } = installConversation([{ ...statusPanel, out: '{{arraylength::{{history}}}}' }])
        let rendered = 0
        chat.message[1] = { ...chat.message[1], get time() { return ++rendered } } as unknown as Chat['message'][number]
        const refresh = async () => { for (const index of [0, 1, 2]) await renderRow(char, chat, index) }
        await refresh()
        expect(rendered).toBe(1)
        ;(live.session as ActiveConversationSession).append({ role: 'user', data: 'turn 3', chatId: 'turn-3' })
        rendered = 0
        await refresh()
        expect(rendered).toBe(1)
        // Nothing keeps a copy of the chat after the refresh.
        vi.advanceTimersByTime(1000)
        await refresh()
        expect(rendered).toBe(2)
    } finally { vi.useRealTimers() }
})

test.each(['editdisplay', 'editprocess'] as const)('reads the history again for the same text after a new message (%s)', async (type) => {
    const { char, chat } = installConversation([{ ...statusPanel, type }, { ...statusPanel, type, in: '^turn (2)', out: '@@emo happy' }])
    char.emotionImages = [['happy', 'happy.png']]
    CharEmotion.set({})
    const session = live.session as ActiveConversationSession
    const pass = async (index: number) => (await processScriptFull(char, chat.message[index].data, type, index, {}, { regexWorker: false })).data
    expect(await pass(2)).toBe('turn 2 <b>HP 10</b>')
    session.append({ role: 'char', data: 'turn 3 [상태창]', chatId: 'turn-3' })
    expect(await pass(2)).toBe('turn 2 ')
    expect(await pass(3)).toBe('turn 3 <b>HP 10</b>')
    // The picture stays with the row that was shown last for the first time.
    expect(get(CharEmotion)[char.chaId]).toHaveLength(1)
})

test('records the picture of a row in a windowed chat once', async () => {
    const { char, chat } = installConversation([
        { ...statusPanel, in: 'happy|sad', out: '@@emo happy' },
        { ...statusPanel, in: 'sad', out: '@@emo sad' },
        { ...statusPanel, in: '^mood 1$', out: '@@emo sad' },
        { ...statusPanel, in: '^mood 2$', out: '@@emo happy' },
    ])
    live.database.characters = [char]
    char.emotionImages = [['happy', 'happy.png'], ['sad', 'sad.png']]
    CharEmotion.set({})
    const show = (index: number, text: string, mood = '0') => processScriptFull(char, text, 'editdisplay', index, {}, {
        cache: 'bypass', regexWorker: false, captureContext: capturedContext(char, { mood }),
    })
    const pictures = () => get(CharEmotion)[char.chaId]?.map(([name]) => name)
    await show(0, 'happy')
    await show(1, 'sad')
    expect(pictures()).toEqual(['happy', 'happy', 'sad'])
    // An older row that is drawn again leaves the picture.
    await show(0, 'happy')
    expect(pictures()).toEqual(['happy', 'happy', 'sad'])
    await show(2, 'mood {{getvar::mood}}', '1')
    await show(2, 'mood {{getvar::mood}}', '2')
    expect(pictures()).toEqual(['happy', 'happy', 'sad', 'sad', 'happy'])
    // An earlier answer that is chosen again shows its picture again.
    await show(2, 'sad')
    await show(2, 'mood {{getvar::mood}}', '2')
    expect(pictures()?.slice(-3)).toEqual(['happy', 'sad', 'happy'])
    await show(0, 'happy')
    expect(pictures()?.slice(-3)).toEqual(['happy', 'sad', 'happy'])
    // The settings clear the pictures, and the rows are drawn again after them.
    CharEmotion.set({})
    await show(0, 'happy')
    expect(pictures()).toEqual(['happy'])
    // The rows of another chat are new.
    char.chats = [{ ...chat, id: 'another' }]
    await show(0, 'happy')
    expect(pictures()).toEqual(['happy', 'happy'])
    // So are they after a chat that the page holds whole.
    char.chats = [chat]
    await processScriptFull(char, 'sad', 'editdisplay', 0, {}, { regexWorker: false })
    char.chats = [{ ...chat, id: 'another' }]
    await show(0, 'happy')
    expect(pictures()).toEqual(['happy', 'happy', 'happy', 'sad', 'happy'])
})

/** The rows of a chat, the indexes that are drawn (all without a list) and a translated sentence of the last one. */
type Drawing = [rows: string[], drawn?: number[], sentence?: string]
const story = ['happy 0', 'angry 1', 'sad 2', 'happy 3', 'sad 4', 'angry 5']
test.each<[string, Drawing[], string]>([
    ['an answer of two messages after another answer', [[['', 'happy A', 'sad A']], [['', 'angry B']], [['', 'happy A', 'sad A']]], 'happy'],
    ['the message after one that matched nothing', [[['', 'plain A', 'sad A']], [['', 'angry B']], [['', 'plain A', 'sad A']]], 'sad'],
    ['a message that was deleted and put back', [[story], [story.toSpliced(1, 1), [4, 3, 2, 1]], [story, [5, 4, 3, 2, 1]]], 'angry'],
    ['a new message that was deleted and put back after an edit', [
        [['happy 0', 'angry 1']], [['happy 0', 'angry 1', 'sad 2'], [2]], [['happy 0', 'happy edit'], [1]], [['happy 0', 'happy edit', 'sad 2'], [2]],
    ], 'sad'],
    ['a message that was edited, when the older rows are drawn', [[story], [story.with(2, 'angry edit'), [2]], [story.with(2, 'angry edit')]], 'angry'],
    ['the message after a deleted one, when the older rows are drawn', [[story], [story.toSpliced(2, 1), [4, 3, 2]], [story.toSpliced(2, 1)]], 'happy'],
    ['an answer after one without a picture and an older row', [
        [['sad', '', 'happy A'], [2]], [['sad', '', 'plain B'], [2]], [['sad', '', 'plain B'], [0]], [['sad', '', 'happy A'], [2]],
    ], 'happy'],
    ['a translated sentence after another answer', [[['happy A'], [0], 'sad A'], [['angry B'], [0], 'plain B'], [['happy A'], [0], 'sad A']], 'sad'],
    ['the last answer, when the older rows are drawn', [
        [story], ...Array.from({ length: 20 }, (_, end): Drawing => [[...story, `sad${' word'.repeat(end)}`], [6]]), [[...story, `sad${' word'.repeat(19)}`]],
    ], 'sad'],
])('shows the picture of %s in a windowed chat', async (_name, drawings, picture) => {
    const { char } = installConversation(['happy', 'sad', 'angry'].map((name) => ({ ...statusPanel, in: name, out: `@@emo ${name}` })))
    char.emotionImages = ['happy', 'sad', 'angry'].map((name) => [name, `${name}.png`])
    CharEmotion.set({})
    for (const [texts, drawn = [...texts.keys()], sentence] of drawings) {
        const draw = (index: number, text: string, rowPart?: true) => {
            const { parserContext, ...context } = capturedContext(char, {})
            const historyAccess = createCbsHistoryAccess({ length: texts.length, rows: new Map() })
            return processScriptFull(char, text, 'editdisplay', index, {}, {
                cache: 'bypass', regexWorker: false, captureContext: { ...context, parserContext: { ...parserContext, historyAccess } }, rowPart,
            })
        }
        // The page draws the newest row first.
        for (const index of drawn.toSorted((a, b) => b - a)) await draw(index, texts[index])
        if (sentence) await draw(drawn[0], sentence, true)
    }
    expect(get(CharEmotion)[char.chaId].at(-1)?.[0]).toBe(picture)
})

test('writes an @@inject again when the message has its earlier text again', async () => {
    const { char, chat } = installConversation([
        { ...statusPanel, in: 'draft', out: 'final' },
        { ...statusPanel, in: ' final$', out: '@@inject' },
    ])
    const session = live.session as ActiveConversationSession
    for (let i = 0; i < 2; i++) {
        session.edit(session.locate(2), { ...chat.message[2], data: 'turn 2 draft' })
        expect((await processScriptFull(char, chat.message[2].data, 'editdisplay', 2, {}, { regexWorker: false })).data).toBe('turn 2')
        expect(chat.message[2].data).toBe('turn 2 final')
    }
})

test('compiled display reads preserve defaults, context updates and conditional dependencies', async () => {
    const worker = new InMemoryWorker()
    const client = new regexWorkerClient.RegexWorkerClient(() => worker)
    const factory = vi.spyOn(regexWorkerClient, 'getSharedRegexWorkerClient').mockReturnValue(client)
    try {
        const panel = { ...statusPanel,
            out: '{{#if {{equal::{{getvar::show}}::1}}}}<b>{{getvar::hp}}/{{getvar::fallback}}</b>{{/if}}',
        }
        const { char, chat } = installConversation([panel])
        char.defaultVariables = 'fallback=character\nshow=1'
        live.database.templateDefaultVariables = 'fallback=template'
        const firstReads = new DisplayReadRecord()
        const run = (variableReads: InstanceType<typeof DisplayReadRecord>) => processScriptFull(
            char, '[상태창]', 'editdisplay', 0, {}, { cache: 'bypass', regexWorker: true, variableReads },
        )
        expect((await run(firstReads)).data).toBe('<b>10/character</b>')
        expect([...firstReads.keys]).toEqual(['show', 'hp', 'fallback'])
        chat.scriptstate.$hp = '21'
        expect((await run(new DisplayReadRecord())).data).toBe('<b>21/character</b>')
        chat.scriptstate.$show = '0'
        const hiddenReads = new DisplayReadRecord()
        expect((await run(hiddenReads)).data).toBe('')
        expect([...hiddenReads.keys]).toEqual(['show'])
        // A revision replaces both the syntax and its declared variables.
        char.customscript[0].out = '{{getvar::mood}}'
        expect((await run(new DisplayReadRecord())).data).toBe('calm')
        expect(worker.requests.some((request) => request.type === 'execute' && request.cbsContext)).toBe(true)
    } finally { factory.mockRestore() }
})
