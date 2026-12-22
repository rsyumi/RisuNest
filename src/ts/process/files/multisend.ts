import { imageAliases, selectedImageFormat, ImageFormatError } from '../../media/imageFormats';
import { DBState, selectedCharID } from 'src/ts/stores.svelte';
import { get } from 'svelte/store';
import { sendChat } from '../index.svelte';
import { reserveGeneration } from '../generationState';
import { reserveUserGeneration } from '../userGeneration';
import { HypaProcesser } from '../memory/hypamemory';
import { BufferToText as BufferToText, selectMultipleFile } from 'src/ts/util';
import { InlayInputTooLargeError, postInlayAsset } from './inlays';
import { openPoSaveTarget, type PoSaveTarget } from './poSaveTarget';
import { alertError, alertNormal } from 'src/ts/alert';
import { language } from 'src/lang';
import {
    acquireCompleteConversation,
    captureSelectedConversationTarget,
    getActiveConversationSession,
} from 'src/ts/storage/persistentDataRuntime.svelte';
import type { CompleteConversationLease } from 'src/ts/storage/activeWorkingSet.svelte';
import {
    appendConversationMessage,
    captureConversationMutationTarget,
    isConversationMutationTargetCurrent,
    refreshConversationMutationTarget,
} from 'src/ts/conversationMutations';

type sendFileArg = {
    file:string
    query:string
}

async function sendPofile(arg:sendFileArg){
    const controller = new AbortController()
    const attempt = reserveUserGeneration(() => reserveGeneration(() => controller.abort()))
    const reservation = attempt instanceof Promise ? await attempt : attempt
    if (!reservation) return
    let completeLease: CompleteConversationLease | null = null
    let saveTarget: PoSaveTarget | null = null
    try {
    const target = captureSelectedConversationTarget()
    if (target) completeLease = await acquireCompleteConversation('po-multisend', target)
    let result = ''
    let msgId = ''
    let note = ''
    let speaker = ''
    let parseMode = 0
    const selectedCharacterIndex = get(selectedCharID)
    const currentCharacter = DBState.db.characters[selectedCharacterIndex]
    const currentConversation = currentCharacter.chats[currentCharacter.chatPage]
    if (
        completeLease &&
        !completeLease.session.matchesConversation(currentCharacter.chaId, currentConversation)
    ) return
    let mutationTarget = captureConversationMutationTarget(
        currentCharacter,
        currentConversation,
        completeLease?.session ?? getActiveConversationSession(),
    )
    const mutationTargetIsCurrent = () => {
        const character = DBState.db.characters[get(selectedCharID)]
        return isConversationMutationTargetCurrent(
            mutationTarget,
            character,
            character?.chats[character.chatPage],
            getActiveConversationSession(),
        )
    }
    const refreshMutationTarget = () => {
        const character = DBState.db.characters[get(selectedCharID)]
        const refreshedTarget = refreshConversationMutationTarget(
            mutationTarget,
            character,
            character?.chats[character.chatPage],
            getActiveConversationSession(),
        )
        if (!refreshedTarget) return false
        mutationTarget = refreshedTarget
        return true
    }
    saveTarget = await openPoSaveTarget('translated.po')
    if (!saveTarget) return
    const lines = arg.file.split('\n')
    let linesDone = 0
    for(let i=0;i<lines.length;i++){
        console.log(i)
        const line = lines[i]
        if(line === ''){
            if(msgId === ''){
                result += '\n'
                continue
            }
            let text = msgId
            if(speaker !== ''){
                text = `Speaker: ${speaker}\n${text}`
            }
            if(note !== ''){
                text = `Note: ${note}\n${text}`
            }
            if (controller.signal.aborted || !mutationTargetIsCurrent()) return
            appendConversationMessage(mutationTarget, {
                role: 'user',
                data: text
            })
            if (!refreshMutationTarget()) return
            const completed = await sendChat({ signal: controller.signal }, reservation);
            if (!completed || controller.signal.aborted || !refreshMutationTarget()) return
            const res = currentConversation.message[currentConversation.message.length-1]
            if (res?.role !== 'char') return
            const msgStr = res.data.split('\n').filter((a) => {
                return a !== ''
            }).map((str) => {
                return `"${str.replaceAll('"', '\\"')}"`
            }).join('\n')
            result += `msgstr ""\n${msgStr}\n\n`
            note = ''
            speaker = ''
            msgId = ''
            await saveTarget.checkpoint(result)
            continue
        }
        if(line.startsWith('#. Note =')){
            note = line.replace('#. Note =', '').trim()
            continue
        }
        if(line.startsWith('#. Speaker =')){
            speaker = line.replace('#. Speaker =', '').trim()
            continue
        }
        if(line.startsWith('msgid')){
            parseMode = 0
            msgId = line.replace('msgid ', '').trim().replaceAll('\\"', '♠#').replaceAll('"', '').replaceAll('♠#', '\\"')
            if(msgId === ''){
                parseMode = 1
            }
            result += line + '\n'
            continue
        }
        if(parseMode === 1 && line.startsWith('"') && line.endsWith('"')){
            msgId += line.substring(1, line.length-1).replaceAll('\\"', '"')
            result += line + '\n'
            continue
        }
        if(line.startsWith('msgstr')){
            if(msgId === ''){
                result += line + '\n'
                parseMode = 0
            }
            else{
                parseMode = 2
            }
            continue
        }
        if(parseMode === 2 && line.startsWith('"') && line.endsWith('"')){
            continue
        }
        result += line + '\n'

        if(i > 100){
            if(lines.slice(i + 1).some(line => line.trim())) linesDone = i + 1
            break //prevent too long message in testing
        }

    }
    await saveTarget.finish(result)
    if(linesDone) alertNormal(language.fileMessages.poLinesTranslated(linesDone, arg.file.trimEnd().split('\n').length))
    } finally {
        completeLease?.release()
        reservation.release()
        await saveTarget?.close()
    }
}

async function sendPDFFile(arg:sendFileArg) {
    const pdfjsLib = (await import('pdfjs-dist'));
    const pdfjsWorker = await import('pdfjs-dist/build/pdf.worker?worker&url');
    pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsWorker.default;
    const pdf = await pdfjsLib.getDocument({data: arg.file}).promise;
    const texts:string[] = []
    for(let i = 1; i<=pdf.numPages; i++){
        const page = await pdf.getPage(i);
        const content = await page.getTextContent();
        const items = content.items as {str:string}[];
        for(const item of items){
            texts.push(item.str)
        }
    }
    console.log(texts)
    const hypa = new HypaProcesser()
    await hypa.addText(texts)
    const result = await hypa.similaritySearch(arg.query)
    let message = ''
    for(let i = 0; i<result.length; i++){
        message += "\n" + result[i]
        if(i>5){
            break
        }
    }
    console.log(message)
    return Buffer.from(`<File>\n${message}\n</File>\n`).toString('base64')
}

async function sendTxtFile(arg:sendFileArg) {
    const lines = arg.file.split('\n').filter((a) => {
        return a !== ''
    })
    const hypa = new HypaProcesser()
    await hypa.addText(lines)
    const result = await hypa.similaritySearch(arg.query)
    let message = ''
    for(let i = 0; i<result.length; i++){
        message += "\n" + result[i]
        if(i>5){
            break
        }
    }
    console.log(message)
    return Buffer.from(`<File>\n${message}\n</File>\n`).toString('base64')
}

async function sendXMLFile(arg:sendFileArg) {
    const hypa = new HypaProcesser()
    let nodeTexts:string[] = []
    const parser = new DOMParser();
    const xmlDoc = parser.parseFromString(arg.file, "text/xml");
    const nodes = xmlDoc.getElementsByTagName('*')
    for(const node of nodes){
        nodeTexts.push(node.textContent)
    }
    await hypa.addText(nodeTexts)
    const result = await hypa.similaritySearch(arg.query)
    let message = ''
    for(let i = 0; i<result.length; i++){
        message += "\n" + result[i]
        if(i>5){
            break
        }
    }
    console.log(message)
    return Buffer.from(`<File>\n${message}\n</File>\n`).toString('base64')    
}

type postFileResult = postFileResultAsset | postFileResultVoid | postFileResultText

type postFileResultAsset = {
    data: string,
    type: 'asset',
}

type postFileResultVoid = {
    type: 'void',
}

type postFileResultText = {
    data: string,
    type: 'text',
    name: string
}
export async function postChatFile(query:string|{
    name:string,
    data:Uint8Array
}):Promise<postFileResult[]>{
    const failures: string[] = []
    const files = typeof(query) === 'string' ? (await selectMultipleFile([
        //image format
        ...imageAliases,

        //audio format
        'wav',
        'mp3',
        'ogg',
        'flac',

        //video format
        'mp4',
        'webm',
        'mpeg',
        'avi',

        //other format
        'po',
        // 'pdf',
        'txt'
    ], { failures })) : [query]

    if(!files){
        return null
    }

    const xquery = typeof(query) === 'string' ? query : ''
    const results: postFileResult[] = []
    const reportFrom = failures.length

    for(const file of files){
        let extention = file.name.split('.').at(-1)?.toLowerCase()
        try {
            const image = selectedImageFormat(file.data, file.name)
            extention = image?.ext ?? extention

            switch(extention){
                case 'po':{
                    await sendPofile({
                        file: BufferToText(file.data),
                        query: xquery
                    })
                    results.push({
                        type: 'void'
                    })
                    break
                }
                case 'pdf':{
                    results.push({
                        type: 'text',
                        data: await sendPDFFile({
                            file: BufferToText(file.data),
                            query: xquery
                        }),
                        name: file.name
                    })
                    break
                }
                case 'xml':{
                    results.push({
                        type: 'text',
                        data: await sendXMLFile({
                            file: BufferToText(file.data),
                            query: xquery
                        }),
                        name: file.name
                    })
                    break
                }

                //image format
                case 'jpg':
                case 'jpeg':
                case 'png':
                case 'webp':
                case 'gif':
                case 'avif':

                //audio format
                case 'wav':
                case 'mp3':
                case 'ogg':
                case 'flac':

                //video format
                case 'mp4':
                case 'webm':
                case 'mpeg':
                case 'avi':{
                    let postData: Awaited<ReturnType<typeof postInlayAsset>>
                    try {
                        postData = await postInlayAsset(file)
                    } catch (error) {
                        if (error instanceof InlayInputTooLargeError) {
                            failures.push(`${file.name}: ${language.risuNest.inlay.tooLarge}`)
                            continue
                        }
                        throw error
                    }
                    if(!postData){
                        throw new Error(language.risuNest.importDialog.reasonUnsupportedFormat)
                    }
                    results.push({
                        data: postData,
                        type: 'asset'
                    })
                    break
                }
                case 'txt':{
                    results.push({
                        type: 'text',
                        data: await sendTxtFile({
                            file: BufferToText(file.data),
                            query: xquery
                        }),
                        name: file.name
                    })
                    break
                }
                default:
                    throw new Error(language.risuNest.importDialog.reasonUnsupportedFormat)
            }
        } catch (error) {
            if (!(error instanceof ImageFormatError) && ['po', 'pdf', 'xml', 'txt'].includes(extention)) throw error
            failures.push(`${file.name}: ${error instanceof Error ? error.message : String(error)}`)
        }
    }
    if (failures.length > reportFrom) void alertError(failures.slice(reportFrom).join('\n'))

    return results
}
