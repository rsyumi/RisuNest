// OpenAI models give the arguments of a tool call as JSON text, Claude and Gemini as an object. The conversation
// keeps what the model gave, so a request to another provider converts it.

export function toolArgumentsText(value: unknown): string {
    return typeof value === 'string' ? value : JSON.stringify(value ?? {})
}

export function toolArgumentsObject(value: unknown): any {
    if (typeof value !== 'string') return value ?? {}
    try {
        const parsed = JSON.parse(value)
        if (parsed && typeof parsed === 'object') return parsed
    } catch {}
    return {}
}
