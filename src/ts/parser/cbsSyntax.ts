// A parser call on text without these openers has no CBS work or substitutions.
export function hasCbsSyntax(text: string): boolean {
    return /\{[{#]|<(?:user|char|bot)>/i.test(text)
}

/** A bias row's text with its escapes resolved, as a request hands it to the parser. */
export function unescapeBiasText(text: string): string {
    return text.replaceAll("\\n", "\n").replaceAll("\\r", "\r").replaceAll("\\\\", "\\")
}
