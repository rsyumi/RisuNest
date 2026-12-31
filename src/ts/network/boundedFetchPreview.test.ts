import { queryObjects } from 'node:v8'
import { describe, expect, it } from 'vitest'
import { FetchBodyPreview, previewFetchRequest } from './boundedFetchPreview'
import { createProviderReporter, requestsForGeneration, type PluginGeneration } from './generationRequests'
import { parseRequest, requestJson } from './requestMessages'

describe('generation request inspection', () => {
    it('distinguishes oversized plugin bodies from evicted logs without exposing an unredacted prefix', async () => {
        const reporter = createProviderReporter(new AbortController().signal, 32)
        const id = crypto.randomUUID()
        await reporter.run(id, {name:'Name', plugin:'Plugin', reportsRequests:true}, undefined, () => true, async scope => {
            reporter.report({ scope, model: 'wire', body: JSON.stringify({apiKey:'secret', input:'x'.repeat(32)}) })
            return { content:'reply' }
        })
        expect(requestsForGeneration(id)).toMatchObject([{ modelId: 'wire', truncated: true, body: '' }])
    })

    it('accepts follow-up reports only from the active guest and closes the scope on cancellation', async () => {
        const lifetime = new AbortController()
        const guest = createProviderReporter(lifetime.signal)
        const other = createProviderReporter(lifetime.signal)
        const provider: PluginGeneration = { name: 'Friendly', plugin: 'Demo', reportsRequests: true }
        const id = crypto.randomUUID()
        const caller = new AbortController()
        let scope = ''
        const result = await guest.run(id, provider, caller.signal, () => true, async token => {
            scope = token
            guest.report({ scope, model: 'initial', body: '{"input":"first"}' })
            return { content: new ReadableStream<string>({ start(controller) { controller.enqueue('reply') } }) }
        })
        const next = { scope, model: 'chosen', body: '{"input":"second"}' }
        expect(other.report(next)).toBe(false)
        expect(guest.report(next)).toBe(true)
        const reader = result.content.getReader()
        expect((await reader.read()).value).toBe('reply')
        caller.abort()
        expect(guest.report(next)).toBe(false)
        await reader.cancel()
        expect(provider.modelId).toBe('chosen')
        expect(requestsForGeneration(id).map(item => item.body)).toEqual(['{"input":"first"}', '{"input":"second"}'])
    })

    it('keeps message order and exact JSON positions across provider formats', () => {
        const system = { role: 'system', content: 'rules' }
        for (const body of [
            { instructions: 'rules', input: [{ role: 'user', content: [{ type: 'input_text', text: 'same' }] }, 'same'] },
            { requests: [{ params: { system: [{type: 'text', text: 'rules'}], messages: [{role: 'user', content: 'same'}, {role: 'user', content: 'same'}] } }] },
            { systemInstruction: { parts: [{text: 'rules'}] }, contents: [{role: 'user', parts: [{text:'same'}]}, {role: 'user', parts: [{text:'same'}]}] },
            { messages: [system, { role:'user', content:'same' }, { role:'user', content:'same' }] },
            { preamble: 'rules', chat_history: [{ role: 'user', message: 'same' }], message: 'same' },
        ]) {
            const raw = JSON.stringify(body)
            const { root, messages } = parseRequest(raw)
            expect(messages.map(m => [m.role, m.text])).toEqual([['system','rules'], ['user','same'], ['user','same']])
            const lines = requestJson(root, messages, raw)
            expect(lines.map(line => line.text).join('\n')).toBe(JSON.stringify(body, null, 2))
            expect(lines.filter(line => line.text.includes('same')).map(line => line.message)).toEqual([1, 2])
        }
    })

    it('compacts inline media only for display and preserves the rest of the JSON and message anchors', () => {
        const bytes = 'A'.repeat(4096)
        const body = { messages: [
            {role: 'user', content: [{type:'image_url', image_url:{url:'data:image/png;base64,' + bytes}}, {type:'image', source:{type:'base64', data:bytes}}]},
            {role: 'assistant', content: 'response'},
        ], temperature: 0.5, tools: [{description:'A'.repeat(600)}] }
        const raw = JSON.stringify(body)
        const { root, messages } = parseRequest(raw)
        const lines = requestJson(root, messages, raw)
        const displayed = JSON.parse(lines.map(line => line.text).join('\n'))
        expect(JSON.stringify(displayed.messages).length).toBeLessThan(500)
        expect(displayed.temperature).toBe(0.5)
        expect(displayed.tools).toEqual(body.tools)
        expect(lines.find(line => line.text.includes('response'))?.message).toBe(1)
        expect(JSON.stringify(root)).toBe(raw)
    })

    it('shows tool calls, hides inline image data and leaves unrecognized bodies readable as raw text', () => {
        const { messages } = parseRequest(JSON.stringify({messages: [
            {role: 'assistant', content: null, tool_calls: [{function:{name:'example'}}]},
            {role: 'tool', content: 'result'},
            {role: 'user', content: [{type:'image_url',image_url:{url:'data:image/png;base64,private'}}]},
        ]}))
        expect(messages[0].text).toContain('example')
        expect(messages[1].text).toBe('result')
        expect(messages[2].text).not.toContain('private')
        expect(parseRequest('malformed').messages).toEqual([])
        expect(parseRequest('{"other":123}').messages).toEqual([])
    })
})

describe('bounded native fetch preview', () => {
    it('accepts a bodyless GET and preserves small text', () => {
        expect(previewFetchRequest()).toBe('')
        expect(previewFetchRequest('hello')).toBe('hello')
        expect(previewFetchRequest(undefined, new TextEncoder().encode('안녕'))).toBe('안녕')
    })
    it('limits large requests and marks the preview', () => {
        expect(previewFetchRequest('x'.repeat(1024 * 1024))).toBe('x'.repeat(256 * 1024) + '\n[Body preview truncated]')
    })
    it('lets go of the text behind the preview of a large request', () => {
        const usedAfterCollection = () => {
            queryObjects(Object, { format: 'count' })
            return process.memoryUsage().heapUsed
        }
        const before = usedAfterCollection()
        const previews = Array.from({ length: 8 }, (_, index) => previewFetchRequest(`${index}`.repeat(8 * 1024 * 1024)))
        expect(usedAfterCollection() - before).toBeLessThan(32 * 1024 * 1024)
        expect(previews.map((preview) => preview.length)).toEqual(previews.map(() => 256 * 1024 + 25))
    })
    it('keeps split UTF-8 while bounding a long SSE stream', () => {
        const preview = new FetchBodyPreview(), bytes = new TextEncoder().encode('😀')
        preview.append(bytes.subarray(0, 2)); preview.append(bytes.subarray(2))
        expect(preview.finish()).toBe('😀')
        const large = new FetchBodyPreview()
        for (let i = 0; i < 100; i++) large.append(new Uint8Array(65536).fill(97))
        expect(large.finish()).toBe('a'.repeat(256 * 1024) + '\n[Body preview truncated]')
    })
})
