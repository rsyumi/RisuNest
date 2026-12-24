import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock(import('src/ts/globalApi.svelte'), () => ({ fetchNative: vi.fn(), openURL: vi.fn() }))
vi.mock('src/ts/alert', () => ({ alertInput: vi.fn() }))

import { fetchNative } from 'src/ts/globalApi.svelte'
import { MCPClient, type SseEventDetail } from './mcplib'

type Sent = { url: string, method: string, headers: Record<string, string>, message: { id?: string, method?: string }, signal?: AbortSignal }

const serverInfo = { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'Synthetic', version: '1' } }
const event = (id: string | undefined, result: object, newline = '\n') =>
    `event: message${newline}data: ${JSON.stringify({ jsonrpc: '2.0', id, result })}${newline}${newline}`
const stream = (text: string, headers: Record<string, string> = {}) =>
    new Response(text, { headers: { 'Content-Type': 'text/event-stream', ...headers } })

function serve(answer: (sent: Sent) => Response) {
    const sent: Sent[] = []
    vi.mocked(fetchNative).mockImplementation(async (url, options) => {
        const request = {
            url, method: options.method, headers: options.headers, signal: options.signal,
            message: options.body ? JSON.parse(options.body as string) : {},
        } as Sent
        sent.push(request)
        return answer(request) as never
    })
    return sent
}

beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => undefined) })

it('reads event streams with CRLF lines and keeps the session they open', async () => {
    const sent = serve(({ message }) => message.method === 'initialize'
        ? stream(event(message.id, serverInfo, '\r\n'), { 'Mcp-Session-Id': 'session-1' })
        : stream(event(message.id, { tools: [{ name: 'lookup' }] }, '\r\n')))
    let tools: unknown
    void new MCPClient('https://synthetic.invalid/mcp').getToolList().then(list => { tools = list })

    await vi.waitFor(() => expect(tools).toEqual([{ name: 'lookup' }]))
    expect(sent.find(({ message }) => message.method === 'tools/list')?.headers['Mcp-Session-Id']).toBe('session-1')
})

it('ends a call whose event stream closes without an answer', async () => {
    serve(({ message }) => stream(message.method === 'initialize' ? event(message.id, serverInfo) : ': keep-alive\n\n'))
    let result: unknown
    void new MCPClient('https://synthetic.invalid/mcp').callTool('lookup', {}).then(content => { result = content })

    await vi.waitFor(() => expect(result).toEqual([
        { type: 'text', text: expect.stringMatching(/^Error calling lookup: .*Connection closed/) },
    ]))
})

it.each([404, 405])('ends calls on a lost legacy event stream and connects again for the next one (%i)', async (refusal) => {
    let events!: ReadableStreamDefaultController<Uint8Array>
    const emit = (text: string) => events.enqueue(new TextEncoder().encode(text))
    let answering = false
    const sent = serve(({ method, message }) => {
        if (method === 'GET') {
            const body = new ReadableStream<Uint8Array>({ start(controller) { events = controller } })
            emit('event: endpoint\ndata: /messages\n\n')
            return new Response(body)
        }
        if (message.method === 'initialize' && sent.at(-1)!.url.endsWith('/sse')) return new Response('', { status: refusal })
        if (message.method === 'initialize') emit(event(message.id, serverInfo))
        else if (answering) emit(event(message.id, { content: [{ type: 'text', text: 'found' }] }))
        return new Response('', { status: 202 })
    })
    const client = new MCPClient('https://synthetic.invalid/sse')
    let lost: unknown
    void client.callTool('lookup', {}).then(content => { lost = content })
    await vi.waitFor(() => expect(sent.at(-1)?.message.method).toBe('tools/call'))
    events.error(new Error('synthetic disconnect'))
    await vi.waitFor(() => expect(lost).toEqual([{ type: 'text', text: expect.stringContaining('Connection closed') }]))

    answering = true
    let found: unknown
    void client.callTool('lookup', {}).then(content => { found = content })
    await vi.waitFor(() => expect(found).toEqual([{ type: 'text', text: 'found' }]))

    client.destroy()
    expect(sent.findLast(({ method }) => method === 'GET')?.signal?.aborted).toBe(true)
})

function streamOf(chunks: string[]) {
    const encoder = new TextEncoder()
    return new ReadableStream<Uint8Array>({
        start(controller) {
            for (const chunk of chunks) {
                controller.enqueue(encoder.encode(chunk))
            }
            controller.close()
        },
    })
}

async function collectEvents(client: MCPClient, chunks: string[]) {
    const events: SseEventDetail['data'][] = []
    const listener = (event: Event) => {
        const detail = (event as CustomEvent<SseEventDetail>).detail
        if (detail.mcpClientObjectId === client.mcpClientObjectId) {
            events.push(detail.data)
        }
    }
    document.addEventListener('mcp-sse', listener)
    try {
        await client.connectSSE(streamOf(chunks))
    } finally {
        document.removeEventListener('mcp-sse', listener)
    }
    return events
}

describe('MCPClient.connectSSE', () => {
    // sse-starlette (used by the Python MCP SDK's SSE transport) terminates lines with CRLF
    it('parses a CRLF event split across chunks', async () => {
        const client = new MCPClient('http://localhost:8000/sse')
        const events = await collectEvents(client, [
            'event: message\r\ndata: {"jsonrpc":"2.0","id":"2","result":{}}\r',
            '\n\r',
            '\n',
        ])
        expect(events).toHaveLength(1)
        expect(events[0].id).toBe('2')
    })

    it('accepts field lines without the optional space after the colon', async () => {
        const client = new MCPClient('http://localhost:8000/sse')
        const events = await collectEvents(client, [
            'event:message\ndata:{"jsonrpc":"2.0","id":"3","result":{}}\n\n',
        ])
        expect(events).toHaveLength(1)
        expect(events[0].id).toBe('3')
    })
})
