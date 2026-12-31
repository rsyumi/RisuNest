type Fields = Record<string, unknown>
type Location = { parent: object, key: string }
export interface RequestMessage extends Location {
    role: string
    text: string
}

function object(value: unknown): value is Fields {
    return !!value && typeof value === 'object' && !Array.isArray(value)
}

function compact(key: string, value: unknown) {
    if (typeof value !== 'string') return value
    if (/^data:[^,]+;base64,/i.test(value)) return value.slice(0, value.indexOf(',') + 1) + '[…]'
    if (value.length > 512 && /^(data|bytes|b64_json|file_data|image|audio|images|image_url)$/.test(key)
        && /^[A-Za-z0-9+/_=-]+$/.test(value)) return '[…]'
    return value
}

export function pretty(value: unknown) {
    return JSON.stringify(value, compact, 2)
}

function content(value: unknown): string {
    if (typeof value === 'string') return compact('', value) as string
    if (Array.isArray(value)) return value.map(content).join('\n\n')
    if (!object(value)) return String(value ?? '')
    if (typeof value.text === 'string' && (!value.type || ['text', 'input_text', 'output_text'].includes(String(value.type)))) return value.text
    if (value.type === 'image' || value.type === 'image_url' || value.type === 'input_image') return '[image]'
    if (object(value.inlineData) || object(value.inline_data)) {
        const data = (value.inlineData ?? value.inline_data) as Fields
        return '[' + (data.mimeType ?? data.mime_type ?? 'media') + ']'
    }
    return pretty(value)
}

// Keep the field's location so repeated or identical messages still have distinct JSON targets.
export function parseRequest(body: string) {
    const messages: RequestMessage[] = []
    try {
        const root: unknown = JSON.parse(body)
        function append(parent: object, key: string, block: unknown, fallback: string) {
            let role = fallback
            let text = ''
            if (object(block)) {
                role = String(block.role ?? (block.type === 'function_call' || block.type === 'function_call_output' ? block.type : fallback))
                const parts = block.content ?? block.parts ?? block.message
                if (parts != null) text = content(parts)
                if (block.tool_calls || block.function_call) {
                    text += (text ? '\n\n' : '') + pretty(block.tool_calls ?? block.function_call)
                }
            }
            messages.push({ parent, key, role, text: text || content(block) })
        }
        function read(record: Fields, key: string, role: string) {
            const field = record[key]
            if (Array.isArray(field)) {
                field.forEach((item, index) => append(field, String(index), item, role))
            } else if (field != null) {
                append(record, key, field, role)
            }
        }
        function extract(data: unknown) {
            if (!object(data)) return
            if (Array.isArray(data.requests)) {
                for (const request of data.requests) {
                    if (object(request)) extract(request.params ?? request.body)
                }
                return
            }
            for (const key of ['system', 'systemInstruction', 'system_instruction', 'instructions', 'preamble']) {
                read(data, key, 'system')
            }
            for (const key of ['chat_history', 'messages', 'contents', 'input', 'prompt', 'message']) {
                read(data, key, 'user')
            }
        }
        extract(root)
        return { root, messages }
    } catch {
        return { root: undefined, messages: [] }
    }
}

export function requestJson(root: unknown, messages: RequestMessage[], raw: string) {
    const lines: { text: string, message?: number }[] = []
    const targets = new Map<object, Map<string, number>>()
    messages.forEach(({ parent, key }, index) => {
        if (!targets.has(parent)) targets.set(parent, new Map())
        targets.get(parent)!.set(key, index)
    })
    function write(value: unknown, depth = 0, prefix = '', suffix = '', message?: number, field = '') {
        // Bound the DOM and indentation even for deeply nested tool schemas.
        if (depth > 60 || lines.length >= 20000) throw new RangeError()
        const indent = '  '.repeat(depth)
        if (value && typeof value === 'object' && Object.keys(value).length) {
            const list = Array.isArray(value)
            lines.push({ text: indent + prefix + (list ? '[' : '{'), message })
            const children = Object.entries(value)
            children.forEach(([key, child], index) => {
                write(child, depth + 1, list ? '' : JSON.stringify(key) + ': ', index === children.length - 1 ? '' : ',',
                    targets.get(value)?.get(key) ?? message, list ? field : key)
            })
            lines.push({ text: indent + (list ? ']' : '}') + suffix, message })
        } else {
            lines.push({ text: indent + prefix + JSON.stringify(compact(field, value)) + suffix, message })
        }
    }
    try {
        if (root !== undefined) write(root)
    } catch {
        lines.length = 0
    }
    if (lines.length) return lines
    const text = raw.replace(/(data:[\w.+/;-]+;base64,)[a-z\d+/=_-]+/gi, '$1[…]')
    return [{ text, message: undefined }]
}
