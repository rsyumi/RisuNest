import crc32 from 'crc/crc32'
import * as fflate from 'fflate'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { encodeInlayImageWithCanvas } from '../inlayImageEncoding'
import { defaultInlayEncodeOptions } from 'src/ts/storage/blobStore'
import {
    extractMetadataFromBytes,
    extractStealthMetadataFromPixels,
    injectMetadataIntoImage,
} from '../inlayMetadata'

vi.mock('src/ts/util', () => ({ asBuffer: (data: Uint8Array) => data }))

const enc = new TextEncoder()
const latin1 = new TextDecoder('latin1')

function makeMinimalPng(chunks: { type: string; data: Uint8Array }[] = []): Uint8Array {
    const encodeChunk = (type: string, data: Uint8Array) => {
        const out = new Uint8Array(12 + data.length)
        const view = new DataView(out.buffer)
        view.setUint32(0, data.length, false)
        for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
        out.set(data, 8)
        view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length) as Buffer) >>> 0, false)
        return out
    }
    const parts = [
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        encodeChunk('IHDR', new Uint8Array([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
        ...chunks.map((c) => encodeChunk(c.type, c.data)),
        encodeChunk('IDAT', fflate.zlibSync(new Uint8Array([0, 0, 0, 0]))),
        encodeChunk('IEND', new Uint8Array(0)),
    ]
    const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0))
    let off = 0
    for (const p of parts) {
        out.set(p, off)
        off += p.length
    }
    return out
}

function makeMinimalWebp(withVp8x: boolean): Uint8Array {
    const body = withVp8x
        ? new Uint8Array([
              ...enc.encode('VP8X'), 10, 0, 0, 0, 0x10, 0, 0, 0, 0, 0, 0, 0, 0, 0,
              ...enc.encode('VP8 '), 6, 0, 0, 0, 0, 0, 0, 0, 0, 0,
          ])
        : new Uint8Array([...enc.encode('VP8 '), 10, 0, 0, 0, ...new Uint8Array(10)])
    const out = new Uint8Array(12 + body.length)
    out.set(enc.encode('RIFF'), 0)
    new DataView(out.buffer).setUint32(4, 4 + body.length, true)
    out.set(enc.encode('WEBP'), 8)
    out.set(body, 12)
    return out
}

function readWebpExif(webp: Uint8Array): Uint8Array | null {
    const view = new DataView(webp.buffer, webp.byteOffset, webp.byteLength)
    let pos = 12
    while (pos + 8 <= webp.length) {
        const type = latin1.decode(webp.subarray(pos, pos + 4))
        const len = view.getUint32(pos + 4, true)
        if (type === 'EXIF') return webp.subarray(pos + 8, pos + 8 + len)
        pos += 8 + len + (len & 1)
    }
    return null
}

function readJpegExif(jpeg: Uint8Array): Uint8Array | null {
    let pos = 2
    while (pos + 4 <= jpeg.length && jpeg[pos] === 0xff) {
        const marker = jpeg[pos + 1]
        if (marker === 0xd9 || marker === 0xda) break
        const segLen = (jpeg[pos + 2] << 8) | jpeg[pos + 3]
        if (marker === 0xe1 && latin1.decode(jpeg.subarray(pos + 4, pos + 10)) === 'Exif\x00\x00') {
            return jpeg.subarray(pos + 10, pos + 2 + segLen)
        }
        pos += 2 + segLen
    }
    return null
}

/** A 64x160 image that hides `json` the way NovelAI does. */
function stealthPixels(json: string): Uint8ClampedArray {
    const width = 64
    const height = 160
    const gz = fflate.gzipSync(enc.encode(json))
    const bitLen = gz.length * 8
    const stream = new Uint8Array([
        ...enc.encode('stealth_pngcomp'),
        (bitLen >>> 24) & 0xff,
        (bitLen >>> 16) & 0xff,
        (bitLen >>> 8) & 0xff,
        bitLen & 0xff,
        ...gz,
    ])
    const rgba = new Uint8ClampedArray(width * height * 4).fill(255)
    let x = 0
    let y = 0
    for (const byte of stream) {
        for (let b = 7; b >= 0; b--) {
            rgba[(y * width + x) * 4 + 3] = ((byte >>> b) & 1) === 1 ? 255 : 254
            if (++y === height) {
                y = 0
                x++
            }
        }
    }
    return rgba
}

function compressedText(key: string, zlib: Uint8Array): { type: string; data: Uint8Array } {
    return { type: 'iTXt', data: new Uint8Array([...enc.encode(key), 0, 1, 0, 0, 0, ...zlib]) }
}

/** Canvases that draw a 64x160 image; scaling it mixes the hidden bits away. Returns the unscaled reads. */
function drawFrom(image: Uint8ClampedArray, fullSizeFails = false): { width: number; height: number }[] {
    const reads: { width: number; height: number }[] = []
    const createElement = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
        const element = createElement(tag)
        if (tag !== 'canvas') return element
        let unscaled = false
        const context = {
            drawImage: (_source: unknown, ...area: number[]) => {
                unscaled = area.length === 8 ? area[2] === area[6] && area[3] === area[7] : area[2] === 64 && area[3] === 160
            },
            getImageData: (_x: number, _y: number, width: number, height: number) => {
                const data = new Uint8ClampedArray(width * height * 4).fill(255)
                if (unscaled) {
                    reads.push({ width, height })
                    if (fullSizeFails && width * height === 64 * 160) throw new RangeError('Out of memory')
                    for (let y = 0; y < height; y++) data.set(image.subarray(y * 256, y * 256 + width * 4), y * width * 4)
                }
                return { data }
            },
            putImageData: () => {},
        }
        return Object.assign(element, {
            getContext: () => context,
            toBlob: (done: BlobCallback, type?: string) => done(new Blob([makeMinimalPng() as Uint8Array<ArrayBuffer>], { type })),
        })
    })
    return reads
}

describe('inlayMetadata', () => {
    afterEach(() => { vi.restoreAllMocks() })

    test('extracts PNG tEXt and UTF-8 iTXt chunks and restores them with valid CRC32', () => {
        const textData = new Uint8Array([...enc.encode('Software'), 0, ...enc.encode('NovelAI')])
        const itxtData = new Uint8Array([...enc.encode('Description'), 0, 0, 0, 0, 0, ...enc.encode('1girl, 한글 프롬프트')])
        const png = makeMinimalPng([
            { type: 'tEXt', data: textData },
            { type: 'iTXt', data: itxtData },
        ])

        const meta = extractMetadataFromBytes(png)
        expect(meta!.textChunks).toEqual({
            Software: 'NovelAI',
            Description: '1girl, 한글 프롬프트',
        })

        const restored = injectMetadataIntoImage(makeMinimalPng(), 'png', meta!, 1, 1)
        expect(extractMetadataFromBytes(restored)!.textChunks).toEqual(meta!.textChunks)

        const view = new DataView(restored.buffer, restored.byteOffset, restored.byteLength)
        let pos = 8
        while (pos + 12 <= restored.length) {
            const len = view.getUint32(pos, false)
            expect(view.getUint32(pos + 8 + len, false)).toBe(
                crc32(restored.subarray(pos + 4, pos + 8 + len) as Buffer) >>> 0,
            )
            pos += 12 + len
        }
    })

    test('extracts NovelAI stealth_pngcomp metadata from column-major alpha LSBs', () => {
        const payload = { Description: '1girl, 한글 태그', Comment: '{"seed":42}' }
        expect(extractStealthMetadataFromPixels(stealthPixels(JSON.stringify(payload)), 64, 160)).toEqual(payload)
    })

    test.each([true, false])('keeps text hidden in an image that is stored smaller (hidden text: %s)', async (hidden) => {
        const payload = { Description: '1girl', Comment: '{"seed":42}' }
        const reads = drawFrom(hidden ? stealthPixels(JSON.stringify(payload)) : new Uint8ClampedArray(64 * 160 * 4).fill(255))

        const stored = await encodeInlayImageWithCanvas({} as CanvasImageSource, 64, 160, {
            ...defaultInlayEncodeOptions, format: 'png', maxDimension: 80, preserveMetadata: true,
        }, makeMinimalPng())

        expect(stored).toMatchObject({ width: 32, height: 80 })
        expect(extractMetadataFromBytes(stored.data)!.textChunks).toEqual(hidden ? payload : {})
        // Only an image that hides text is read at its own size.
        expect(reads.some(({ width, height }) => width * height === 64 * 160)).toBe(hidden)
    })

    test('stores an image that cannot be read at its own size without the hidden text', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        drawFrom(stealthPixels(JSON.stringify({ Description: '1girl' })), true)

        const stored = await encodeInlayImageWithCanvas({} as CanvasImageSource, 64, 160, {
            ...defaultInlayEncodeOptions, format: 'png', maxDimension: 80, preserveMetadata: true,
        }, makeMinimalPng())

        expect(stored).toMatchObject({ width: 32, height: 80 })
        expect(extractMetadataFromBytes(stored.data)!.textChunks).toEqual({})
    })

    test('injects ComfyUI, NAI, and WebUI EXIF into WebP (upgrading VP8 and preserving VP8X flags)', () => {
        const upgraded = injectMetadataIntoImage(
            makeMinimalWebp(false),
            'webp',
            {
                textChunks: {
                    prompt: '{"1":{"class_type":"KSampler"}}',
                    workflow: '{"nodes":[{"id":1}]}',
                    Description: '1girl, 한글',
                    Comment: '{"seed":123}',
                },
                rawPngChunks: [],
            },
            832,
            1216,
        )
        expect(latin1.decode(upgraded.subarray(12, 16))).toBe('VP8X')
        expect(upgraded[20]).toBe(0x08)
        expect((upgraded[24] | (upgraded[25] << 8) | (upgraded[26] << 16)) + 1).toBe(832)
        expect((upgraded[27] | (upgraded[28] << 8) | (upgraded[29] << 16)) + 1).toBe(1216)

        const exifText = latin1.decode(readWebpExif(upgraded)!)
        expect(exifText).toContain('prompt:{"1":{"class_type":"KSampler"}}')
        expect(exifText).toContain('workflow:{"nodes":[{"id":1}]}')
        expect(exifText).toContain('ASCII\x00\x00\x00')
        expect(exifText).toContain('"Comment":"{\\"seed\\":123}"')
        expect(exifText).toContain('\\ud55c\\uae00')

        // Existing VP8X alpha bit stays set, and WebUI parameters stays plain text even with extra Software key
        const webuiOut = injectMetadataIntoImage(
            makeMinimalWebp(true),
            'webp',
            {
                textChunks: {
                    parameters: '1girl, Steps: 20',
                    Software: 'Automatic1111',
                },
                rawPngChunks: [],
            },
            512,
            512,
        )
        expect(webuiOut[20]).toBe(0x18)
        expect(latin1.decode(readWebpExif(webuiOut)!)).toContain('ASCII\x00\x00\x001girl, Steps: 20')
    })

    test('injects EXIF into JPEG after APP0 and drops oversized ComfyUI workflow to fit 64KB limit', () => {
        const jpeg = new Uint8Array([
            0xff, 0xd8,
            0xff, 0xe0, 0x00, 0x07, 0x4a, 0x46, 0x49, 0x46, 0x00,
            0xff, 0xd9,
        ])

        const normal = injectMetadataIntoImage(
            jpeg,
            'jpeg',
            { textChunks: { prompt: '{"1":{}}', workflow: '{"nodes":[]}' }, rawPngChunks: [] },
            768,
            1344,
        )
        expect(normal[2]).toBe(0xff)
        expect(normal[3]).toBe(0xe0)
        const normalExif = latin1.decode(readJpegExif(normal)!)
        expect(normalExif).toContain('prompt:{"1":{}}')
        expect(normalExif).toContain('workflow:{"nodes":[]}')

        const slim = injectMetadataIntoImage(
            jpeg,
            'jpeg',
            {
                textChunks: {
                    prompt: '{"1":{}}',
                    workflow: '{"pad":"' + 'x'.repeat(70000) + '"}',
                },
                rawPngChunks: [],
            },
            768,
            1344,
        )
        const slimExif = latin1.decode(readJpegExif(slim)!)
        expect(slimExif).toContain('prompt:{"1":{}}')
        expect(slimExif).not.toContain('workflow:')
    })

    test.each([
        ['one text', 1, 100_000, 100_000, 103_000],
        ['the sum of texts', 4, 30_000, 100_000, 130_000],
        ['the number of texts', 100, 1, 100_000, 110_000],
    ])('reads no metadata from an image whose %s passes the limit', (_label, count, size, under, over) => {
        const png = makeMinimalPng(Array.from({ length: count }, (_, index) =>
            compressedText(`key${index}`, fflate.zlibSync(new Uint8Array(size).fill(97)))))
        expect(extractMetadataFromBytes(png, under)).toBeNull()
        expect(Object.keys(extractMetadataFromBytes(png, over)!.textChunks)).toHaveLength(count)
    })

    test('stops inflating at the limit', () => {
        // Reading on to the damaged end would skip this text alone and keep the other one.
        const damaged = fflate.zlibSync(new Uint8Array(3_000_000).fill(97)).subarray(0, -100)
        const png = makeMinimalPng([{ type: 'tEXt', data: enc.encode('small\0text') }, compressedText('large', damaged)])
        expect(extractMetadataFromBytes(png, 4_000_000)!.textChunks).toEqual({ small: 'text' })
        expect(extractMetadataFromBytes(png, 100_000)).toBeNull()
    })

    test.each([
        ['text', JSON.stringify({ Comment: 'a'.repeat(100_000) }), 100_000, 103_000],
        ['number of members', JSON.stringify(Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`k${index}`, '']))), 100_000, 110_000],
    ])('reads no hidden metadata whose %s passes the limit', (_label, json, under, over) => {
        const pixels = stealthPixels(json)
        expect(extractStealthMetadataFromPixels(pixels, 64, 160, under)).toBeNull()
        expect(extractStealthMetadataFromPixels(pixels, 64, 160, over)).toEqual(JSON.parse(json))
    })

    test('leaves out metadata that passes the limit when it is written', () => {
        const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9])
        // Escaping takes six bytes for each letter.
        const meta = (length: number) => ({ textChunks: { Comment: '한'.repeat(length) }, rawPngChunks: [] })
        const webp = makeMinimalWebp(false)
        expect(injectMetadataIntoImage(webp, 'webp', meta(1000), 8, 8, 5000)).toEqual(webp)
        expect(readWebpExif(injectMetadataIntoImage(webp, 'webp', meta(1000), 8, 8, 7000))).not.toBeNull()
        expect(injectMetadataIntoImage(jpeg, 'jpeg', meta(11_000), 8, 8)).toEqual(jpeg)
        expect(readJpegExif(injectMetadataIntoImage(jpeg, 'jpeg', meta(10_000), 8, 8))).not.toBeNull()
        const png = makeMinimalPng()
        expect(injectMetadataIntoImage(png, 'png', meta(1000), 8, 8, 2000)).toEqual(png)
        expect(injectMetadataIntoImage(png, 'png', meta(1000), 8, 8, 4000).length).toBeGreaterThan(3000)
    })
})
