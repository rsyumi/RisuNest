import { HypaProcesser } from "src/ts/process/memory/hypamemory";

/** An embedding index a plugin fills once and searches many times. */
export class EmbeddingIndex {
    #processer: HypaProcesser;
    #checkPermission: () => Promise<boolean>;
    // HypaProcesser.addText pushes cached vectors without checking what it already holds,
    // and can push them before it fails. Texts are deduplicated here, and stay reserved
    // once their vectors are in the index.
    #indexedTexts = new Set<string>();
    __classType = 'REMOTE_REQUIRED' as const;

    constructor(processer: HypaProcesser, checkPermission: () => Promise<boolean>) {
        this.#processer = processer;
        this.#checkPermission = checkPermission;
    }

    public async addText(texts: string[]): Promise<void> {
        if(!await this.#checkPermission()){
            return;
        }
        if(!Array.isArray(texts) || !texts.every((text) => typeof text === 'string')){
            throw new Error("texts must be an array of strings");
        }
        const newTexts = [...new Set(texts)].filter((text) => !this.#indexedTexts.has(text));
        if(newTexts.length === 0){
            return;
        }
        // Reserve before awaiting so concurrent calls with the same text do not both add it.
        for(const text of newTexts){
            this.#indexedTexts.add(text);
        }
        try {
            await this.#processer.addText(newTexts);
        } catch (error) {
            const indexed = new Set(this.#processer.vectors.map((vector) => vector.content));
            for(const text of newTexts){
                if(!indexed.has(text)){
                    this.#indexedTexts.delete(text);
                }
            }
            throw error;
        }
    }

    public async similaritySearchScored(query: string): Promise<[string, number][]> {
        if(!await this.#checkPermission()){
            return [];
        }
        if(typeof query !== 'string'){
            throw new Error("query must be a string");
        }
        return await this.#processer.similaritySearchScored(query);
    }
}

/** A processer that stops embedding when the plugin that uses it unloads. */
export function createPluginEmbeddingProcesser(signal: AbortSignal): HypaProcesser {
    const processer = new HypaProcesser();
    processer.signal = signal;
    return processer;
}
