import { isTauri } from '../platform'

export interface ChatScreenOwner {
    characterId: string
    conversationId: string
}

export interface ChatScreenAnchor {
    index: number
    messageId?: string
    relativeOffset: number
    latest: boolean
}

export class ChatComposerState {
    text = $state('')
    translation = $state('')
    readonly attachments = $state<string[]>([])
}

interface ChatScreenEntry {
    owner: ChatScreenOwner
    composer: ChatComposerState
    anchor?: ChatScreenAnchor
}

export interface SubmittedChatComposer {
    owner: ChatScreenOwner | null
    composer: ChatComposerState
    text: string
    translation: string
}

function ownerKey(owner: ChatScreenOwner): string {
    return JSON.stringify([owner.characterId, owner.conversationId])
}

export class ChatScreenStateStore {
    private entries = new Map<string, ChatScreenEntry>()
    private sendingFiles = new Map<string, number>()
    private removedWhileSending = new Set<string>()

    constructor(private readonly capacity = 32, private readonly discardFiles: (files: string[]) => void = () => {}) {}

    private entry(owner: ChatScreenOwner): ChatScreenEntry {
        const key = ownerKey(owner)
        const entry = this.entries.get(key) ?? {
            owner: { ...owner },
            composer: new ChatComposerState(),
        }
        this.entries.delete(key)
        this.entries.set(key, entry)
        while (this.entries.size > Math.max(1, this.capacity)) {
            this.drop(this.entries.keys().next().value!)
        }
        return entry
    }

    private drop(key: string): void {
        const entry = this.entries.get(key)
        this.entries.delete(key)
        if (entry) this.discard(entry.composer.attachments)
    }

    // A file a send is still using waits for that send to finish.
    private discard(files: readonly string[]): void {
        const discarded: string[] = []
        for (const file of files) {
            if (this.sendingFiles.has(file)) this.removedWhileSending.add(file)
            else discarded.push(file)
        }
        if (discarded.length) this.discardFiles(discarded)
    }

    /** Takes an attachment out of its draft and deletes its file when nothing else uses it. */
    removeAttachment(composer: ChatComposerState, index: number): void {
        this.discard(composer.attachments.splice(index, 1))
    }

    /**
     * Adds an uploaded file to its draft, or deletes the file when the draft was dropped during the upload.
     * `shownWithoutOwner` keeps a draft that is on screen without a conversation, which this store does not hold.
     */
    attachUploaded(composer: ChatComposerState, file: string, shownWithoutOwner = false): void {
        if (shownWithoutOwner || [...this.entries.values()].some((entry) => entry.composer === composer)) {
            composer.attachments.push(file)
        } else {
            this.discard([file])
        }
    }

    /** Keeps the files of a send from deletion until the returned release runs. */
    holdSending(files: readonly string[]): () => void {
        for (const file of files) this.sendingFiles.set(file, (this.sendingFiles.get(file) ?? 0) + 1)
        let released = false
        return () => {
            if (released) return
            released = true
            const discarded: string[] = []
            for (const file of files) {
                const count = (this.sendingFiles.get(file) ?? 1) - 1
                if (count > 0) {
                    this.sendingFiles.set(file, count)
                    continue
                }
                this.sendingFiles.delete(file)
                if (this.removedWhileSending.delete(file)) discarded.push(file)
            }
            if (discarded.length) this.discardFiles(discarded)
        }
    }

    getComposer(owner: ChatScreenOwner): ChatComposerState {
        return this.entry(owner).composer
    }

    captureComposer(owner: ChatScreenOwner): SubmittedChatComposer {
        const composer = this.getComposer(owner)
        return { owner: { ...owner }, composer, text: composer.text, translation: composer.translation }
    }

    matchesComposer(snapshot: SubmittedChatComposer): boolean {
        return (snapshot.owner === null || this.entries.get(ownerKey(snapshot.owner))?.composer === snapshot.composer) &&
            snapshot.composer.text === snapshot.text &&
            snapshot.composer.translation === snapshot.translation
    }

    clearSubmittedComposer(snapshot: SubmittedChatComposer, submittedFiles: readonly string[] = []): boolean {
        // A new draft may already be typed while the previous files finish sending.
        const { attachments } = snapshot.composer
        for (const file of submittedFiles) {
            const index = attachments.indexOf(file)
            if (index >= 0) attachments.splice(index, 1)
        }
        if (!this.matchesComposer(snapshot)) return false
        snapshot.composer.text = ''
        snapshot.composer.translation = ''
        return true
    }

    readAnchor(owner: ChatScreenOwner): ChatScreenAnchor | undefined {
        const anchor = this.entries.get(ownerKey(owner))?.anchor
        return anchor ? { ...anchor } : undefined
    }

    writeAnchor(owner: ChatScreenOwner, anchor: ChatScreenAnchor): void {
        this.entry(owner).anchor = { ...anchor }
    }

    remove(owner: ChatScreenOwner): void {
        this.drop(ownerKey(owner))
    }

    pruneCharacters(ids: ReadonlySet<string>): void {
        for (const [key, entry] of this.entries) {
            if (!ids.has(entry.owner.characterId)) this.drop(key)
        }
    }

    pruneConversations(characterId: string, ids: ReadonlySet<string>): void {
        for (const [key, entry] of this.entries) {
            if (entry.owner.characterId === characterId && !ids.has(entry.owner.conversationId)) {
                this.drop(key)
            }
        }
    }

    removeCharacter(characterId: string): void {
        this.pruneConversations(characterId, new Set())
    }

    clear(): void {
        for (const key of [...this.entries.keys()]) this.drop(key)
    }
}

export const chatScreenState = new ChatScreenStateStore(32, (files) => {
    if (!isTauri) return
    import('../gallery/inlayGallery').then((gallery) => gallery.deleteRemovedAttachments(files))
        .catch((error) => console.error('Failed to delete removed attachments:', error))
})
