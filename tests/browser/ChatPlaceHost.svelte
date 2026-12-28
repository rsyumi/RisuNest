<script lang="ts">
    import Chats from '../../src/lib/ChatScreens/Chats.svelte'
    import type { ChatViewportHandle } from '../../src/ts/chatViewport'
    import type { ConversationViewportSource } from '../../src/ts/conversationViewportSource'
    import type { character } from '../../src/ts/storage/database.svelte'

    let { owner, source }: { owner: character, source: ConversationViewportSource } = $props()
    // svelte-ignore state_referenced_locally
    let shown = $state.raw({ owner, source })
    let chats: ChatViewportHandle

    /** Shows another chat of the character in the same list, as the product does. */
    export function open(chatPage: number, source: ConversationViewportSource) {
        shown = { owner: { ...owner, chatPage }, source }
    }
    export function jumpToLatest() {
        return chats.jumpToLatestMessage()
    }
</script>
<Chats bind:this={chats} currentCharacter={shown.owner} viewportSource={shown.source}
    onReroll={() => {}} unReroll={() => {}} currentUsername="User" userIcon="" />
