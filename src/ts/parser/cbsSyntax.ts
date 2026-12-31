// A parser call on text without these openers has no CBS work or substitutions.
export function hasCbsSyntax(text: string): boolean {
    return /\{[{#]|<(?:user|char|bot)>/i.test(text)
}

const MAX_SCRIPT_CBS_PASSES = 5

export async function runScriptCbsPasses(
    value: string,
    parse: (text: string) => string,
    prepare?: (text: string) => Promise<void>,
    firstPrepared = false,
): Promise<string> {
    for (let pass = 0; pass < MAX_SCRIPT_CBS_PASSES; pass++) {
        if (prepare && (!firstPrepared || pass > 0)) await prepare(value)
        const next = parse(value)
        if (next === value || !hasCbsSyntax(next)) return next
        value = next
    }
    return value
}

/** A bias row's text with its escapes resolved, as a request hands it to the parser. */
export function unescapeBiasText(text: string): string {
    return text.replaceAll("\\n", "\n").replaceAll("\\r", "\r").replaceAll("\\\\", "\\")
}
