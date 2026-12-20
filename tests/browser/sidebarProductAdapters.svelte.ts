import { writable } from 'svelte/store'
import type { Database } from '../../src/ts/storage/database.svelte'
import { indexCharactersById } from '../../src/ts/characterIndex'
export { languageEnglish as language } from '../../src/lang/en'

export const DBState = $state({ db: {
    characters: Array.from({ length: 20 }, (_, i) => ({ chaId: `bot-${i + 1}`, name: `Bot ${i + 1}`, image: `assets/bot-${i + 1}.png`, chats: [] })),
    characterOrder: Array.from({ length: 20 }, (_, i) => `bot-${i + 1}`),
} as unknown as Database, clicks: 0, menus: 0 })
export const selectedCharID = writable(-1)
export const DynamicGUI = writable(false)
export const sideBarStore = writable(true)
export const botMakerMode = writable(false)
export const QuickSettings = $state({ open: false })
export const sideBarClosing = writable(false)
export const sideBarSize = writable(0)
export const settingsOpen = writable(false)
export const PlaygroundStore = writable(0)
export const additionalHamburgerMenu = $state([] as { name: string, icon: string, iconType: 'html' | 'img' | 'none', callback: () => void }[])
export const appExitAvailable = () => true
export const exitApp = async () => {}
export const refreshScreen = async () => true
export const tooltipRight = () => ({})
export const checkCharOrder = () => {}
export const getCharacterIndexObject = () => indexCharactersById(DBState.db.characters)
export const changeChar = (index: number) => { DBState.clicks++; selectedCharID.set(index); return true }
export const folderManager = $state({ folderId: null as string | null, anchor: null, draft: null })
export const openFolderManager = () => { DBState.menus++ }

export function getCharImage(path: string) {
    const id = Number(path.match(/bot-(\d+)/)?.[1])
    if (!id) return ''
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="56" height="56"><rect width="56" height="56" fill="hsl(${id * 43 % 360},30%,38%)"/><text x="28" y="35" fill="white" text-anchor="middle" font-family="sans-serif" font-size="20">${id}</text></svg>`
    return 'data:image/svg+xml,' + encodeURIComponent(svg)
}
