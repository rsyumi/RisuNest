import { writeFile } from '@tauri-apps/plugin-fs'
import { downloadFile } from 'src/ts/globalApi.svelte'
import { isTauri, isTauriIOS } from 'src/ts/platform'
import { save } from 'src/ts/storage/fileSelection'
import { pickRewritableIOSFile, rewriteIOSFile } from 'src/ts/storage/iosFiles'

export interface PoSaveTarget {
    /** Keeps the result so far. The apps write it to the chosen file. */
    checkpoint(result: string): Promise<void>
    finish(result: string): Promise<void>
    /** Ends a run. One that did not finish leaves its last checkpoint. */
    close(): Promise<void>
}

/**
 * Asks for the destination once. The apps rewrite the chosen file after every
 * message; the web saves one file through the usual download when the run ends.
 * Either way a run that stops early keeps what it finished. Resolves null when
 * the picker is cancelled.
 */
export async function openPoSaveTarget(name: string): Promise<PoSaveTarget | null> {
    if (isTauriIOS) {
        if (!await pickRewritableIOSFile(name)) return null
        return { checkpoint: rewriteIOSFile, finish: rewriteIOSFile, close: async () => {} }
    }
    if (isTauri) {
        // On Android the picker returns a document URI, which the file plugin rewrites like a desktop path.
        const path = await save({ defaultPath: name })
        if (!path) return null
        const write = (result: string) => writeFile(path, new TextEncoder().encode(result))
        return { checkpoint: write, finish: write, close: async () => {} }
    }
    let unsaved = ''
    const finish = async (result: string) => {
        unsaved = ''
        await downloadFile(name, result)
    }
    return {
        checkpoint: async (result) => { unsaved = result },
        finish,
        close: async () => { if (unsaved) await finish(unsaved) },
    }
}
