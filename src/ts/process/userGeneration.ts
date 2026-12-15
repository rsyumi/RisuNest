import { get } from 'svelte/store'
import { pluginIdleScreen, pluginReloadInProgress } from '../plugins/pluginReloadActivity'
import { DBState, selectedCharID } from '../stores.svelte'

function selection() {
    const character = DBState.db.characters[get(selectedCharID)]
    return [character?.chaId, character?.chats[character.chatPage]?.id]
}

/** Keep normal input synchronous. A covered control never queues a send. */
export function reserveUserGeneration<T>(reserve: () => T): T | null | Promise<T | null> {
    if (get(pluginIdleScreen)) return null
    if (!pluginReloadInProgress) return reserve()
    const [owner, chat] = selection()
    return pluginReloadInProgress.then(() => {
        const [currentOwner, currentChat] = selection()
        if (owner !== currentOwner || chat !== currentChat || get(pluginIdleScreen)) return null
        return reserve()
    }, () => null)
}
