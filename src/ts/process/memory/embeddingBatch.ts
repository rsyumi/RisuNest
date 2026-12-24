export const MAX_EMBEDDING_TOKENS_PER_REQUEST = 110_000;

/** Bytes bound the tokens of the byte-level tokenizers that embedding servers use. */
export function countUtf8Bytes(text: string): number {
    return new TextEncoder().encode(text).length;
}

export function batchByTokenBudget<T>(
    items: readonly T[],
    tokenCounts: readonly number[],
    maxItems: number,
    maxTokens = MAX_EMBEDDING_TOKENS_PER_REQUEST
): T[][] {
    const batches: T[][] = [];
    let batch: T[] = [];
    let tokens = 0;

    for (let index = 0; index < items.length; index++) {
        if (batch.length > 0 && (batch.length >= maxItems || tokens + tokenCounts[index] > maxTokens)) {
            batches.push(batch);
            batch = [];
            tokens = 0;
        }
        batch.push(items[index]);
        tokens += tokenCounts[index];
    }

    if (batch.length > 0) {
        batches.push(batch);
    }
    return batches;
}
