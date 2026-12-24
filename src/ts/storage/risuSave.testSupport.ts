import { encodeRisuSaveBlock, magicRisuSaveHeader, RisuSaveType } from './risuSave'

/**
 * A block save holding these blocks in order, after an empty root unless one is given.
 * A string body is written as it is, anything else as JSON.
 */
export async function blockRisuSave(...blocks: [type: RisuSaveType, name: string, body: unknown][]): Promise<Uint8Array<ArrayBuffer>> {
    if (!blocks.some(([type]) => type === RisuSaveType.ROOT)) blocks.unshift([RisuSaveType.ROOT, 'root', {}])
    const encoded = await Promise.all(blocks.map(([type, name, body]) => encodeRisuSaveBlock({
        compression: false, type, name, data: typeof body === 'string' ? body : JSON.stringify(body),
    })))
    return new Uint8Array(await new Blob([magicRisuSaveHeader, ...encoded] as BlobPart[]).arrayBuffer())
}
