import { LatencyOptimisedTranslator, TranslatorBacking } from "@browsermt/bergamot-translator";
import { gunzipSync } from 'fflate';
import { asBuffer } from "../util";

// Cache Translations Models
class CacheDB {
    private readonly dbName: string;
    private readonly storeName: string = "cache";

    constructor(dbName: string = "cache") {
        this.dbName = dbName;
    }

    private async getDB(): Promise<IDBDatabase> {
        return new Promise((resolve, reject) => {
            const request = indexedDB.open(this.dbName, 1);

            request.onupgradeneeded = (event: IDBVersionChangeEvent) => {
                const db = (event.target as IDBOpenDBRequest).result;
                if (!db.objectStoreNames.contains(this.storeName)) {
                    db.createObjectStore(this.storeName, { keyPath: "url" });
                }
            };

            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
    }

    private transaction(db: IDBDatabase, mode: IDBTransactionMode): IDBTransaction {
        try {
            return db.transaction(this.storeName, mode);
        } finally {
            // Closing waits for the transaction, including an aborted one.
            db.close();
        }
    }

    async load(url: string, checksum: string): Promise<ArrayBuffer | null> {
        const transaction = this.transaction(await this.getDB(), "readonly");
        return new Promise((resolve, reject) => {
            const store = transaction.objectStore(this.storeName);
            const request = store.get(url);

            request.onsuccess = () => {
                const result = request.result;
                if (result && result.checksum === checksum) {
                    resolve(result.buffer);
                } else {
                    resolve(null);
                }
            };

            request.onerror = () => reject(request.error);
        });
    }

    async save(url: string, checksum: string, buffer: ArrayBuffer): Promise<void> {
        const transaction = this.transaction(await this.getDB(), "readwrite");
        return new Promise((resolve, reject) => {
            const store = transaction.objectStore(this.storeName);
            const request = store.put({ url, checksum, buffer });

            request.onsuccess = () => resolve();
            request.onerror = () => reject(request.error);
        });
    }

    async clear(): Promise<void> {
        const transaction = this.transaction(await this.getDB(), "readwrite");
        return new Promise((resolve, reject) => {
            const store = transaction.objectStore(this.storeName);
            const request = store.clear();

            request.onsuccess = () => resolve();
            request.onerror = () => reject(request.error);
        });
    }

    async size(): Promise<number> {
        const transaction = this.transaction(await this.getDB(), "readonly");
        return new Promise((resolve, reject) => {
            const request = transaction.objectStore(this.storeName).openCursor();
            let bytes = 0;
            transaction.onabort = () => reject(transaction.error);
            transaction.oncomplete = () => resolve(bytes);
            request.onsuccess = () => {
                const cursor = request.result;
                if (!cursor) return;
                bytes += cursor.value.buffer?.byteLength ?? 0;
                cursor.continue();
            };
            request.onerror = () => reject(request.error);
        });
    }
}

// Mozilla Firefox Translations Models
class FirefoxBacking extends TranslatorBacking {
    private cache: CacheDB;
    downloadTimeout: number;

    constructor(options?) {
        const registryUrl = 'https://raw.githubusercontent.com/mozilla/firefox-translations-models/refs/heads/main/registry.json';
        options = options || {};
        options.registryUrl = options.registryUrl || registryUrl;
        super(options);
        this.cache = new CacheDB("firefox-translations-models");
    }

    async loadModelRegistery() {
        const modelUrl = 'https://media.githubusercontent.com/media/mozilla/firefox-translations-models/refs/heads/main/models';
        const registry = await super.loadModelRegistery();
        for (const entry of registry) {
            for(const name in entry.files) {
                const file = entry.files[name];
                file.name = `${modelUrl}/${file.modelType}/${entry.from}${entry.to}/${file.name}.gz`;
            }
        }
        return registry;
    }

    async fetch(url, checksum, extra) {
        const cacheBuffer = await this.cache.load(url, checksum);
        if (cacheBuffer) { return cacheBuffer; }
        const res = await fetch(url, {
            credentials: 'omit',
        });
        // Decompress GZip
        const buffer = await res.arrayBuffer();
        const decomp = await decompressGZip(buffer);
        await this.cache.save(url, checksum, asBuffer(decomp));
        return decomp;
    }
}

async function decompressGZip(buffer:ArrayBuffer) {
    if (typeof DecompressionStream !== "undefined") {
        const decompressor = new DecompressionStream('gzip');
        const stream = new Response(buffer).body.pipeThrough(decompressor);
        return await new Response(stream).arrayBuffer();
    } else {    // GZip decompression fallback
        return gunzipSync(new Uint8Array(buffer)).buffer;
    }
}

let translator = null;
let translateTask = null;

// Translate
export async function bergamotTranslate(text:string, from:string, to:string, html:boolean|null) {
    translator ??= new LatencyOptimisedTranslator({}, new FirefoxBacking())
    const result = await (translateTask = translate());
    return result.target.text;

    // Wait for previous tasks...
    async function translate() {
        // A failed translation belongs to its own caller, not to the ones queued after it.
        await translateTask?.catch(() => {});
        return translator.translate({
            from: from, to: to,
            text: text, html: html,
        });
    }
}

// Cache Size, without creating the database before a model was downloaded
export async function cacheSize(): Promise<number> {
    const databases = await indexedDB.databases?.();
    if (databases && !databases.some((database) => database.name === "firefox-translations-models")) return 0;
    return new CacheDB("firefox-translations-models").size();
}

// Clear Cache
export async function clearCache() {
    await new CacheDB("firefox-translations-models").clear();
}
