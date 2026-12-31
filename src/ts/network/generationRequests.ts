import { previewFetchRequest } from './boundedFetchPreview'

export interface PluginGeneration {
    name: string
    plugin: string
    reportsRequests: boolean
    modelId?: string
}

export interface ProviderLogContext {
    generationId: string
    provider?: PluginGeneration
}

interface NativeLog {
    url: string
    response: string
    body: string
    chatId?: string
}

export interface GenerationRequest {
    body: string
    truncated: boolean
    format?: string
    modelId?: string
    native?: WeakRef<NativeLog>
}

// This history belongs to the message inspector. It is never returned by the plugin fetch log API.
const recent: { id: string, request: GenerationRequest }[] = []
const characterLimit = 8_000_000
let characters = 0

export function rememberRequestBody(id: string | undefined, body: string, extra: Omit<GenerationRequest, 'body' | 'truncated'> = {}) {
    if (!id || !body) return
    const truncated = body.length > characterLimit
    if (truncated) body = previewFetchRequest(body)
    return remember(id, { ...extra, body, truncated })
}

function remember(id: string, request: GenerationRequest) {
    while (recent.length && (recent.length >= 20 || characters + request.body.length > characterLimit)) {
        characters -= recent.shift()!.request.body.length
    }
    recent.push({ id, request })
    characters += request.body.length
    return request
}

const loggedObjects = new WeakMap<object, WeakRef<GenerationRequest>>()

export function rememberGenerationRequest(entry: NativeLog, body = entry.body, source?: object) {
    if (!entry.chatId || !body) return
    // A batch response can log the original request object again when polling completes.
    const existing = source && loggedObjects.get(source)?.deref()
    if (existing && recent.some(item => item.id === entry.chatId && item.request === existing)) {
        existing.native = new WeakRef(entry)
        return
    }
    const request = rememberRequestBody(entry.chatId, body, { native: new WeakRef(entry) })
    if (source && request) loggedObjects.set(source, new WeakRef(request))
}

export function requestsForGeneration(id?: string): GenerationRequest[] {
    return recent.filter(item => item.id === id).map(item => item.request)
}

const secret = /^(?:authorization|proxy-authorization|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|continuation[_-]?token|client[_-]?secret|password)$/i

function cleanBody(body: string): string | undefined {
    if (!body) return
    try {
        let redacted = false
        const value = JSON.parse(body, (key, value) => {
            if (!secret.test(key)) return value
            redacted = true
            return '[REDACTED]'
        })
        if (!value || typeof value !== 'object') return
        return redacted ? JSON.stringify(value) : body
    } catch {
        return
    }
}

// A scope is local to one guest instance and survives only as long as its provider call or stream.
export function createProviderReporter(lifetime: AbortSignal, bodyLimit = characterLimit) {
    const scopes = new Map<string, (input: Record<string, unknown>) => boolean>()
    return {
        report(input: unknown) {
            if (lifetime.aborted || !input || typeof input !== 'object') return false
            const data = input as Record<string, unknown>
            return typeof data.scope === 'string' && !!scopes.get(data.scope)?.(data)
        },
        async run<T extends { content: string | ReadableStream<string> }>(
            id: string, provider: PluginGeneration, signal: AbortSignal | undefined,
            allowed: () => boolean, call: (scope: string) => Promise<T>,
        ): Promise<T> {
            const scope = crypto.randomUUID()
            const close = () => {
                scopes.delete(scope)
                signal?.removeEventListener('abort', close)
                lifetime.removeEventListener('abort', close)
            }
            scopes.set(scope, ({ body, format, model }) => {
                if (!allowed() || signal?.aborted || typeof body !== 'string') return false
                const modelId = typeof model === 'string' && model.length <= 512 ? model.trim() || undefined : undefined
                if (modelId) provider.modelId = modelId
                const metadata = { modelId, format: typeof format === 'string' ? format.slice(0, 64) : undefined }
                if (body.length > bodyLimit) {
                    // A partial JSON string cannot be safely redacted.
                    remember(id, { ...metadata, body: '', truncated: true })
                    return false
                }
                const safe = cleanBody(body)
                if (!safe) return false
                rememberRequestBody(id, safe, metadata)
                return true
            })
            lifetime.addEventListener('abort', close, { once: true })
            signal?.addEventListener('abort', close, { once: true })
            let streaming = false
            try {
                const result = await call(scope)
                if (!(result?.content instanceof ReadableStream)) return result
                const pipe = new TransformStream<string, string>()
                void result.content.pipeTo(pipe.writable).then(close, close)
                streaming = true
                return { ...result, content: pipe.readable }
            } finally {
                if (!streaming) close()
            }
        },
    }
}
