import { afterEach, expect, it } from 'vitest'
import { mount, unmount } from 'svelte'
import { resolveFolderAppearance } from 'src/ts/gui/folderAppearance'
import FolderIconFace from './FolderIconFace.svelte'

let instance: ReturnType<typeof mount> | undefined

afterEach(async () => {
    if (instance) await unmount(instance)
    instance = undefined
    document.body.replaceChildren()
})

async function drawn(icon: string | undefined, open: boolean) {
    if (instance) await unmount(instance)
    const appearance = resolveFolderAppearance({ name: 'A', color: '', icon, iconType: 'glyph' })
    instance = mount(FolderIconFace, { target: document.body, props: { appearance, round: false, open } })
    return document.querySelector('svg')!.innerHTML
}

it('draws the named glyph open and closed, and the folder for every other name', async () => {
    const closed = await drawn(undefined, false)
    const opened = await drawn(undefined, true)
    const star = await drawn('star', false)
    expect(new Set([closed, opened, star]).size).toBe(3)
    expect(await drawn('star', true)).toBe(star)
    expect(await drawn('later-icon', false)).toBe(closed)
    expect(await drawn('later-icon', true)).toBe(opened)
})
