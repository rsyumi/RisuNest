import { imageAliases, imageFormats } from '../../media/imageFormats'

/** Lowercased extensions of the media files a chat message takes as attachments. */
export const attachableMediaExtensions: readonly string[] = [
    ...imageAliases,
    'wav', 'mp3', 'ogg', 'flac',
    'mp4', 'webm',
]

/** What a WebView calls those files while they are dragged, when only their types can be read. */
const attachableMediaTypes = new Set([
    ...imageFormats.map(format => format.mime), 'image/apng',
    'audio/wav', 'audio/wave', 'audio/x-wav', 'audio/vnd.wave', 'audio/mpeg', 'audio/mp3',
    'audio/ogg', 'application/ogg', 'audio/flac', 'audio/x-flac',
    'video/mp4', 'video/webm', 'audio/webm',
])

export function isAttachableMediaFile({ name }: { name: string }): boolean {
    return name.includes('.') && attachableMediaExtensions.includes(name.split('.').at(-1).toLowerCase())
}

export function isAttachableMediaType(type: string): boolean {
    return attachableMediaTypes.has(type.toLowerCase())
}
