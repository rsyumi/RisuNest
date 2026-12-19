import { alertError } from "src/ts/alert"
import { importPlugin } from "../plugins.svelte"
import { sleep } from "src/ts/util"
import { withLibraryFileSelection } from 'src/ts/storage/libraryFileOperation'
import { open } from 'src/ts/storage/fileSelection'
import { readFile, stat } from '@tauri-apps/plugin-fs'
import { isTauriDesktop } from 'src/ts/platform'

// The WebView's file chooser does not open on some Windows machines, so desktop watches a path from the app's dialog.
async function hotReloadDesktopPluginFile(){
    const path = await open({ filters: [{ name: 'JavaScript or TypeScript Plugin File', extensions: ['ts', 'js'] }] })
    if(typeof path !== 'string'){
        return
    }
    let lastModified: number | null = null
    while(true){
        try {
            const modified = (await stat(path)).mtime?.getTime() ?? 0
            const content = modified === lastModified ? '' : new TextDecoder().decode(await readFile(path))
            // An editor can leave the file empty mid-save, and importPlugin('') opens a file picker.
            if(content){
                console.log("Detected change in plugin file, reloading...")
                lastModified = modified
                await importPlugin(content, {
                    isHotReload: true,
                    isUpdate: true,
                    isTypescript: path.endsWith(".ts")
                })
            }
        }
        catch (e){
            console.error("Error reading file:", e)
        }
        await sleep(500)
    }
}

export async function hotReloadPluginFiles(){
    if(isTauriDesktop){
        return hotReloadDesktopPluginFile()
    }

    const observerSupported = !("FileSystemObserver" in window)


    if(!('showOpenFilePicker' in window)){
        alertError("Your browser does not support the File System Access API, which is required for hot-reloading plugin files.")
        return
    }

    let fileHandle: FileSystemFileHandle
    try {
        [fileHandle] = await withLibraryFileSelection(() => window.showOpenFilePicker({
            types: [
                {
                    description: "JavaScript or TypeScript Plugin File",
                    accept: {
                        "text/typescript": [".ts"],
                        "application/javascript": [".js"]
                    }
                }
            ]
        }))
    } catch (error) {
        return
    }

    let lastModified = 0
    const callback = async () => {
        try {
            const file = await fileHandle.getFile()
            if(file.lastModified === lastModified){
                return
            }
            const content = await file.text()
            if(!content){
                return
            }
            console.log("Detected change in plugin file, reloading...")
            lastModified = file.lastModified
            await importPlugin(content, {
                isHotReload: true,
                isUpdate: true,
                isTypescript: file.name.endsWith(".ts")
            })
        }
        catch (e){
            console.error("Error reading file:", e)
        }
    }

    while(true){
        await callback()
        await sleep(500)
    }
}
