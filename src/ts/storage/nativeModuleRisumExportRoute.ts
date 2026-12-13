import { save } from './fileSelection'

import { isTauriIOS, isTauriAndroid, isTauriDesktop } from '../platform'
import type { RisuModule } from '../process/modules'
import { getDatabase } from './database.svelte'
import {
    runNativeRisuModuleExport,
    type NativeFileJobOptions,
    type NativeFileJobResult,
    type NativeRisuModuleExportInput,
} from './nativeFileJobs'
import { getPersistentDataRuntime } from './persistentDataRuntime.svelte'
import {
    runNativeContentExport,
    type NativeContentExportPickerDependencies,
} from './nativeContentExportPicker'

interface NativeRisumExportRuntime {
    readonly revision: number
    flushPendingData(reason: string): Promise<void>
}

interface NativeModuleRisumExportRouteDependencies {
    isDesktop(): boolean
    isAndroid(): boolean
    isIOS?(): boolean
    reserveAndroidDestination?: NativeContentExportPickerDependencies['reserveAndroidDestination']
    chooseDestination(suggestedName: string): Promise<string | null>
    runtime(): NativeRisumExportRuntime
    modules(): RisuModule[]
    runExport(
        input: NativeRisuModuleExportInput,
        options?: NativeFileJobOptions,
    ): Promise<NativeFileJobResult>
}

const productionDependencies: NativeModuleRisumExportRouteDependencies = {
    isDesktop: () => isTauriDesktop,
    isAndroid: () => isTauriAndroid,
    isIOS: () => isTauriIOS,
    chooseDestination: (suggestedName) =>
        save({
            defaultPath: suggestedName,
            filters: [{ name: 'Risu module', extensions: ['risum'] }],
        }),
    runtime: getPersistentDataRuntime,
    modules: () => getDatabase().modules,
    runExport: runNativeRisuModuleExport,
}

export async function exportNativeModuleRisumFromPicker(
    module: RisuModule,
    options: NativeFileJobOptions = {},
    dependencies: NativeModuleRisumExportRouteDependencies = productionDependencies,
): Promise<NativeFileJobResult | null | undefined> {
    const suggestedName = `${module.name || 'module'}.risum`
    return runNativeContentExport({
        suggestedName,
        flushReason: 'native-risum-export',
        chooseDestination: name => dependencies.chooseDestination(name),
    }, options, dependencies, 'dialog', async (flow, options) => {
        const moduleIndex = dependencies.modules().findIndex((candidate) => candidate === module)
        if (moduleIndex < 0) throw new Error('Native RISUM export requires the exact root module object')
        const runtime = dependencies.runtime()
        await runtime.flushPendingData('native-risum-export')
        if (options.signal?.aborted) {
            throw new DOMException('Native file job was cancelled', 'AbortError')
        }
        if (dependencies.modules()[moduleIndex] !== module) {
            throw new Error('Native RISUM export module identity changed while pinning its revision')
        }
        return dependencies.runExport({
            moduleIndex,
            expectedRevision: runtime.revision,
            destination: flow.destination,
        }, options)
    })
}
