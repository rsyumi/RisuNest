import { encodeRisuSaveBlock, magicRisuSaveHeader, type RisuSaveType } from './risuSave'

/** A block save holding these blocks in order. A string body is written as it is, anything else as JSON. */
export async function blockRisuSave(...blocks: [type: RisuSaveType, name: string, body: unknown][]): Promise<Uint8Array<ArrayBuffer>> {
    const encoded = await Promise.all(blocks.map(([type, name, body]) => encodeRisuSaveBlock({
        compression: false, type, name, data: typeof body === 'string' ? body : JSON.stringify(body),
    })))
    return new Uint8Array(await new Blob([magicRisuSaveHeader, ...encoded] as BlobPart[]).arrayBuffer())
}
