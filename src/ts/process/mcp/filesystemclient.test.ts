import { expect, it, onTestFinished, vi } from 'vitest'
import { FileSystemClient } from './filesystemclient'

vi.mock('../../storage/libraryFileOperation', () => ({ withLibraryFileSelection: (select: () => unknown) => select() }))

/** A folder that ignores letter case as Windows and macOS do, holding one level of files. */
async function openFolder(files: Map<string, string>) {
    const stored = (name: string) => [...files.keys()].find(key => key.toLowerCase() === name.toLowerCase())
    const folder = {
        async getDirectoryHandle() { throw new DOMException('Missing', 'NotFoundError') },
        async getFileHandle(name: string, { create = false } = {}) {
            if (!stored(name)) {
                if (!create) throw new DOMException('Missing', 'NotFoundError')
                files.set(name, '')
            }
            return {
                getFile: async () => new Blob([files.get(stored(name)!)!]),
                createWritable: async () => ({
                    write: async (content: ArrayBuffer) => { files.set(stored(name)!, new TextDecoder().decode(content)) },
                    close: async () => {},
                }),
            }
        },
        async removeEntry(name: string) { files.delete(stored(name)!) },
    }
    const target = window as unknown as Record<string, unknown>
    target.showDirectoryPicker = async () => folder
    onTestFinished(() => { delete target.showDirectoryPicker })
    const client = new FileSystemClient()
    await client.checkHandshake()
    return client
}

it.each(['notes.txt', '/notes.txt', 'Notes.TXT'])('keeps a file that is moved to itself as %s', async (destination) => {
    const files = new Map([['notes.txt', 'synthetic']])
    const client = await openFolder(files)

    await client.callTool('fs_move_file', { source: 'notes.txt', destination })

    expect(files).toEqual(new Map([['notes.txt', 'synthetic']]))
})

it('moves a file to a new name', async () => {
    const files = new Map([['notes.txt', 'synthetic']])
    const client = await openFolder(files)

    await client.callTool('fs_move_file', { source: 'notes.txt', destination: 'moved.txt' })

    expect(files).toEqual(new Map([['moved.txt', 'synthetic']]))
})
