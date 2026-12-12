/** A download name is a basename on every supported platform. */
export function normalizeDownloadFileName(name: string, forIOS = false): string {
    const cleaned = name.replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_').replace(/[. ]+$/g, '')
    if (!cleaned || /^\.+$/.test(cleaned)) return 'export'
    const basename = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(cleaned) ? `_${cleaned}` : cleaned
    if (!forIOS) return basename

    // The iOS file bridge rejects suggestions over 240 UTF-8 bytes before showing the picker.
    const bytes = new Uint8Array(240)
    const encoder = new TextEncoder()
    const { read } = encoder.encodeInto(basename, bytes)
    if (read === basename.length) return basename
    const suffix = basename.match(/\.module\.charx$|\.[^.]+$/i)?.[0] ?? ''
    const room = bytes.length - encoder.encode(suffix).length
    if (suffix && room > 0) {
        const stem = encoder.encodeInto(basename, bytes.subarray(0, room)).read
        if (stem) return basename.slice(0, stem) + suffix
    }
    return basename.slice(0, read).replace(/[. ]+$/, '') || 'export'
}
