import { describe, expect, it } from 'vitest'
import { findPluginPermissionUses } from './pluginPermissionUses'

const uses = (script: string) => [...findPluginPermissionUses(script)].sort()

describe('permissions a plugin refers to', () => {
    it.each([
        ['member access', 'await risuai.getRootDocument(); r?.sendChat("hi")', ['mainDom', 'sendChat']],
        ['a renamed API object in bundled code', 'const a=risuai;a.setChatToIndex(0,0,c);a.getFetchLogs()', ['dbWrite', 'fetchLogs']],
        ['bracket access', 'risuai["readInlay"](id)', ['inlay']],
        ['a method installed as a global', 'const db = await getDatabase()', ['db']],
        ['a partial write', 'await risuai.patchDatabase(operations)', ['dbWrite']],
        ['a similarity search', 'risuai.similaritySearchScored(query, texts)', ['embedding']],
        ['an embedding index', 'const index = await risuai.createEmbeddingIndex()', ['embedding']],
        ['explicit requests', `risuai.requestPluginPermission('replacer'); risuai.requestPluginPermission("provider")`, ['provider', 'replacer']],
        ['a URL before a call on the same line', 'const u="https://example.test";risuai.getDatabase()', ['db']],
        ['a glob before a call', 'input.accept = "image/*"\nrisuai.getDatabase()\n/* end */', ['db']],
    ])('finds %s', (_, script, expected) => {
        expect(uses(script)).toEqual(expected)
    })

    it.each([
        ['longer names', 'risuai.setCharacterName(); api.getDatabaseSize()'],
        ["the plugin's own methods", 'class A { run() { this.sendChat(); this.getDatabase() } }'],
        ["the plugin's own functions", 'function sendChat() {}\nsendChat()'],
        ['comments', '// risuai.getDatabase()\n  /* risuai.sendChat()\n risuai.readInlay() */\nrun()'],
        ['unknown permission names', `risuai.requestPluginPermission('toString')`],
    ])('leaves out %s', (_, script) => {
        expect(uses(script)).toEqual([])
    })
})
