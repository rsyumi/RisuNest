import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { character, Database } from '../storage/database.svelte'

const hypa = vi.hoisted(() => ({
  addText: vi.fn(),
  similaritySearch: vi.fn(),
}))

const db = vi.hoisted(() => ({ current: {} as Record<string, unknown> }))

vi.mock('../stores.svelte', async () => {
  const { writable } = await import('svelte/store')
  return { CharEmotion: writable({}), selectedCharID: writable(0) }
})

vi.mock('../storage/database.svelte', () => ({
  getDatabase: vi.fn(() => db.current),
  getCurrentCharacter: vi.fn(() => ({ type: 'character' })),
  getCurrentChat: vi.fn(() => ({ message: [] })),
}))

vi.mock('../storage/persistentDataRuntime.svelte', () => ({ peekActiveConversationSession: () => null }))
vi.mock('../globalApi.svelte', () => ({ downloadFile: vi.fn() }))
vi.mock('../alert', () => ({ alertError: vi.fn(), alertNormal: vi.fn(), alertToast: vi.fn() }))
vi.mock('../util', () => ({ selectSingleFile: vi.fn() }))

vi.mock('../parser/parser.svelte', async () => (await import('../parser/parser.testSupport')).parserStubModule({
  assetRegex: /{{(raw|path|img|image|video|audio|bgm|bg|emotion|asset|video-img|source)::(.+?)}}/gms,
}))

vi.mock('./modules', () => ({
  getModuleAssets: vi.fn(() => []),
  getModuleRegexScripts: vi.fn(() => []),
}))

vi.mock('./memory/hypamemory', () => ({
  HypaProcesser: class {
    addText = hypa.addText
    similaritySearch = hypa.similaritySearch
  },
}))

vi.mock('./scriptings', () => ({
  runLuaEditTrigger: vi.fn(async (_char: unknown, _mode: unknown, data: string) => data),
}))

vi.mock('../plugins/plugins.svelte', () => ({
  pluginV2: {
    editinput: new Set(),
    editoutput: new Set(),
    editprocess: new Set(),
    editdisplay: new Set(),
  },
}))

vi.mock('./triggers', () => ({ runTrigger: vi.fn() }))

import { processScriptFull, resetScriptCache } from './scripts'

let charCount = 0

//a character with its own assets and no regex scripts; each test gets a new chaId so the best match cache starts empty
function makeChar() {
  charCount += 1
  return {
    type: 'character',
    chaId: `dynamic-assets-${charCount}`,
    customscript: [],
    additionalAssets: [
      ['smiling', 'assets/smiling.png', 'png'],
      ['crying', 'assets/crying.png', 'png'],
    ],
  } as unknown as character
}

beforeEach(() => {
  resetScriptCache()
  hypa.addText.mockReset()
  hypa.similaritySearch.mockReset()
  db.current = { dynamicAssets: true, presetRegex: [], characters: [] }
})

describe('dynamic assets without regex scripts', () => {
  test('a reply with no asset tag never touches the embedding model', async () => {
    hypa.addText.mockRejectedValue(new Error('Custom model requires a Custom Server URL'))

    const result = await processScriptFull(makeChar(), 'Hello there.', 'editoutput')

    expect(result.data).toBe('Hello there.')
    expect(hypa.addText).not.toHaveBeenCalled()
    expect(hypa.similaritySearch).not.toHaveBeenCalled()
  })

  test('tags that name an existing asset never touch the embedding model', async () => {
    hypa.addText.mockRejectedValue(new Error('Custom model requires a Custom Server URL'))

    const result = await processScriptFull(makeChar(), '{{img::smiling}}', 'editoutput')

    expect(result.data).toBe('{{img::smiling}}')
    expect(hypa.addText).not.toHaveBeenCalled()
    expect(hypa.similaritySearch).not.toHaveBeenCalled()
  })

  test('unknown tags embed the asset names once, before the first search', async () => {
    hypa.addText.mockResolvedValue(undefined)
    hypa.similaritySearch.mockImplementation(async (name: string) => (name === 'smile' ? ['smiling'] : ['crying']))

    const result = await processScriptFull(makeChar(), '{{img::smile}} then {{img::tears}}', 'editoutput')

    expect(result.data).toBe('{{img::smiling}} then {{img::crying}}')
    expect(hypa.addText).toHaveBeenCalledTimes(1)
    expect(hypa.addText).toHaveBeenCalledWith(['smiling', 'crying'])
    expect(hypa.similaritySearch).toHaveBeenCalledTimes(2)
    expect(hypa.addText.mock.invocationCallOrder[0]).toBeLessThan(hypa.similaritySearch.mock.invocationCallOrder[0])
  })

  test('a captured display follows the setting it was captured with', async () => {
    hypa.similaritySearch.mockResolvedValue(['smiling'])
    db.current.dynamicAssets = false
    const char = makeChar()

    const result = await processScriptFull(char, '{{img::smile}}', 'editdisplay', -1, {}, {
      captureContext: {
        presetRegex: [],
        moduleRegexScripts: [],
        moduleAssets: [],
        dynamicAssets: true,
        dynamicAssetsEditDisplay: true,
        parserContext: {
          database: db.current as unknown as Database,
          character: char,
          userName: 'User',
          personaPrompt: '',
          modules: [],
          moduleLorebooks: [],
          selectedCharID: 0,
          chatVariables: {},
          globalChatVariables: {},
          currentTime: 1,
        },
      },
    })

    expect(result.data).toBe('{{img::smiling}}')
  })
})
