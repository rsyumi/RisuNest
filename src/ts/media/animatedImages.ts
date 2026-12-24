import { isGifImage } from './imageFormats'

export function isAnimatedWebP(data: Uint8Array): boolean {
    if (data.byteLength < 12
        || new TextDecoder().decode(data.subarray(0, 4)) !== 'RIFF'
        || new TextDecoder().decode(data.subarray(8, 12)) !== 'WEBP') return false
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
    for (let offset = 12; offset + 8 <= data.byteLength;) {
        const type = new TextDecoder().decode(data.subarray(offset, offset + 4))
        if (type === 'ANIM' || type === 'ANMF') return true
        const length = view.getUint32(offset + 4, true)
        offset += 8 + length + (length % 2)
    }
    return false
}

export function isAnimatedPng(data: Uint8Array): boolean {
    const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
    if (data.byteLength < pngSignature.length
        || !pngSignature.every((value, index) => data[index] === value)) return false
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
    for (let offset = 8; offset + 12 <= data.byteLength;) {
        const length = view.getUint32(offset)
        const chunkEnd = offset + 12 + length
        if (chunkEnd > data.byteLength) return false
        const type = new TextDecoder().decode(data.subarray(offset + 4, offset + 8))
        if (type === 'acTL') return true
        offset = chunkEnd
    }
    return false
}

/**
 * A GIF counts as animated without scanning its frames. Drawing one on a canvas
 * keeps the first frame only, so the browser encoder must never touch it.
 */
export function isAnimatedInlayImage(data: Uint8Array): boolean {
    return isGifImage(data) || isAnimatedWebP(data) || isAnimatedPng(data)
}
