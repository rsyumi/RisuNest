// Reads the stored root in a WebView page through the native paged root command, for harness
// scripts that evaluate source there. It refers to nothing outside itself, so a script can splice
// it in as `(${readNativeRoot})(invoke)`, with `invoke` calling the page's Tauri invoke.
export async function readNativeRoot(invoke) {
    const revision = await invoke('pds_read_revision')
    const { lease } = await invoke('pds_acquire_revision', { revision })
    try {
        const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
        const root = {}
        let result = root
        const put = (target, name, value) => Object.defineProperty(target, name, { configurable: true, enumerable: true, writable: true, value })
        let container = null
        let fragments = []
        let cursor = null
        do {
            const response = await invoke('pds_read_root_page', cursor === null ? { lease } : { lease, cursor })
            const bytes = response instanceof ArrayBuffer ? new Uint8Array(response)
                : response instanceof Uint8Array ? response : Uint8Array.from(response)
            const headerEnd = 4 + new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true)
            const header = JSON.parse(decoder.decode(bytes.subarray(4, headerEnd)))
            if (header.revision !== revision) throw new Error('The root page revision differs from its lease')
            let offset = headerEnd
            for (const [kind, name, length, done] of header.parts) {
                const text = decoder.decode(bytes.subarray(offset, offset + length))
                offset += length
                if (kind === 1 || kind === 2) {
                    container = kind === 1 ? {} : []
                    put(root, name, container)
                    continue
                }
                fragments.push(text)
                if (!done) continue
                const value = JSON.parse(fragments.join(''))
                fragments = []
                if (kind === 4) result = value
                else if (kind === 0) {
                    container = null
                    put(root, name, value)
                } else if (Array.isArray(container)) container.push(value)
                else put(container, name, value)
            }
            cursor = header.next
        } while (cursor !== null)
        return { revision, value: result }
    } finally {
        await invoke('pds_release_revision', { lease })
    }
}
