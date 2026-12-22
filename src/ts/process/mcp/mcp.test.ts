import { afterEach, beforeEach, expect, it, vi } from 'vitest'

type Refresh = { url: string, clientId: string, clientSecret: string, refreshToken: string, tokenUrl: string }
const mocks = vi.hoisted(() => ({
    configured: [] as string[],
    db: { authRefreshes: [] as Refresh[], modules: [] as { name: string, mcp: { url: string } }[] },
    status: 'none',
    toasts: [] as string[],
    input: vi.fn(),
    openURL: vi.fn(),
}))
vi.mock(import('src/ts/globalApi.svelte'), () => ({ fetchNative: vi.fn(), openURL: mocks.openURL }))
vi.mock('src/ts/storage/database.svelte', () => ({ getDatabase: () => mocks.db, getCurrentChat: () => undefined }))
vi.mock('src/ts/stores.svelte', async () => ({
    DBState: { db: mocks.db },
    alertStore: (await import('svelte/store')).readable({}, set => set({ type: mocks.status, msg: '' })),
}))
vi.mock('../modules', () => ({ getModuleMcps: () => [...mocks.configured] }))
vi.mock('src/ts/alert', () => ({ alertError: vi.fn(), alertInput: mocks.input, alertConfirm: vi.fn(), alertNormal: vi.fn(),
    alertToast: (text: string) => { mocks.toasts.push(text) },
}))
vi.mock('src/ts/util', () => ({ sleep: async () => {} }))
vi.mock('./pluginmcp', () => ({ registeredCustomPluginMCPs: new Map() }))
vi.mock('./risuaccess', () => ({ RisuAccessClient: class {
    async checkHandshake() {}
    async getToolList() { return [] }
    destroy() {}
} }))

import { fetchNative } from 'src/ts/globalApi.svelte'

const legacy = 'https://legacy.invalid/sse'
const other = 'https://other.invalid/mcp'
const guarded = 'https://guarded.invalid/mcp'
const info = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'Synthetic', version: '1' } }
const json = (value: object, status = 200) =>
    new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })

let requests: string[]
let legacyState: 'up' | 'down' | 'silent'
let legacyEvents: ReadableStreamDefaultController<Uint8Array>
let validToken: string
let refreshes: Record<string, object>

/** A legacy event-stream server, an ordinary one, and one behind a login. */
async function serve(url: string, options: { method: string, headers: Record<string, string>, body?: string }) {
    requests.push(url)
    const { host, pathname } = new URL(url)
    if (host === 'legacy.invalid') {
        if (legacyState === 'down') throw new Error('connection refused')
        if (legacyState === 'silent') return new Promise<never>(() => {})
        const emit = (text: string) => legacyEvents.enqueue(new TextEncoder().encode(text))
        if (options.method === 'GET') {
            const body = new ReadableStream<Uint8Array>({ start(controller) { legacyEvents = controller } })
            emit('event: endpoint\ndata: /messages\n\n')
            return new Response(body)
        }
        if (pathname === '/sse') return new Response('', { status: 404 })
        const result = answer(JSON.parse(options.body!), 'lookup')
        if (result) emit(`event: message\ndata: ${JSON.stringify(result)}\n\n`)
        return new Response('', { status: 202 })
    }
    if (pathname === '/token') {
        const refreshed = refreshes[new URLSearchParams(options.body).get('refresh_token')!]
        return refreshed ? json(refreshed) : json({ error: 'invalid_grant' }, 400)
    }
    if (host === 'guarded.invalid' && options.headers.Authorization !== `Bearer ${validToken}`) return json({}, 401)
    return json(answer(JSON.parse(options.body!), host === 'other.invalid' ? 'other' : 'guarded') ?? {})
}

function answer(message: { id?: string, method: string }, tool: string) {
    const result = message.method === 'initialize' ? info
        : message.method === 'tools/list' ? { tools: [{ name: tool }] }
        : message.method === 'tools/call' ? { content: [{ type: 'text', text: `${tool} answered` }] }
        : undefined
    return result && { jsonrpc: '2.0', id: message.id, result }
}

const names = (tools: { name: string }[]) => tools.map(tool => tool.name)

beforeEach(() => {
    vi.resetModules()
    vi.useFakeTimers()
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.mocked(fetchNative).mockReset().mockImplementation(serve as never)
    mocks.openURL.mockReset()
    mocks.db.authRefreshes = []
    mocks.db.modules = [{ name: 'Library', mcp: { url: legacy } }, { name: 'Vault', mcp: { url: guarded } }]
    mocks.status = 'none'
    mocks.toasts = []
    requests = []
    legacyState = 'up'
    validToken = 'none'
    refreshes = {}
})
afterEach(() => { vi.useRealTimers() })

it('sends without a server that went away and takes it back later', async () => {
    mocks.configured = [legacy, other]
    const { getTools, callTool } = await import('./mcp')
    expect(names(await getTools())).toEqual(['lookup', 'other'])

    legacyState = 'down'
    legacyEvents.close()
    await vi.advanceTimersByTimeAsync(0)
    expect(names(await getTools())).toEqual(['other'])
    const tried = requests.length
    expect(await callTool('other', {})).toEqual([{ type: 'text', text: 'other answered' }])
    expect(await callTool('lookup', {})).toEqual([{ type: 'text', text: expect.stringMatching(/^Error calling lookup: /) }])
    expect(await callTool('unknown', {})).toEqual([{ type: 'text', text: 'Tool unknown not found on any MCP' }])
    expect(names(await getTools())).toEqual(['other'])
    expect(requests.slice(tried).filter(url => url.startsWith(legacy))).toEqual([])

    vi.setSystemTime(Date.now() + 5 * 60_000)
    expect(names(await getTools())).toEqual(['other'])
    const { language } = await import('src/lang')
    expect(mocks.toasts).toEqual([language.mcpToolsUnavailable('Library')])

    legacyState = 'up'
    vi.setSystemTime(Date.now() + 5 * 60_000)
    expect(names(await getTools())).toEqual(['lookup', 'other'])
    expect(await callTool('lookup', {})).toEqual([{ type: 'text', text: 'lookup answered' }])
    expect(mocks.toasts).toHaveLength(1)

    legacyState = 'down'
    legacyEvents.close()
    await vi.advanceTimersByTimeAsync(0)
    await getTools()
    expect(mocks.toasts).toEqual([language.mcpToolsUnavailable('Library'), language.mcpToolsUnavailable('Library')])
})

it('tells about a lost server once the progress of a running task is gone', async () => {
    mocks.configured = [legacy]
    legacyState = 'down'
    mocks.status = 'wait'
    const { getTools } = await import('./mcp')
    await getTools()
    expect(mocks.toasts).toEqual([])
    mocks.status = 'none'
    await getTools()
    expect(mocks.toasts).toEqual([(await import('src/lang')).language.mcpToolsUnavailable('Library')])
})

it.each([true, false])('waits only for a while for a server that does not answer (listed before: %s)', async (listed) => {
    mocks.configured = [legacy, other]
    const { getTools } = await import('./mcp')
    if (listed) await getTools()
    legacyState = 'silent'
    if (listed) legacyEvents.close()
    await vi.advanceTimersByTimeAsync(0)

    let tools: { name: string }[] | undefined
    void getTools().then(list => { tools = list })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(names(tools!)).toEqual(['other'])
})

it('stops a request that ends while the tools are listed', async () => {
    mocks.configured = [legacy]
    const { getTools } = await import('./mcp')
    await getTools()
    legacyState = 'down'
    legacyEvents.close()
    await vi.advanceTimersByTimeAsync(0)
    const controller = new AbortController()
    vi.mocked(fetchNative).mockImplementation(async () => { controller.abort(); throw new Error('stopped') })

    await expect(getTools({ signal: controller.signal } as never)).rejects.toMatchObject({ name: 'AbortError' })
})

const stored = (refreshToken: string): Refresh => ({
    url: guarded, clientId: 'client', clientSecret: 'secret', refreshToken, tokenUrl: 'https://guarded.invalid/token',
})

it('asks for a login only when a person opens the servers', async () => {
    mocks.configured = [guarded, other]
    mocks.db.authRefreshes = [stored('expired')]
    const { getTools, initializeMCPs } = await import('./mcp')
    expect(names(await getTools())).toEqual(['other'])
    expect(names(await getTools())).toEqual(['other'])
    expect(mocks.openURL).not.toHaveBeenCalled()
    expect(mocks.toasts).toEqual([(await import('src/lang')).language.mcpLoginRequired('Vault')])

    vi.mocked(fetchNative).mockImplementation(async (url, options) => url.endsWith('/register')
        ? json({ client_id: 'client', client_secret: 'secret' }, 201) as never
        : serve(url, options as never) as never)
    mocks.input.mockRejectedValue(new Error('closed'))
    await initializeMCPs(undefined, true)
    expect(mocks.openURL).toHaveBeenCalledOnce()
})

it('logs in again with the refresh token stored last and keeps the one that replaces it', async () => {
    mocks.configured = [guarded]
    mocks.db.authRefreshes = [stored('older'), { ...stored('foreign'), url: other }, stored('newest')]
    refreshes = { newest: { access_token: 'fresh', refresh_token: 'rotated' } }
    validToken = 'fresh'
    const { getTools } = await import('./mcp')

    expect(names(await getTools())).toEqual(['guarded'])
    expect(mocks.openURL).not.toHaveBeenCalled()
    expect(mocks.db.authRefreshes).toEqual([{ ...stored('foreign'), url: other }, stored('rotated')])
})

it('answers a call after the access token expired', async () => {
    mocks.configured = [guarded]
    mocks.db.authRefreshes = [stored('valid')]
    refreshes = { valid: { access_token: 'first' } }
    validToken = 'first'
    const { getTools, callTool } = await import('./mcp')
    await getTools()

    refreshes = { valid: { access_token: 'second' } }
    validToken = 'second'
    expect(await callTool('guarded', {})).toEqual([{ type: 'text', text: 'guarded answered' }])

    // A server that keeps refusing the call itself gets one more try, not an endless one.
    vi.mocked(fetchNative).mockImplementation((async (url: string, options: Parameters<typeof serve>[1]) =>
        options.body?.includes('tools/call') ? (requests.push('refused call'), json({}, 401)) : serve(url, options)) as never)
    expect(await callTool('guarded', {})).toEqual([{ type: 'text', text: expect.stringMatching(/^Error calling guarded: /) }])
    expect(requests.filter(url => url === 'refused call')).toHaveLength(2)
})

it('does not refresh over and over for a server that refuses the refreshed token', async () => {
    mocks.configured = [guarded]
    mocks.db.authRefreshes = [stored('valid')]
    refreshes = { valid: { access_token: 'refused' } }
    const { getTools } = await import('./mcp')

    expect(await getTools()).toEqual([])
    expect(requests.filter(url => url.endsWith('/token'))).toHaveLength(1)
})
