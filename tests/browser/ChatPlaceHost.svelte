<script lang="ts">
    import Chats from '../../src/lib/ChatScreens/Chats.svelte'
    import type { ChatViewportHandle } from '../../src/ts/chatViewport'
    import type { ConversationViewportSource } from '../../src/ts/conversationViewportSource'
    import type { LiveChatParserProjectionResolver } from '../../src/ts/selectedConversationLiveParserProjection'
    import type { character } from '../../src/ts/storage/database.svelte'

    let { owner, source, resolver }: { owner: character, source: ConversationViewportSource, resolver?: LiveChatParserProjectionResolver } = $props()
    // svelte-ignore state_referenced_locally
    let shown = $state.raw({ owner, source })
    let away = $state(false)
    let input = $state(0)
    let chats = $state.raw<ChatViewportHandle>()

    /** Shows another chat of the character in the same list, as the product does. */
    export function open(chatPage: number, source: ConversationViewportSource) {
        shown = { owner: { ...owner, chatPage }, source }
        away = false
    }
    /** Shows another screen in place of the chat. */
    export function leave() {
        away = true
    }
    export function growInput(height: number) {
        input = height
    }
    export async function jump(to: number | 'latest message' | 'bottom'): Promise<void> {
        await (to === 'bottom' ? chats!.jumpToBottom() : to === 'latest message' ? chats!.jumpToLatestMessage() : chats!.jumpTo(to))
    }
</script>
{#if !away}
    <div class="h-full w-full flex flex-col-reverse overflow-y-auto relative default-chat-screen">
        <div style="flex-shrink: 0; height: {input}px"></div>
        <Chats bind:this={chats} currentCharacter={shown.owner} viewportSource={shown.source} parserProjectionResolver={resolver}
            onReroll={() => {}} unReroll={() => {}} currentUsername="User" userIcon="" />
    </div>
{/if}
