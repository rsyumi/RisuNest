import type { ConsoleLogEntry } from '../consoleLog'
import type { NativeLogEntry } from '../nativeLog'
import type { RisunestScreenContext } from './risunestScreenContext'

// risunestReadAppLog: the error log and the console log of Settings, merged in time order.

export function createRisunestAppLogReader(context: RisunestScreenContext & {
    readNativeLog?: () => Promise<NativeLogEntry[]>
    consoleEntries?: () => ConsoleLogEntry[]
}) {
    return {
        async readAppLog(options?: unknown): Promise<unknown> {
            void context
            void options
            throw new Error('risunestReadAppLog is not implemented yet')
        },
    }
}
