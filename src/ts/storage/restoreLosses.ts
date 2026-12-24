import { language } from 'src/lang'

/** What an import leaves out, counted by the kinds the native restore reports. */
export interface RestoreLosses {
    /** Chats without a place and unsupported blocks. */
    data: number
    /** Damaged characters and chats an import was allowed to skip. */
    damaged: number
    /** Data kept outside the save that could not be read. */
    remote: number
    /** Data the save names and does not hold. */
    missing: number
    /** Characters of a kind that is not imported. */
    excludedCharacters: number
}

/** A save holds a block that cannot be read. The message never carries save content. */
export class RisuSaveDamagedError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'RisuSaveDamagedError'
    }
}

const resultCodes = {
    data: 'skipped-backup-data',
    damaged: 'damaged-backup-data',
    remote: 'remote-backup-data',
    missing: 'missing-backup-data',
    excludedCharacters: 'excluded-backup-characters',
} as const satisfies Record<keyof RestoreLosses, string>
const kinds = Object.keys(resultCodes) as (keyof RestoreLosses)[]

export function noRestoreLosses(): RestoreLosses {
    return { data: 0, damaged: 0, remote: 0, missing: 0, excludedCharacters: 0 }
}

/** One sentence per kind, for the confirmation shown before the library is replaced. */
export function restoreLossWarnings(losses: RestoreLosses): string[] {
    return kinds.filter((kind) => losses[kind] > 0)
        .map((kind) => language.portableBackup.omittedRestoreData[kind](losses[kind]))
}

/** The result codes a native restore returns for the same losses. */
export function restoreLossCodes(losses: RestoreLosses): string[] {
    return kinds.filter((kind) => losses[kind] > 0).map((kind) => `${resultCodes[kind]}:${losses[kind]}`)
}

/** The sentence for a result code of `restoreLossCodes`, or null for any other code. */
export function restoreLossText(code: string): string | null {
    const [name, count] = code.split(':')
    const kind = kinds.find((candidate) => resultCodes[candidate] === name)
    return kind && Number(count) > 0 ? language.portableBackup.omittedRestoreData[kind](Number(count)) : null
}
