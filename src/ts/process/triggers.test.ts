import { expect, test, vi } from 'vitest'
import { DBState } from '../stores.svelte'

const runtime = vi.hoisted(() => ({
  unexpectedNativeRuntimeAccess: () => {
    throw new Error('Unexpected native runtime access in this test')
  },
}))

vi.mock('../storage/persistentDataRuntime.svelte', () => ({
  acquireDestructiveReplacementFence: runtime.unexpectedNativeRuntimeAccess,
  capturePersistentMutationToken: runtime.unexpectedNativeRuntimeAccess,
  getPersistentDataRuntime: runtime.unexpectedNativeRuntimeAccess,
  peekActiveConversationSession: () => null,
}))
vi.mock('../parser/parser.svelte', async () => (await import('src/ts/parser/parser.testSupport')).parserStubModule())
vi.mock('../tokenizer', () => ({ tokenize: vi.fn(async () => 0) }))
vi.mock('./modules', async (importOriginal) => ({
  ...await importOriginal<typeof import('./modules')>(),
  getModuleTriggers: () => [],
}))
vi.mock('./command', () => ({ processMultiCommand: vi.fn() }))
vi.mock('./files/inlays', () => ({ newInlayMetadata: () => ({}), writeInlayImage: vi.fn() }))
vi.mock('./request/request', () => ({ requestChatData: vi.fn() }))
vi.mock('./stableDiff', () => ({ generateAIImage: vi.fn() }))
vi.mock('./scriptings', async (importOriginal) => ({
  ...await importOriginal<typeof import('./scriptings')>(),
  runScripted: vi.fn(async (_code: string, arg: { chat: unknown }) => ({ stopSending: false, chat: arg.chat })),
}))

import { runTrigger } from './triggers'
import { runScripted } from './scriptings'

const character = (triggerscript: unknown[]) => {
  const char = {
    type: 'character',
    chaId: 'c',
    lowLevelAccess: true,
    defaultVariables: '',
    triggerscript,
    chats: [{ message: [], scriptstate: {} }],
    chatPage: 0,
  }
  DBState.db = { characters: [char], templateDefaultVariables: '' } as never
  return char
}

// display triggers run on the character from the save itself: writing into its triggers on every render marks the
// save changed
test('runTrigger in display mode leaves the character trigger objects untouched', async () => {
  const trigger = { comment: '', type: 'display', conditions: [], effect: [] }
  const char = character([trigger])

  const result = await runTrigger(char as never, 'display', { chat: char.chats[0] as never, displayMode: true, displayData: 'hello' })

  expect(result?.displayData).toBe('hello')
  expect(trigger).toEqual({ comment: '', type: 'display', conditions: [], effect: [] })
})

test("runTrigger gives Lua triggers the character's low level access", async () => {
  const char = character([{ comment: '', type: 'start', conditions: [], effect: [{ type: 'triggerlua', code: '' }] }])

  await runTrigger(char as never, 'start', { chat: char.chats[0] as never })

  expect(vi.mocked(runScripted)).toHaveBeenCalledWith('', expect.objectContaining({ lowLevelAccess: true }))
})
