import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('./storage/database.svelte', () => ({ getDatabase: vi.fn() }) satisfies Partial<typeof import('./storage/database.svelte')>)
vi.mock('./stores.svelte', () => ({ DBState: { db: undefined }, selectedCharID: { subscribe: vi.fn() } }))
vi.mock('./characters', () => ({ createBlankChar: vi.fn(), getCharImage: vi.fn() }) satisfies Partial<typeof import('./characters')>)
vi.mock('./platform', async () => (await import('./platform.testSupport')).platformModule({ runtime: 'web', os: 'windows' }))
vi.mock('src/lib/UI/PopupList.svelte', () => ({ default: {} }))

import { deleteKeypairStore, getKeypairStore, saveKeypairStore } from './util'

const algorithm = { name: 'ECDSA', hash: 'SHA-256' }
const makeKeys = async () => await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']) as CryptoKeyPair

/** Whether the stored private key signs for the original public key. */
async function isSameKey(stored: CryptoKeyPair | null, original: CryptoKeyPair) {
    if (!stored) return false
    const data = new TextEncoder().encode('synthetic')
    return await crypto.subtle.verify(algorithm, original.publicKey, await crypto.subtle.sign(algorithm, stored.privateKey, data), data)
}

function openRaw(version: number, upgrade?: (db: IDBDatabase) => void, blocked?: () => void): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open('DPoPDB', version)
        request.onupgradeneeded = () => upgrade?.(request.result)
        request.onblocked = () => blocked?.()
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
    })
}

/** The layout of released versions: only the store of whoever opened the database first. */
async function createVersion1(store: string, keys: CryptoKeyPair) {
    const db = await openRaw(1, (created) => created.createObjectStore(store))
    await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(store, 'readwrite')
        tx.objectStore(store).put({ privateKey: keys.privateKey, publicKey: keys.publicKey }, 'dpop')
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
    })
    db.close()
}

beforeEach(() => { vi.stubGlobal('indexedDB', new IDBFactory()) })
afterEach(() => { vi.unstubAllGlobals() })

describe('DPoP key store', () => {
    it.each([['', 'node'], ['node', '']])('keeps the keys of both users apart (%j first)', async (first, second) => {
        const keys = { [first]: await makeKeys(), [second]: await makeKeys() }
        await saveKeypairStore(first, keys[first])
        await saveKeypairStore(second, keys[second])

        const read = await getKeypairStore('')
        expect(await isSameKey(read, keys[''])).toBe(true)
        expect(read!.privateKey.extractable).toBe(false)
        expect(await isSameKey(await getKeypairStore('node'), keys.node)).toBe(true)

        await deleteKeypairStore('')
        expect(await getKeypairStore('')).toBeNull()
        expect(await getKeypairStore('node')).not.toBeNull()
    })

    it.each([['DPoPStore', '', 'node'], ['node', 'node', '']])('adds the missing store to a database that only holds %s and keeps its key', async (store, holder, other) => {
        const old = await makeKeys()
        await createVersion1(store, old)

        expect(await getKeypairStore(other)).toBeNull()
        await saveKeypairStore(other, await makeKeys())
        expect(await isSameKey(await getKeypairStore(holder), old)).toBe(true)
    })

    it('leaves no connection open that would block a later upgrade, also after a failed write', async () => {
        await saveKeypairStore('', await makeKeys())
        await getKeypairStore('')
        await expect(saveKeypairStore('', { privateKey: (() => {}) as unknown as CryptoKey, publicKey: {} as CryptoKey })).rejects.toBeTruthy()

        const blocked = vi.fn()
        const db = await openRaw(3, undefined, blocked)
        expect(blocked).not.toHaveBeenCalled()
        db.close()
    })
})
