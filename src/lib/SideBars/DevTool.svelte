<script lang="ts">
    import { onDestroy, onMount } from "svelte";
    import { language } from "src/lang";
    import { selectedCharID } from "src/ts/stores.svelte";
    import TextInput from "../UI/GUI/TextInput.svelte";
    import NumberInput from "../UI/GUI/NumberInput.svelte";
    import Button from "../UI/GUI/Button.svelte";
    import { getRequestLog } from "src/ts/globalApi.svelte";
    import { alertMd, alertWait } from "src/ts/alert";
    import Accordion from "../UI/Accordion.svelte";
    import { getCharToken, getChatToken } from "src/ts/tokenizer";
    import { tokenizePreset } from "src/ts/process/prompt";
    
    import { DBState } from 'src/ts/stores.svelte';
    import TextAreaInput from "../UI/GUI/TextAreaInput.svelte";
    import { HardDriveUploadIcon, PlusIcon, TrashIcon } from "@lucide/svelte";
    import { selectSingleFile } from "src/ts/util";
    import { doingChat, previewFormated, previewBody, sendChat } from "src/ts/process/index.svelte";
    import { appendCurrentConversationMessage } from "src/ts/conversationMutations";
    import { setSelectedChatVariable } from "src/ts/process/selectedChatVariables";
    import {
        acquireCompleteConversation,
        captureSelectedConversationTarget,
        getActiveConversationSession,
        subscribeActiveConversationViewportSource,
    } from "src/ts/storage/persistentDataRuntime.svelte";
    import { DevToolConversationLease } from "./devToolLease";
    import SelectInput from "../UI/GUI/SelectInput.svelte";
    import { applyChatTemplate, chatTemplates } from "src/ts/process/templates/chatTemplate";
    import OptionInput from "../UI/GUI/OptionInput.svelte";
  import { loadLoreBookV3PromptFromCompatibilitySnapshot } from "src/ts/process/lorebook.svelte";
  import { getModules } from "src/ts/process/modules";

    let previewMode = $state('chat')
    let previewJoin = $state('yes')
    let instructType = $state('chatml')
    let instructCustom = $state('')

    const preview = async () => {
        if($doingChat){
            return false
        }
        alertWait(language.loading)
        await sendChat({
            preview: previewJoin !== 'prompt',
            previewPrompt: previewJoin === 'prompt'
        })

        let md = ''
        const styledRole = {
            "function": "📐 " + language.editorText.functionRole,
            "user": "😐 " + language.user,
            "system": "⚙️ " + language.editorText.systemRole,
            "assistant": "✨ " + language.editorText.assistantRole,
        }

        if(previewJoin === 'prompt'){
            md += '### ' + language.prompt + '\n'
            md += '```json\n' + JSON.stringify(JSON.parse(previewBody), null, 2).replaceAll('```', '\\`\\`\\`') + '\n```\n'
            $doingChat = false
            alertMd(md)
            return
        }

        let formated = safeStructuredClone(previewFormated)

        if(previewJoin === 'yes'){
            let newFormated = []
            let latestRole = ''

            for(let i=0;i<formated.length;i++){
                if(formated[i].role === latestRole){
                    newFormated[newFormated.length - 1].content += '\n' + formated[i].content
                }else{
                    newFormated.push(formated[i])
                    latestRole = formated[i].role
                }
            }

            formated = newFormated
        }

        if(previewMode === 'instruct'){
            const instructed = applyChatTemplate(formated, {
                type: instructType,
                custom: instructCustom
            })

            md += '### ' + language.editorText.instruction + '\n'
            md += '```\n' + instructed.replaceAll('```', '\\`\\`\\`') + '\n```\n'
            $doingChat = false
            alertMd(md)
            return
        }

        for(let i=0;i<formated.length;i++){
            
            md += '### ' + (styledRole[formated[i].role] ?? '🤔 ' + language.editorText.unknown) + '\n'
            const modals = formated[i].multimodals

            if(modals && modals.length > 0){
                md += `> ${language.editorText.media.replace('{count}', String(modals.length))}\n`
            }

            if(formated[i].thoughts && formated[i].thoughts.length > 0){
                md += `> ${language.editorText.thoughts.replace('{count}', String(formated[i].thoughts.length))}\n`
            }

            if(formated[i].cachePoint){
                md += `> ${language.cachePoint}\n`
            }

            md += '```\n' + formated[i].content.replaceAll('```', '\\`\\`\\`') + '\n```\n'
        }
        $doingChat = false
        alertMd(md)
    }
    
    let autopilot = $state([])
    let devToolReady = $state(false)
    let devToolPending = $state(true)
    const panelLease = new DevToolConversationLease()
    let panelRefreshGeneration = 0

    function refreshPanelLease(): void {
        const generation = ++panelRefreshGeneration
        devToolReady = false
        devToolPending = true
        void panelLease.acquire(
            captureSelectedConversationTarget(),
            acquireCompleteConversation,
        ).then((ready) => {
            if (generation !== panelRefreshGeneration) return
            devToolReady = ready
            devToolPending = false
        })
    }

    onMount(() => {
        refreshPanelLease()
        return subscribeActiveConversationViewportSource(refreshPanelLease)
    })

    onDestroy(() => {
        panelRefreshGeneration++
        panelLease.destroy()
    })

</script>

{#if devToolReady}
<Accordion styled name={language.editorText.variables}>
    <div class="rounded-md border border-darkborderc grid grid-cols-2 gap-2 p-2">
        {#if DBState.db.characters[$selectedCharID].chats[DBState.db.characters[$selectedCharID].chatPage].scriptstate &&  Object.keys(DBState.db.characters[$selectedCharID].chats[DBState.db.characters[$selectedCharID].chatPage].scriptstate).length > 0}
            {#each Object.keys(DBState.db.characters[$selectedCharID].chats[DBState.db.characters[$selectedCharID].chatPage].scriptstate) as key}
                <span>{key}</span>
                {#if typeof DBState.db.characters[$selectedCharID].chats[DBState.db.characters[$selectedCharID].chatPage].scriptstate[key] === "object"}
                    <div class="p-2 text-center">{language.editorText.object}</div>
                {:else if typeof DBState.db.characters[$selectedCharID].chats[DBState.db.characters[$selectedCharID].chatPage].scriptstate[key] === "string"}
                    <TextInput value={DBState.db.characters[$selectedCharID].chats[DBState.db.characters[$selectedCharID].chatPage].scriptstate[key] as string} oninput={(event) => setSelectedChatVariable(key.slice(1), event.currentTarget.value)} />
                {:else if typeof DBState.db.characters[$selectedCharID].chats[DBState.db.characters[$selectedCharID].chatPage].scriptstate[key] === "number"}
                    <NumberInput value={DBState.db.characters[$selectedCharID].chats[DBState.db.characters[$selectedCharID].chatPage].scriptstate[key] as number} onChange={(event) => setSelectedChatVariable(key.slice(1), event.currentTarget.value)} />
                {/if}
            {/each}
        {:else}
            <div class="p-2 text-center">{language.editorText.noVars}</div>
        {/if}
    </div>
</Accordion>

<Accordion styled name={language.tokens}>
    <div class="rounded-md border border-darkborderc grid grid-cols-2 gap-2 p-2">
        {#await getCharToken(DBState.db.characters[$selectedCharID])}
            <span>{language.editorText.persistent}</span>
            <div class="p-2 text-center">{language.loading}</div>
            <span>{language.editorText.dynamic}</span>
            <div class="p-2 text-center">{language.loading}</div>
        {:then token}
            <span>{language.editorText.persistent}</span>
            <div class="p-2 text-center">{token.persistant} {language.tokens}</div>
            <span>{language.editorText.dynamic}</span>
            <div class="p-2 text-center">{token.dynamic} {language.tokens}</div>
        {/await}
        {#await getChatToken(DBState.db.characters[$selectedCharID].chats[DBState.db.characters[$selectedCharID].chatPage])}
            <span>{language.editorText.current}</span>
            <div class="p-2 text-center">{language.loading}</div>
        {:then token}
            <span>{language.editorText.current}</span>
            <div class="p-2 text-center">{token} {language.tokens}</div>
        {/await}
        {#if DBState.db.promptTemplate}
            {#await tokenizePreset(DBState.db.promptTemplate)}
                <span>{language.promptTemplate}</span>
                <div class="p-2 text-center">{language.loading}</div>
            {:then token}
                <span>{language.promptTemplate}</span>
                <div class="p-2 text-center">{token} {language.tokens}</div>
            {/await}
        {/if}
    </div>
    <span class="text-sm text-textcolor2">{language.editorText.estimate}</span>
</Accordion>

<Accordion styled name={language.editorText.autopilot}>
    <div class="flex flex-col p-2 border border-darkborderc rounded-md">
        {#each autopilot as text, i}
            <TextAreaInput bind:value={autopilot[i]} />
        {/each}
    </div>
    <div class="flex justify-end">
        <button class="text-textcolor2 hover:text-textcolor" onclick={() => {
            autopilot.pop()
            autopilot = autopilot
        }}>
            <TrashIcon />
        </button>

        <button class="text-textcolor2 hover:text-textcolor" onclick={() => {
            autopilot.push('')
            autopilot = autopilot
        }}>
            <PlusIcon />
        </button>

        <button class="text-textcolor2 hover:text-textcolor" onclick={async () => {
            const selected = await selectSingleFile([
                'txt', 'csv', 'json'
            ])
            if(!selected){
                return
            }
            const file = new TextDecoder().decode(selected.data)
            if(selected.name.endsWith('.json')){
                const parsed = JSON.parse(file)
                if(Array.isArray(parsed)){
                    autopilot = parsed
                }
            }
            if(selected.name.endsWith('.csv')){
                autopilot = file.split('\n').map(x => {
                    return x.replace(/\r/g, '')
                        .replace(/\\n/g, '\n')
                        .replace(/\\t/g, '\t')
                        .replace(/\\r/g, '\r')
                })
            }
            if(selected.name.endsWith('.txt')){
                autopilot = file.split('\n')
            }
        }}>
            <HardDriveUploadIcon />
        </button>
    </div>
    <Button className="mt-2" onclick={async () => {
        if($doingChat){
            return
        }
        for(let i=0;i<autopilot.length;i++){
            const db = (DBState.db)
            let currentChar = db.characters[$selectedCharID]
            let currentChat = currentChar.chats[currentChar.chatPage]
            appendCurrentConversationMessage(
                currentChar,
                currentChat,
                getActiveConversationSession(),
                {
                role: 'user',
                data: autopilot[i]
                },
            )
            currentChar.chats[currentChar.chatPage] = currentChat
            db.characters[$selectedCharID] = currentChar
            if($doingChat){
                return
            }
            currentChar.chats[currentChar.chatPage] = currentChat
            db.characters[$selectedCharID] = currentChar
            doingChat.set(false)
            await sendChat();
            currentChar = db.characters[$selectedCharID]
            currentChat = currentChar.chats[currentChar.chatPage]
        }
        doingChat.set(false)
    }}>{language.run}</Button>
</Accordion>


<Accordion styled name={language.editorText.preview}>
    <span>{language.type}</span>
    <SelectInput bind:value={previewMode}>
        <OptionInput value="chat">{language.Chat}</OptionInput>
        <OptionInput value="instruct">{language.editorText.instruction}</OptionInput>
    </SelectInput>
    {#if previewMode === 'instruct'}
        <span>{language.editorText.instructType}</span>
        <SelectInput bind:value={instructType}>
            {#each Object.keys(chatTemplates) as template}
                <OptionInput value={template}>{template}</OptionInput>
            {/each}
            <OptionInput value="jinja">{language.editorText.jinja}</OptionInput>
        </SelectInput>
        {#if instructType === 'jinja'}
            <span>{language.editorText.jinja}</span>
            <TextAreaInput bind:value={instructCustom} />
        {/if}
    {/if}
    <span>{language.editorText.join}</span>
    <SelectInput bind:value={previewJoin}>
        <OptionInput value="yes">{language.editorText.yes}</OptionInput>
        <OptionInput value="no">{language.editorText.no}</OptionInput>
        <OptionInput value="prompt">{language.editorText.request}</OptionInput>
    </SelectInput>
    <Button className="mt-2" onclick={() => {preview()}}>{language.run}</Button>
</Accordion>

<Accordion styled name={language.editorText.previewLore}>
    <Button className="mt-2" onclick={async () => {
        const lorebookResult = await loadLoreBookV3PromptFromCompatibilitySnapshot()
        const html = `
        ${lorebookResult.actives.map((v) => {
            return `## ${v.source}\n\n\`\`\`\n${v.prompt}\n\`\`\`\n`
        }).join('\n')}
        `.trim()
        alertMd(html)
    }}>{language.editorText.testLore}</Button>
    <Button className="mt-2" onclick={async () => {
        const lorebookResult = await loadLoreBookV3PromptFromCompatibilitySnapshot()
        const html = `
        <table>
            <thead>
                <tr>
                    <th>${language.editorText.key}</th>
                    <th>${language.editorText.source}</th>
                </tr>
            </thead>
            <tbody>
                ${lorebookResult.matchLog.map((v) => {
                    return `<tr>
                        <td><pre>${v.activated.trim()}</pre></td>
                        <td><pre>${v.source.trim()}</pre></td>
                    </tr>`
                }).join('\n')}
            </tbody>
        </table>
        `.trim()
        alertMd(html)
    }}>{language.editorText.sources}</Button>
</Accordion>

<Button className="mt-2" onclick={() => {
    const modules = getModules()
    const html = `
    ${modules.map((v) => {
        return `## ${v.name}\n\n\`\`\`\n${v.description}\n\`\`\`\n`
    }).join('\n')}
    `.trim()
    alertMd(html)
}}>{language.editorText.module}</Button>

<Button className="mt-2" onclick={() => {
    alertMd(getRequestLog())
}}>{language.editorText.log}</Button>
{:else}
<span class="text-textcolor2 p-2">
    {devToolPending ? language.loading : language.devToolUnavailable}
</span>
{/if}
