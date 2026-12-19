import { open as nativeOpen, save as nativeSave, type OpenDialogOptions, type SaveDialogOptions } from '@tauri-apps/plugin-dialog'
import { withLibraryFileSelection } from './libraryFileOperation'
import { isTauriDesktop, isTauriMobile } from '../platform'

export const open = <T extends OpenDialogOptions>(options?: T) =>
    withLibraryFileSelection(() => nativeOpen(options))

export const save = (options?: SaveDialogOptions) =>
    withLibraryFileSelection(() => nativeSave(options))

type FileSelectionOptions = { accept?: string; multiple?: boolean; signal?: AbortSignal; image?: boolean }

/** Extensions for a native dialog filter, or undefined when `accept` lists anything else, such as a MIME type. */
function nativeFilterExtensions(accept = ''): string[] | undefined {
    const types = accept.split(',').map(type => type.trim().toLowerCase()).filter(Boolean)
    if (!types.length || !types.every(type => /^\.[^.*/\\]+$/.test(type))) return undefined
    return types.map(type => type.slice(1))
}

// Desktop selections use the app's own dialog: the WebView's file chooser does not open on some Windows machines.
function selectDesktopFiles(options: FileSelectionOptions): Promise<File[]> {
    return withLibraryFileSelection(async () => {
        if (options.signal?.aborted) return []
        const extensions = nativeFilterExtensions(options.accept)
        const selected = await open({
            multiple: options.multiple ?? false,
            filters: extensions && [{ name: extensions.join(', '), extensions }],
        })
        if (selected === null || options.signal?.aborted) return []
        const [{ readFile }, { inferBlobMime }] = await Promise.all([import('@tauri-apps/plugin-fs'), import('./blobStore')])
        const files: File[] = []
        for (const path of Array.isArray(selected) ? selected : [selected]) {
            const name = path.split(/[\\/]/).at(-1) || path
            const type = inferBlobMime(undefined, name.includes('.') ? name.split('.').at(-1)! : '')
            files.push(new File([await readFile(path)], name, type === 'application/octet-stream' ? {} : { type }))
        }
        return files
    })
}

export function selectDomFiles(options: FileSelectionOptions): Promise<File[]> {
    if (isTauriMobile) return import('./nativeFileSelection').then(({ selectNativeFiles }) => selectNativeFiles(options))
    if (isTauriDesktop) return selectDesktopFiles(options)
    return withLibraryFileSelection(() => new Promise((resolve, reject) => {
        if (options.signal?.aborted) { resolve([]); return }
        // A browser opens no chooser without user activation and then reports neither change nor cancel.
        if (navigator.userActivation?.isActive === false) {
            console.warn('File chooser not opened: the page has no user activation')
            resolve([])
            return
        }
        const input = document.createElement('input')
        input.type = 'file'
        input.accept = options.accept ?? ''
        input.multiple = options.multiple ?? false
        let settled = false
        const cleanup = () => {
            input.removeEventListener('change', change)
            input.removeEventListener('cancel', cancel)
            options.signal?.removeEventListener('abort', cancel)
            input.remove()
        }
        const finish = (files: File[]) => {
            if (settled) return
            settled = true
            cleanup()
            resolve(files)
        }
        const change = () => finish(Array.from(input.files ?? []))
        const cancel = () => finish([])
        input.addEventListener('change', change)
        input.addEventListener('cancel', cancel)
        options.signal?.addEventListener('abort', cancel, { once: true })
        document.body.appendChild(input)
        try { input.click(); input.style.display = 'none' }
        catch (error) { settled = true; cleanup(); reject(error) }
    }))
}
