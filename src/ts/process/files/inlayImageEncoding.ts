import { asBuffer } from "../../util";
import type { InlayEncodeOptions } from "../../storage/blobStore";

import { hasAvifBrand, imageFormatFromBytes } from '../../media/imageFormats';
import { isAnimatedInlayImage } from '../../media/animatedImages';
import {
    extractMetadataFromBytes,
    extractStealthMetadataFromPixels,
    hasMetadata,
    injectMetadataIntoImage,
} from './inlayMetadata';
export { hasAvifBrand, isGifImage } from '../../media/imageFormats';
export { isAnimatedInlayImage, isAnimatedPng, isAnimatedWebP } from '../../media/animatedImages';

/** NovelAI hides text in the lowest alpha bit, which leaves an opaque image at 254 or 255. */
const opaqueAlphaMin = 254

/**
 * Images the browser stores exactly as they arrived. Animations would lose every
 * frame but one, and AVIF is left to the decoder that can already display it.
 */
export function keepsBrowserOriginal(data: Uint8Array): boolean {
    return isAnimatedInlayImage(data) || hasAvifBrand(data)
}

export function inlayImageSignature(data: Uint8Array): { mime: string, ext: string } | null {
    const format = imageFormatFromBytes(data)
    return format ? { mime: format.mime, ext: format.ext } : null
}

export interface CanvasEncodedInlayImage {
    data: Uint8Array
    mime: string
    ext: string
    width: number
    height: number
}

function encoderOutput(mime: string): { mime: string, ext: 'webp' | 'png' | 'jpg' } | null {
    switch (mime.toLowerCase()) {
        case 'image/webp': return { mime: 'image/webp', ext: 'webp' }
        case 'image/png': return { mime: 'image/png', ext: 'png' }
        case 'image/jpeg': return { mime: 'image/jpeg', ext: 'jpg' }
        default: return null
    }
}

function lowestAlpha(pixels: Uint8ClampedArray): number {
    let lowest = 255
    for (let index = 3; index < pixels.length && lowest >= opaqueAlphaMin; index += 4) {
        lowest = Math.min(lowest, pixels[index])
    }
    return lowest
}

/**
 * Scales to `maxDimension` and re-encodes with the browser canvas encoder. JPEG has no
 * transparency, so a transparent image becomes PNG. `original` holds the bytes the
 * generation metadata is copied from.
 */
export async function encodeInlayImageWithCanvas(
    source: CanvasImageSource,
    sourceWidth: number,
    sourceHeight: number,
    options: InlayEncodeOptions,
    original?: Uint8Array,
): Promise<CanvasEncodedInlayImage> {
    let drawWidth = sourceWidth
    let drawHeight = sourceHeight
    if (options.maxDimension > 0 && Math.max(drawWidth, drawHeight) > options.maxDimension) {
        const ratio = options.maxDimension / Math.max(drawWidth, drawHeight)
        drawWidth = Math.max(1, Math.round(drawWidth * ratio))
        drawHeight = Math.max(1, Math.round(drawHeight * ratio))
    }
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d')
    canvas.width = drawWidth
    canvas.height = drawHeight
    if (!ctx) throw new Error('Image canvas is unavailable')
    ctx.drawImage(source, 0, 0, drawWidth, drawHeight)
    let format = options.format
    let metadata = options.preserveMetadata && original ? extractMetadataFromBytes(original) : null
    if (format === 'jpeg' || metadata) {
        const image = ctx.getImageData(0, 0, drawWidth, drawHeight)
        const alpha = lowestAlpha(image.data)
        if (metadata && !hasMetadata(metadata) && alpha === opaqueAlphaMin
            && drawWidth === sourceWidth && drawHeight === sourceHeight) {
            const textChunks = extractStealthMetadataFromPixels(image.data, drawWidth, drawHeight)
            if (textChunks) metadata = { textChunks, rawPngChunks: [] }
        }
        if (format === 'jpeg' && alpha < opaqueAlphaMin) format = 'png'
        if (format === 'webp' && alpha === opaqueAlphaMin && hasMetadata(metadata)) {
            // An alpha channel that only hid the text is not needed beside the copied text.
            for (let index = 3; index < image.data.length; index += 4) image.data[index] = 255
            ctx.putImageData(image, 0, 0)
        }
    }
    const imageBlob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
            (blob) => blob ? resolve(blob) : reject(new Error('Failed to encode Inlay image')),
            `image/${format}`,
            options.quality / 100,
        )
    })
    const output = encoderOutput(imageBlob.type)
    if (!output) throw new Error(`Unsupported browser Inlay encoder MIME: ${imageBlob.type || '(empty)'}`)
    const encoded = new Uint8Array(await imageBlob.arrayBuffer())
    return {
        data: hasMetadata(metadata)
            ? injectMetadataIntoImage(encoded, output.ext === 'jpg' ? 'jpeg' : output.ext, metadata, drawWidth, drawHeight)
            : encoded,
        mime: output.mime,
        ext: output.ext,
        width: drawWidth,
        height: drawHeight,
    }
}

/** Decodes stored bytes with the WebView decoder, which covers every format it can display. */
export async function decodeInlayImageBitmap(data: Uint8Array, mime?: string): Promise<ImageBitmap> {
    if (typeof createImageBitmap !== 'function') throw new Error('Image decoding is unavailable on this device')
    const type = mime || inlayImageSignature(data)?.mime || 'application/octet-stream'
    return createImageBitmap(new Blob([asBuffer(data)], { type }))
}

/**
 * Re-encodes stored inlay bytes without writing them. Animations and AVIF keep
 * their original bytes: the canvas encoder would drop every frame but the first.
 */
export async function encodeInlayImageBytes(
    data: Uint8Array,
    options: InlayEncodeOptions,
    mime?: string,
): Promise<CanvasEncodedInlayImage> {
    if (keepsBrowserOriginal(data)) throw new Error('This device cannot re-encode this Inlay image')
    const bitmap = await decodeInlayImageBitmap(data, mime)
    try {
        if (options.format === 'original') {
            const signature = inlayImageSignature(data)
            if (!signature) throw new Error('Original Inlay image format is unrecognized')
            return { data, mime: signature.mime, ext: signature.ext, width: bitmap.width, height: bitmap.height }
        }
        return await encodeInlayImageWithCanvas(bitmap, bitmap.width, bitmap.height, options, data)
    } finally {
        bitmap.close?.()
    }
}

/**
 * The type stored bytes keep when they are saved untouched. The signature decides,
 * and a file name extension fills in for bytes nothing recognizes.
 */
export function preservedInlayOutput(data: Uint8Array, nameOrExt: string): { mime: string, ext: string } {
    const signature = inlayImageSignature(data)
    if (signature) return signature
    const ext = (nameOrExt.includes('.') ? nameOrExt.split('.').at(-1)! : nameOrExt)
        .replace(/^\.+/, '')
        .toLowerCase()
    const mime = ext === 'png' ? 'image/png'
        : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg'
            : ext === 'webp' ? 'image/webp'
                : ext === 'gif' ? 'image/gif'
                    : ext === 'avif' ? 'image/avif'
                        : ext === 'bmp' ? 'image/bmp'
                            : 'application/octet-stream'
    return { mime, ext }
}
