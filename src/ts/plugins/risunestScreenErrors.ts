export type RisunestScreenErrorCode = 'captureUnsupported' | 'notVisible' | 'appLocked' | 'captureFailed'

/**
 * A rejection a plugin can tell apart by its name. The message starts with the code as well: the
 * guest sees `[Plugin API: <method>] <code>: <detail>`.
 */
export function risunestScreenError(code: RisunestScreenErrorCode, detail?: string): Error {
    const error = new Error(detail ? `${code}: ${detail}` : code)
    error.name = code
    return error
}
