import type { ActiveConversationSession } from '../storage/activeConversationSession'
import type { Message } from '../storage/database.svelte'

interface SharedForm {
    rows: readonly Message[]
    count: number
    /** Joined elements that are the same for every reader, and the rows that each reader renders itself. */
    parts: (string | { index: number, callStack: number })[]
    /** The parser's call count after the whole form. */
    callStack: number
}

/**
 * What history macros make of the messages of one conversation state, for several parses of it.
 * A message whose text runs a macro is rendered again by each parse, since the macro can read the row it is for.
 */
export class SharedHistory {
    /** The parser sets it when a macro or a block runs. */
    evaluated = false
    private readonly forms = new Map<string, SharedForm>()

    /** The array elements `element` gives for `rows`, joined. Null leaves a message out. */
    render(
        form: string,
        rows: readonly Message[],
        reader: { callStack?: number },
        element: (row: Message) => string | null,
    ): string {
        const callStack = reader.callStack ?? 0
        // The parser refuses every text from its twentieth call on.
        const key = `${form}:${Math.min(callStack, 20)}`
        const known = this.forms.get(key)
        try {
            if (known?.rows === rows && known.count === rows.length) {
                const elements = known.parts.map((part) => {
                    if (typeof part === 'string') return part
                    reader.callStack = part.callStack
                    return element(rows[part.index])!
                })
                reader.callStack = Math.max(callStack, known.callStack)
                return elements.join(',')
            }
            const elements: string[] = []
            const parts: SharedForm['parts'] = []
            let same: string[] = []
            const endSame = () => {
                if (same.length > 0) parts.push(same.join(','))
                same = []
            }
            rows.forEach((row, index) => {
                const before = reader.callStack ?? 0
                this.evaluated = false
                const text = element(row)
                if (text === null) return
                elements.push(text)
                if (this.evaluated) {
                    endSame()
                    parts.push({ index, callStack: before })
                } else {
                    same.push(text)
                }
            })
            endSame()
            this.forms.set(key, { rows, count: rows.length, parts, callStack: reader.callStack ?? 0 })
            return elements.join(',')
        } finally {
            this.evaluated = true
        }
    }
}

const RELEASE_AFTER_MS = 1000
let current: { session: ActiveConversationSession, version: number, history: SharedHistory } | null = null
let release: ReturnType<typeof setTimeout> | undefined

/**
 * The shared history of the messages `session` has now. A refresh displays its rows one after another, so it is kept
 * until a message changes or no row has asked for a second.
 */
export function sharedDisplayHistory(session: ActiveConversationSession): SharedHistory {
    clearTimeout(release)
    release = setTimeout(() => { current = null }, RELEASE_AFTER_MS)
    if (current?.session !== session || current.version !== session.messageVersion) {
        current = { session, version: session.messageVersion, history: new SharedHistory() }
    }
    return current.history
}
