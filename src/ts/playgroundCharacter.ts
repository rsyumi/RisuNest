// The Playground chat keeps its conversations on this app-owned character.
// Character lists leave it out; the Playground menu is the way to open it.
export const PLAYGROUND_CHARACTER_ID = '§playground'

export function isPlaygroundCharacter(character: { chaId?: string } | undefined): boolean {
    return character?.chaId === PLAYGROUND_CHARACTER_ID
}
