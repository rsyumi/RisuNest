import { createHash } from 'node:crypto'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

type Refresh = { url: string, clientId: string, clientSecret: string, refreshToken: string, tokenUrl: string }
const mocks = vi.hoisted(() => ({
    configured: [] as string[],
    db: { authRefreshes: [] as Refresh[], modules: [] as { name: string, mcp: { url: string } }[] },
    status: 'none',
    toasts: [] as string[],
    input: vi.fn(),
    openURL: vi.fn(),
    startLocal: vi.fn(),
}))
vi.mock(import('src/ts/globalApi.svelte'), () => ({ fetchNative: vi.fn(), openURL: mocks.openURL }))
vi.mock('src/ts/storage/database.svelte', () => ({ getDatabase: () => mocks.db, getCurrentChat: () => undefined }))
vi.mock('src/ts/stores.svelte', async () => ({
    DBState: { db: mocks.db },
    alertStore: (await import('svelte/store')).readable({}, set => set({ type: mocks.status, msg: '' })),
}))
vi.mock('../modules', () => ({ getModuleMcps: () => [...mocks.configured] }))
vi.mock('src/ts/alert', () => ({ alertError: vi.fn(), alertInput: mocks.input, alertConfirm: async () => true, alertNormal: vi.fn(),
    alertToast: (text: string) => { mocks.toasts.push(text) },
}))
vi.mock('src/ts/util', () => ({ sleep: (ms: number) => new Promise(resolve => setTimeout(resolve, ms)) }))
vi.mock('src/ts/platform', async () => (await import('src/ts/platform.testSupport')).platformModule(() => ({ runtime: 'tauri', os: 'windows' })))
vi.mock('@tauri-apps/plugin-shell', () => ({ Command: { create: mocks.startLocal } }))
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

const local = 'stdio:' + JSON.stringify({ command: 'npx', args: ['-y', 'synthetic'] })
/** The synthetic local server: seconds until it reads its input, and what became of its processes. */
let install: { seconds: number, starts: number, running: number, unread: number, exit: () => void }

function startLocal() {
    const listeners: { close?: () => void, line?: (line: string) => void } = {}
    let running = false
    let unread: string[] = []
    const read = () => {
        for (const line of unread.splice(0)) {
            const message = JSON.parse(line)
            const result = message.method === 'ping' ? {} : answer(message, 'local')?.result
            if (running && result) listeners.line!(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
        }
    }
    const end = () => {
        if (!running) return
        running = false
        install.running--
        listeners.close!()
    }
    let reads = false
    return {
        on: (_: 'close', listener: () => void) => { listeners.close = listener },
        stdout: { on: (_: 'data', listener: (line: string) => void) => { listeners.line = listener } },
        spawn: async () => {
            running = true
            install.starts++
            install.running++
            install.exit = end
            if (install.seconds < Infinity) setTimeout(() => { reads = true; read() }, install.seconds * 1000)
            return {
                kill: async () => end(),
                write: async (line: string) => {
                    unread.push(line)
                    install.unread = Math.max(install.unread, unread.join('').length)
                    if (reads) read()
                },
            }
        },
    }
}

let requests: string[]
let legacyState: 'up' | 'down' | 'silent'
let legacyEvents: ReadableStreamDefaultController<Uint8Array>
let validToken: string
let refreshes: Record<string, object>
let legacyRefusal: { calls: number, status: number }
/** Milliseconds until the ordinary server answers. */
let latency: number

/** A legacy event-stream server, an ordinary one, and one behind a login. */
async function serve(url: string, options: { method: string, headers: Record<string, string>, body?: string, signal?: AbortSignal }) {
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
        if (options.body!.includes('tools/call') && legacyRefusal.calls-- > 0) return json({}, legacyRefusal.status)
        const result = answer(JSON.parse(options.body!), 'lookup')
        if (result) emit(`event: message\ndata: ${JSON.stringify(result)}\n\n`)
        return new Response('', { status: 202 })
    }
    if (host.startsWith('silent')) return new Promise<never>((_, reject) => options.signal?.addEventListener('abort', () => reject(options.signal!.reason)))
    if (host === 'other.invalid' && latency) await new Promise(resolve => setTimeout(resolve, latency))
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

/** Runs the clock until `work` ends and tells how many seconds that took. */
async function timed<T>(work: Promise<T>) {
    const start = Date.now()
    let result: { value?: T, error?: unknown } | undefined
    work.then(value => { result = { value } }, error => { result = { error } })
    while (!result && Date.now() - start < 1_000_000) await vi.advanceTimersByTimeAsync(100)
    return { ...result, seconds: Math.round((Date.now() - start) / 1000) }
}

beforeEach(() => {
    vi.resetModules()
    vi.useFakeTimers()
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    // The real one works on another thread, and the fake clock would run ahead of it.
    vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (_, data) =>
        new Uint8Array(createHash('sha256').update(data as Uint8Array).digest()).buffer)
    vi.mocked(fetchNative).mockReset().mockImplementation(serve as never)
    mocks.openURL.mockReset()
    mocks.configured = []
    mocks.db.authRefreshes = []
    mocks.db.modules = [{ name: 'Library', mcp: { url: legacy } }, { name: 'Vault', mcp: { url: guarded } }]
    mocks.status = 'none'
    mocks.toasts = []
    requests = []
    legacyState = 'up'
    validToken = 'none'
    refreshes = {}
    legacyRefusal = { calls: 0, status: 0 }
    latency = 0
    install = { seconds: 0, starts: 0, running: 0, unread: 0, exit: () => {} }
    mocks.startLocal.mockReset().mockImplementation(startLocal)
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
    expect(await callTool('other', {})).toEqual([{ type: 'text', text: 'other answered' }])
    expect(await callTool('lookup', {})).toEqual([{ type: 'text', text: expect.stringMatching(/^Error calling lookup: /) }])
    expect(await callTool('unknown', {})).toEqual([{ type: 'text', text: 'Tool unknown not found on any MCP' }])
    await Promise.all([getTools(), getTools(), getTools()])
    const { language } = await import('src/lang')
    expect(mocks.toasts).toEqual([language.mcpToolsUnavailable('Library')])

    legacyState = 'up'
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

it.each([true, false])('waits only for a while for servers that do not answer (listed before: %s)', async (listed) => {
    mocks.configured = [legacy, other]
    const { getTools, callTool } = await import('./mcp')
    if (listed) await getTools()
    mocks.configured = ['https://silent-1.invalid/mcp', legacy, 'https://silent-2.invalid/mcp', other]
    legacyState = 'silent'
    if (listed) legacyEvents.close()
    await vi.advanceTimersByTimeAsync(0)

    const first = await timed(getTools())
    expect(names(first.value!)).toEqual(['other'])
    expect(first.seconds).toBeLessThan(15)
    expect((await timed(getTools())).seconds).toBe(0)

    legacyState = 'up'
    await vi.advanceTimersByTimeAsync(60_000)
    // A tool call does not wait for them again, and the next message does.
    expect(await timed(callTool('other', {}))).toEqual({ value: [{ type: 'text', text: 'other answered' }], seconds: 0 })
    expect(names((await timed(getTools())).value!)).toEqual(['lookup', 'other'])
})

it('uses a server that takes a moment beside one that does not answer', async () => {
    const silent = 'https://silent.invalid/mcp'
    mocks.configured = [silent, other]
    mocks.db.modules = [{ name: 'Silent', mcp: { url: silent } }, { name: 'Other', mcp: { url: other } }]
    latency = 100
    const { getTools, callTool } = await import('./mcp')
    expect(names((await timed(getTools())).value!)).toEqual(['other'])
    expect(mocks.toasts).toEqual([(await import('src/lang')).language.mcpToolsUnavailable('Silent')])
    expect((await timed(callTool('other', {}))).value).toEqual([{ type: 'text', text: 'other answered' }])
})

it('connects for a message when the person who waits for the same server leaves', async () => {
    mocks.configured = [other]
    latency = 1500
    const { getTools, inspectMCPs } = await import('./mcp')
    const person = new AbortController()
    const refresh = inspectMCPs(person.signal)
    await vi.advanceTimersByTimeAsync(100)
    const send = getTools()
    await vi.advanceTimersByTimeAsync(400)
    person.abort()
    expect(names((await timed(send)).value!)).toEqual(['other'])
    expect((await refresh).tools).toEqual([])
    expect(mocks.toasts).toEqual([])
})

it('ends the wait for a silent server when the request is stopped', async () => {
    mocks.configured = ['https://silent.invalid/mcp']
    const { getTools } = await import('./mcp')
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 1000)
    expect(await timed(getTools(undefined, controller.signal))).toMatchObject({ error: { name: 'AbortError' }, seconds: 1 })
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
    const { getTools, inspectMCPs } = await import('./mcp')
    expect(names(await getTools())).toEqual(['other'])
    expect(names(await getTools())).toEqual(['other'])
    expect(mocks.openURL).not.toHaveBeenCalled()
    expect(mocks.toasts).toEqual([(await import('src/lang')).language.mcpLoginRequired('Vault')])

    vi.mocked(fetchNative).mockImplementation(async (url, options) => url.endsWith('/register')
        ? json({ client_id: 'client', client_secret: 'secret' }, 201) as never
        : serve(url, options as never) as never)
    mocks.input.mockRejectedValue(new Error('closed'))
    // A message that connects at the same moment does not take the login away.
    await Promise.all([getTools(), inspectMCPs()])
    expect(mocks.openURL).toHaveBeenCalledOnce()
})

it('asks for one login after the other', async () => {
    mocks.configured = [guarded, 'https://guarded.invalid/second']
    vi.mocked(fetchNative).mockImplementation(async (url, options) => url.endsWith('/register')
        ? json({ client_id: 'client', client_secret: 'secret' }, 201) as never
        : serve(url, options as never) as never)
    let close!: (reason: Error) => void
    mocks.input.mockImplementation(() => new Promise((_, reject) => { close = reject }))
    const { inspectMCPs } = await import('./mcp')
    const refresh = inspectMCPs()
    await vi.waitFor(() => expect(mocks.openURL).toHaveBeenCalled())
    await vi.advanceTimersByTimeAsync(1000)
    expect(mocks.openURL).toHaveBeenCalledOnce()
    close(new Error('closed'))
    await vi.waitFor(() => expect(mocks.openURL).toHaveBeenCalledTimes(2))
    close(new Error('closed'))
    await refresh
})

it('opens no login after the person cancelled it, and the next one does not wait for it', async () => {
    mocks.configured = [guarded]
    let person = new AbortController()
    let loginServer: 'silent' | 'cancelled' | 'up' = 'silent'
    vi.mocked(fetchNative).mockImplementation(async (url, options) => {
        if (loginServer === 'silent' && url.includes('.well-known')) return serve('https://silent.invalid', options as never)
        if (!url.endsWith('/register')) return serve(url, options as never) as never
        if (loginServer === 'cancelled') person.abort()
        return json({ client_id: 'client', client_secret: 'secret' }, 201) as never
    })
    mocks.input.mockRejectedValue(new Error('closed'))
    const { inspectMCPs } = await import('./mcp')
    setTimeout(() => person.abort(), 1000)
    expect((await timed(inspectMCPs(person.signal))).seconds).toBe(1)

    person = new AbortController()
    loginServer = 'cancelled'
    await timed(inspectMCPs(person.signal))
    expect(person.signal.aborted).toBe(true)
    loginServer = 'up'
    // This login starts after the cancelled one has ended.
    await timed(inspectMCPs())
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

it('uses a refresh token once for messages sent together', async () => {
    mocks.db.authRefreshes = [stored('first')]
    refreshes = { first: { access_token: 'fresh', refresh_token: 'second' } }
    validToken = 'fresh'
    vi.mocked(fetchNative).mockImplementation((async (url: string, options: Parameters<typeof serve>[1]) => {
        await new Promise(resolve => setTimeout(resolve, 50))
        const response = await serve(url, options)
        if (url.endsWith('/token')) refreshes = {}
        return response
    }) as never)
    const { getTools } = await import('./mcp')
    // Vitest does not finish two first imports of a mocked module at the same time.
    await getTools()
    mocks.configured = [guarded]

    const { value } = await timed(Promise.all([getTools(), getTools()]))
    expect(value!.map(names)).toEqual([['guarded'], ['guarded']])
    expect(mocks.db.authRefreshes).toEqual([stored('second')])
})

it.each([401, 404])('connects again when a legacy server answers a call with %i', async (status) => {
    mocks.configured = [legacy]
    mocks.db.authRefreshes = [{ ...stored('valid'), url: legacy, tokenUrl: 'https://legacy.invalid/token' }]
    vi.mocked(fetchNative).mockImplementation((async (url: string, options: Parameters<typeof serve>[1]) => {
        if (url.endsWith('/token')) return json({ access_token: 'valid' })
        return options.headers.Authorization ? serve(url, options) : json({}, 401)
    }) as never)
    const { getTools, callTool } = await import('./mcp')
    await getTools()

    legacyRefusal = { calls: 1, status }
    expect(await callTool('lookup', {})).toEqual([{ type: 'text', text: 'lookup answered' }])
    legacyRefusal = { calls: 5, status }
    expect(await callTool('lookup', {})).toEqual([{ type: 'text', text: expect.stringMatching(/^Error calling lookup: /) }])
    expect(legacyRefusal.calls).toBe(3)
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

it('adds a local server whose first start installs it', async () => {
    install.seconds = 240
    const { getMCPMeta } = await import('./mcp')
    expect((await timed(getMCPMeta([local]))).value).toMatchObject({ [local]: { serverInfo: { name: 'Synthetic' } } })
    expect(install).toMatchObject({ starts: 1, running: 1 })
    // The pipe to a process that does not read holds 4 KiB on Windows, and a write beyond that blocks the app.
    expect(install.unread).toBeLessThan(4096)
})

it('leaves a local server that is still starting alone and uses it once it answers', async () => {
    install.seconds = 60
    const { getTools } = await import('./mcp')
    // Vitest does not finish two first imports of a mocked module at the same time.
    await getTools()
    mocks.configured = [local, other]
    const first = await timed(Promise.all([getTools(), getTools()]))
    expect(first.value!.map(names)).toEqual([['other'], ['other']])
    expect(first.seconds).toBeLessThan(15)

    await vi.advanceTimersByTimeAsync(60_000)
    expect(names((await timed(getTools())).value!)).toEqual(['local', 'other'])
    expect(install.starts).toBe(1)

    mocks.configured = [other]
    await getTools()
    expect(install.running).toBe(0)
})

it.each<[string, (stop: AbortController, api: typeof import('./mcp')) => unknown, number]>([
    ['it never answers', () => {}, 300],
    ['its process ends', () => install.exit(), 20],
    ['the user stops', (stop) => stop.abort(), 20],
])('ends the start of a local server when %s', async (_, act, seconds) => {
    install.seconds = Infinity
    const api = await import('./mcp')
    const stop = new AbortController()
    setTimeout(() => act(stop, api), 20_000)
    const added = await timed(api.getMCPMeta([local], stop.signal))
    expect(added.value ?? {}).not.toHaveProperty([local])
    expect(added.seconds).toBe(seconds)
    expect(install).toMatchObject({ starts: 1, running: 0 })
})

it('ends the start of a local server whose module is turned off', async () => {
    mocks.configured = [local]
    install.seconds = Infinity
    const { getTools } = await import('./mcp')
    await timed(getTools())
    expect(install.running).toBe(1)
    mocks.configured = []
    await getTools()
    expect(install.running).toBe(0)
})

it('keeps a local server that the user adds while a message is sent', async () => {
    mocks.input.mockReset().mockResolvedValue(local)
    install.seconds = 20
    const { getTools, importMCPModule } = await import('./mcp')
    const adding = importMCPModule()
    await vi.advanceTimersByTimeAsync(5000)
    await getTools()
    await timed(adding)
    expect(mocks.db.modules.map(module => module.mcp.url)).toContain(local)
})

it('shows the working servers when a local one does not start', async () => {
    mocks.configured = [local, other]
    mocks.startLocal.mockImplementation(() => ({ ...startLocal(), spawn: async () => { throw new Error('synthetic start failure') } }))
    const { inspectMCPs } = await import('./mcp')
    const { meta, tools, failure } = await inspectMCPs()
    expect(Object.keys(meta)).toEqual([other])
    expect(names(tools)).toEqual(['other'])
    expect(String(failure)).toContain('synthetic start failure')
})
