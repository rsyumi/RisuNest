import type { PromptItemPlain } from "./prompt";

/**
 * The reasoning prefill a text block sends with its message, after macro parsing.
 * Only a character (assistant) block carries one, and a blank prefill is none.
 */
export function promptReasoningPrefill(card: PromptItemPlain, parse: (text: string) => string): string | undefined {
    if(card.role !== 'bot' || typeof card.reasoningPrefill !== 'string' || !card.reasoningPrefill.trim()){
        return undefined
    }
    const parsed = parse(card.reasoningPrefill)
    return parsed.trim() ? parsed : undefined
}

/** Joins the reasoning prefills of two messages that are merged into one. */
export function mergeReasoningPrefill(first: string | undefined, second: string | undefined): string | undefined {
    if(first && second){
        return first + '\n' + second
    }
    return first || second
}
