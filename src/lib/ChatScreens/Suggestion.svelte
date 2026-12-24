<script lang="ts">
	import { requestChatData } from "src/ts/process/request/request";
    import { doingChat, type OpenAIChat } from "../../ts/process/index.svelte";
    import { subscribeGenerationEnd } from "../../ts/process/generationEnd";
    import { type character, type Message } from "../../ts/storage/database.svelte";
	import { DBState } from 'src/ts/stores.svelte';
    import { selectedCharID } from "../../ts/stores.svelte";
    import { isTauri } from 'src/ts/platform';
    import { translate } from "src/ts/translator/translator";
    import { CornerDownLeft, LanguagesIcon, RefreshCcwIcon } from "@lucide/svelte";
    import { alertConfirm } from "src/ts/alert";
    import { language } from "src/lang";
    import { getUserName, replacePlaceholders } from "../../ts/util";
    import { onDestroy } from 'svelte';
    import DeferredMarkdown from "src/lib/UI/DeferredMarkdown.svelte";
    import {defaultAutoSuggestPrompt} from "../../ts/storage/defaultPrompts.js";
    import {
        type AutoSuggestionRequestIdentity,
        isAutoSuggestionRequestIdentityCurrent,
        readConversationSuggestions,
    } from "../../ts/autoSuggestionMetadata";
    import { tooltip } from "src/ts/gui/tooltip";

    interface Props {
        send: () => any;
        messageInput: (string:string) => any;
        readLatestMessages: (signal?: AbortSignal) => Promise<Message[]>;
        writeSuggestions: (suggestions: readonly string[]) => Promise<boolean>;
        getNavigationGeneration: () => number;
    }

    let {
        send,
        messageInput,
        readLatestMessages,
        writeSuggestions,
        getNavigationGeneration,
    }: Props = $props();
    let suggestMessages:string[] = $state(
        readConversationSuggestions(DBState.db.characters[$selectedCharID]),
    )
    let suggestMessagesTranslated:string[] = $state()
    let suggestionRoots:HTMLElement[] = $state([])
    let toggleTranslate:boolean = $state(DBState.db.autoTranslate)
    let activeRequest = $state.raw<(AutoSuggestionRequestIdentity & { controller: AbortController }) | undefined>()

    const currentRequestIdentity = (): AutoSuggestionRequestIdentity | null => {
        const owner = DBState.db.characters[$selectedCharID]
        const conversationId = owner?.chats[owner.chatPage]?.id
        if (!owner?.chaId || !conversationId) return null
        return {
            characterId: owner.chaId,
            conversationId,
            navigationGeneration: getNavigationGeneration(),
        }
    }

    const cancelSuggestionRequest = () => {
        const request = activeRequest
        activeRequest = undefined
        request?.controller.abort()
    }

    const requestSuggestions = async () => {
        if($doingChat || $selectedCharID <= -1 || (suggestMessages && suggestMessages.length > 0) || activeRequest){
            return
        }

        const identity = currentRequestIdentity()
        if (!identity) return
        const currentChar:character = DBState.db.characters[$selectedCharID]

        const requestIdentity = { ...identity, controller: new AbortController() }
        activeRequest = requestIdentity
        const { signal } = requestIdentity.controller
        const isCurrent = () => activeRequest === requestIdentity &&
            isAutoSuggestionRequestIdentityCurrent(requestIdentity, currentRequestIdentity())
        try {
            const lastMessages = await readLatestMessages(signal)
            if (!isCurrent() || lastMessages.length === 0) return
            const prompt = DBState.db.autoSuggestPrompt && DBState.db.autoSuggestPrompt.length > 0 ? DBState.db.autoSuggestPrompt : defaultAutoSuggestPrompt
            let promptbody:OpenAIChat[] = [
                {
                    role:'system',
                    content: replacePlaceholders(prompt, currentChar.name)
                },
                {
                    role: 'user',
                    content: lastMessages.map(b=>(b.role==='char'? currentChar.name : getUserName())+":"+b.data).reduce((a,b)=>a+','+b)
                }
            ]

            if (
                DBState.db.subModel === 'textgen_webui' ||
                DBState.db.subModel === 'mancer'
            ) {
                promptbody = [
                    {
                        role: 'system',
                        content: replacePlaceholders(DBState.db.autoSuggestPrompt, currentChar.name)
                    },
                    ...lastMessages.map(({ role, data }) => ({
                        role: role === "user" ? "user" as const : "assistant" as const,
                        content: data,
                    })),
                ]
            }

            const rq2 = await requestChatData({
                formated: promptbody,
                bias: {},
                currentChar : currentChar as character,
                noMultiGen: true,
            }, 'submodel', isTauri ? null : signal)
            if(rq2.type !== 'fail' && rq2.type !== 'streaming' && rq2.type !== 'multiline' && isCurrent()){
                var suggestMessagesNew = rq2.result.split('\n').filter(msg => msg.startsWith('-')).map(msg => msg.replace('-','').trim())
                if (await writeSuggestions(suggestMessagesNew) && isCurrent()) {
                    suggestMessages = suggestMessagesNew
                }
            }
        } catch(error) {
            if(!signal.aborted && activeRequest === requestIdentity){
                console.error(error)
            }
        } finally {
            if(activeRequest === requestIdentity){
                activeRequest = undefined
            }
        }
    }

    const unsub = doingChat.subscribe((v) => {
        if(v) {
            cancelSuggestionRequest()
            suggestMessages = []
        }
    })
    void requestSuggestions()

    // The busy state also ends after Stop, a failed send or a preview. Only a finished reply needs new suggestions.
    const unsubEnd = subscribeGenerationEnd(({ status, characterId, conversationId }) => {
        const shown = currentRequestIdentity()
        if (status !== 'completed' || shown?.characterId !== characterId || shown.conversationId !== conversationId) return
        suggestMessages = []
        void requestSuggestions()
    })

    onDestroy(() => {
        cancelSuggestionRequest()
        unsub()
        unsubEnd()
    })

    $effect.pre(() => {
        if (activeRequest && !isAutoSuggestionRequestIdentityCurrent(activeRequest, currentRequestIdentity())) {
            cancelSuggestionRequest()
        }
    })
    $effect.pre(() => {
        if (!$doingChat) {
            suggestMessages = readConversationSuggestions(DBState.db.characters[$selectedCharID])
        }
    })
    $effect.pre(() => {
        suggestMessagesTranslated = []
        if (!toggleTranslate || DBState.db.translator === '' || !suggestMessages?.length) return

        const messages = suggestMessages.slice()
        let cancelled = false
        const translateSuggest = async () => {
            for (const message of messages) {
                const translated = await translate(message, false)
                if (cancelled) return
                suggestMessagesTranslated.push(translated)
            }
        }
        void translateSuggest()
        return () => { cancelled = true }
    })
</script>

<div class="risu-composer-extra mx-4 mb-2 flex min-w-0 flex-col gap-2">
    {#if activeRequest}
        <div class="flex self-start bg-textcolor2 p-2 rounded-lg items-center">
            <div class="loadmove mx-2"></div>
            <div>{language.creatingSuggestions}</div>
        </div>        
    {:else if !$doingChat}
        <div class="flex gap-2">
            {#if DBState.db.translator !== ''}
                <button class={"bg-textcolor2 hover:bg-darkbutton font-bold py-2 px-4 rounded-sm " + (toggleTranslate ? 'text-green-500' : 'text-textcolor')}
                    onclick={() => {
                        toggleTranslate = !toggleTranslate
                    }}
                >
                    <LanguagesIcon/>
                </button>
            {/if}
            <button class="bg-textcolor2 hover:bg-darkbutton font-bold py-2 px-4 rounded-sm text-textcolor"
                onclick={() => {
                    alertConfirm(language.askReRollAutoSuggestions).then((result) => {
                        if(result) {
                            suggestMessages = []
                            cancelSuggestionRequest()
                            void requestSuggestions()
                        }
                    })
                }}
            >
                <RefreshCcwIcon/>
            </button>
        </div>
        {#each suggestMessages??[] as suggest, i}
            <div class="flex w-full min-w-0 gap-1">
                <button class="suggestion-text min-w-0 flex-1 bg-textcolor2 hover:bg-darkbutton text-textcolor text-left font-normal wrap-anywhere py-2 px-4 rounded-sm" onclick={() => {
                    suggestMessages = []
                    messageInput(suggest)
                    send()
                }} bind:this={suggestionRoots[i]}>
                <DeferredMarkdown data={(DBState.db.translator !== '' && toggleTranslate && suggestMessagesTranslated && suggestMessagesTranslated.length > 0) ? suggestMessagesTranslated[i]??suggest : suggest} root={suggestionRoots[i]} />
                </button>
                <button class="shrink-0 bg-textcolor2 hover:bg-darkbutton text-textcolor py-2 px-4 rounded-sm" use:tooltip={language.insertSuggestionToInput} aria-label={language.insertSuggestionToInput} onclick={() => {
                    messageInput(suggest)
                }}>
                    <CornerDownLeft aria-hidden="true"/>
                </button>
            </div>
        {/each}
        
    {/if}
</div>

<style>
    
    .loadmove {
        animation: spin 1s linear infinite;
        border-radius: 50%;
        border: 0.4rem solid rgba(0,0,0,0);
        width: 1rem;
        height: 1rem;
        border-top: 0.4rem solid var(--risu-theme-textcolor);
        border-left: 0.4rem solid var(--risu-theme-textcolor);
    }

    @keyframes spin {
        0% { transform: rotate(0deg); }
        100% { transform: rotate(360deg); }
    }
</style>

