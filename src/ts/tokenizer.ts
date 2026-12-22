import type { Tiktoken } from "@dqbd/tiktoken";
import type { Tokenizer } from "@mlc-ai/web-tokenizers";
import {  type character, type Chat, type Database, getCurrentCharacter, getDatabase } from "./storage/database.svelte";
import type { MultiModal, OpenAIChat } from "./process/index.svelte";
import { supportsInlayImage } from "./process/files/inlays";
import { risuChatParser } from "./parser/parser.svelte";
import { hasCbsSyntax, unescapeBiasText } from "./parser/cbsSyntax";
import { tokenizeTransformers } from "./process/transformers";
import { globalFetch } from "./globalApi.svelte";
import { getModelInfo, LLMTokenizer, type LLMModel } from "./model/modellist";
import { pluginV2 } from "./plugins/plugins.svelte";
import { LRUMap } from 'mnemonist';
import { isTauri } from './platform';
import { encodeGemma as gemmaTokenize } from './tokenizer/gemmaTokenizer';
import {
    tryNativeTokenizerCountBatch,
    tryNativeTokenizerIdsBatch,
} from './tokenizer/nativeTokenizerProduction';

const MAX_CACHE_SIZE = 1500;

const encodeCache = new LRUMap<string, number[] | Uint32Array | Int32Array>(MAX_CACHE_SIZE);

function getHash(
    data: string,
    aiModel: string,
    customTokenizer: string,
    currentPluginProvider: string,
    googleClaudeTokenizing: boolean,
    modelInfo: LLMModel,
    pluginTokenizer: string
): string {
    const combined = `${data}::${aiModel}::${customTokenizer}::${currentPluginProvider}::${googleClaudeTokenizing ? '1' : '0'}::${modelInfo.tokenizer}::${pluginTokenizer}`;
    return combined;
}


export const tokenizerList = [
    ['tik', 'Tiktoken (OpenAI)'],
    ['mistral', 'Mistral'],
    ['novelai', 'NovelAI'],
    ['claude', 'Claude'],
    ['llama', 'Llama'],
    ['llama3', 'Llama3'],
    ['novellist', 'Novellist'],
    ['gemma', 'Gemma'],
    ['cohere', 'Cohere'],
    ['deepseek', 'DeepSeek'],
    ['deepseek-v4', 'DeepSeek V4'],
    ['glm4', 'GLM4'],
    ['glm5', 'GLM5'],
] as const

export async function encodeWithTokenizer(data: string, tokenizerType: string): Promise<(number[] | Uint32Array | Int32Array)> {
    switch (tokenizerType) {
        case 'tik':
            return await tikJS(data, 'cl100k_base');
        case 'o200k_base':
            return await tikJS(data, 'o200k_base');
        case 'mistral':
            return await tokenizeWebTokenizers(data, 'mistral');
        case 'novelai':
            return await tokenizeWebTokenizers(data, 'novelai');
        case 'claude':
            return await tokenizeWebTokenizers(data, 'claude');
        case 'llama':
            return await tokenizeWebTokenizers(data, 'llama');
        case 'llama3':
            return await tokenizeWebTokenizers(data, 'llama3');
        case 'novellist':
            return await tokenizeWebTokenizers(data, 'novellist');
        case 'gemma':
            return await gemmaTokenize(data);
        case 'cohere':
            return await tokenizeWebTokenizers(data, 'cohere');
        case 'deepseek':
            return await tokenizeWebTokenizers(data, 'DeepSeek');
        case 'deepseek-v4':
            return await tokenizeWebTokenizers(data, 'DeepSeekV4');
        case 'glm4':
            return await tokenizeWebTokenizers(data, 'GLM4');
        case 'glm5':
            return await tokenizeWebTokenizers(data, 'GLM5');
        default:
            return await tikJS(data, 'cl100k_base');
    }
}

/** `db` picks the tokenizer; the settings window passes the preset it edits. */
export async function encode(data:string, db:Database = getDatabase()):Promise<(number[]|Uint32Array|Int32Array)>{
    const modelInfo = getModelInfo(db.aiModel);
    const pluginTokenizer = pluginV2.providerOptions.get(db.currentPluginProvider)?.tokenizer ?? "none";

    let cacheKey = ''
    if(db.useTokenizerCaching){
        cacheKey = getHash(
            data,
            db.aiModel,
            db.customTokenizer,
            db.currentPluginProvider,
            db.googleClaudeTokenizing,
            modelInfo,
            pluginTokenizer
        );
        const cachedResult = encodeCache.get(cacheKey);
        if (cachedResult !== undefined) {
            return cachedResult;
        }
    }

    let result: number[] | Uint32Array | Int32Array;

    if(db.aiModel === 'openrouter' || db.aiModel === 'reverse_proxy'){
        switch(db.customTokenizer){
            case 'mistral':
                result = await tokenizeWebTokenizers(data, 'mistral'); break;
            case 'llama':
                result = await tokenizeWebTokenizers(data, 'llama'); break;
            case 'novelai':
                result = await tokenizeWebTokenizers(data, 'novelai'); break;
            case 'claude':
                result = await tokenizeWebTokenizers(data, 'claude'); break;
            case 'novellist':
                result = await tokenizeWebTokenizers(data, 'novellist'); break;
            case 'llama3':
                result = await tokenizeWebTokenizers(data, 'llama3'); break;
            case 'gemma':
                result = await gemmaTokenize(data); break;
            case 'cohere':
                result = await tokenizeWebTokenizers(data, 'cohere'); break;
            case 'deepseek':
                result = await tokenizeWebTokenizers(data, 'DeepSeek'); break;
            case 'deepseek-v4':
                result = await tokenizeWebTokenizers(data, 'DeepSeekV4'); break;
            case 'glm4':
                result = await tokenizeWebTokenizers(data, 'GLM4'); break;
            case 'glm5':
                result = await tokenizeWebTokenizers(data, 'GLM5'); break;
            default:
                result = await tikJS(data, 'o200k_base'); break;
        }
    } else if (db.aiModel === 'custom' && pluginTokenizer) {
        switch(pluginTokenizer){
            case 'mistral':
                result = await tokenizeWebTokenizers(data, 'mistral'); break;
            case 'llama':
                result = await tokenizeWebTokenizers(data, 'llama'); break;
            case 'novelai':
                result = await tokenizeWebTokenizers(data, 'novelai'); break;
            case 'claude':
                result = await tokenizeWebTokenizers(data, 'claude'); break;
            case 'novellist':
                result = await tokenizeWebTokenizers(data, 'novellist'); break;
            case 'llama3':
                result = await tokenizeWebTokenizers(data, 'llama3'); break;
            case 'gemma':
                result = await gemmaTokenize(data); break;
            case 'cohere':
                result = await tokenizeWebTokenizers(data, 'cohere'); break;
            case 'deepseek':
                result = await tokenizeWebTokenizers(data, 'DeepSeek'); break;
            case 'deepseek-v4':
                result = await tokenizeWebTokenizers(data, 'DeepSeekV4'); break;
            case 'glm4':
                result = await tokenizeWebTokenizers(data, 'GLM4'); break;
            case 'glm5':
                result = await tokenizeWebTokenizers(data, 'GLM5'); break;
            case 'o200k_base':
                result = await tikJS(data, 'o200k_base'); break;
            case 'cl100k_base':
                result = await tikJS(data, 'cl100k_base'); break;
            case 'custom':
                result = await pluginV2.providerOptions.get(db.currentPluginProvider)?.tokenizerFunc?.(data) ?? [0]; break;
            default:
                result = await tikJS(data, 'o200k_base'); break; 
        }
    } 
    
    // Fallback
    if (result === undefined) {
        if(modelInfo.tokenizer === LLMTokenizer.NovelList){
            result = await tokenizeWebTokenizers(data, 'novellist');
        } else if(modelInfo.tokenizer === LLMTokenizer.Claude){
            result = await tokenizeWebTokenizers(data, 'claude');
        } else if(modelInfo.tokenizer === LLMTokenizer.NovelAI){
            result = await tokenizeWebTokenizers(data, 'novelai');
        } else if(modelInfo.tokenizer === LLMTokenizer.Mistral){
            result = await tokenizeWebTokenizers(data, 'mistral');
        } else if(modelInfo.tokenizer === LLMTokenizer.Llama){
            result = await tokenizeWebTokenizers(data, 'llama');
        } else if(modelInfo.tokenizer === LLMTokenizer.Local){
            if (!db.aiModel.startsWith("hf:::")) {
                throw new Error(
                    "Local tokenization requires a Hugging Face model (hf:::).",
                );
            }
            result = await tokenizeTransformers(data, db.aiModel.slice(5));
        } else if(modelInfo.tokenizer === LLMTokenizer.tiktokenO200Base){
            result = await tikJS(data, 'o200k_base');
        } else if(modelInfo.tokenizer === LLMTokenizer.GoogleCloud && db.googleClaudeTokenizing){
            result = await tokenizeGoogleCloud(data, db);
        } else if(modelInfo.tokenizer === LLMTokenizer.Gemma || modelInfo.tokenizer === LLMTokenizer.GoogleCloud){
            result = await gemmaTokenize(data);
        } else if(modelInfo.tokenizer === LLMTokenizer.DeepSeek){
            result = await tokenizeWebTokenizers(data, 'DeepSeek');
        } else if(modelInfo.tokenizer === LLMTokenizer.DeepSeekV4){
            result = await tokenizeWebTokenizers(data, 'DeepSeekV4');
        } else if(modelInfo.tokenizer === LLMTokenizer.GLM4){
            result = await tokenizeWebTokenizers(data, 'GLM4');
        } else if(modelInfo.tokenizer === LLMTokenizer.GLM5){
            result = await tokenizeWebTokenizers(data, 'GLM5');
        } else if(modelInfo.tokenizer === LLMTokenizer.Cohere){
            result = await tokenizeWebTokenizers(data, 'cohere');
        } else {
            result = await tikJS(data);
        }
    }
    if(db.useTokenizerCaching){
        encodeCache.set(cacheKey, result);
    }

    return result;
}

type tokenizerType = 'novellist'|'claude'|'novelai'|'llama'|'mistral'|'llama3'|'cohere'|'googleCloud'|'DeepSeek'|'DeepSeekV4'|'GLM4'|'GLM5'

let tikParser:Tiktoken = null
let tokenizersTokenizer:Tokenizer = null
let tokenizersType:tokenizerType = null
let lastTikModel = 'cl100k_base'

let googleCloudTokenizedCache = new Map<string, number>()

async function tokenizeGoogleCloud(text:string, db:Database) {
    const model = getModelInfo(db.aiModel)
    const cacheKey = text + model.internalID

    if(googleCloudTokenizedCache.has(cacheKey)){
        const count = googleCloudTokenizedCache.get(cacheKey) ?? 0
        return new Uint32Array(count)
    }

    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model.internalID}:countTokens?key=${db.google?.accessToken}`, {
        method: 'POST',
        headers: {
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            contents: [{
                parts:[{
                    text: text
                }]
            }]
        }),
    })

    if(res.status !== 200){
        return await gemmaTokenize(text)
    }

    const json = await res.json()
    googleCloudTokenizedCache.set(cacheKey, json.totalTokens as number)
    const count = json.totalTokens as number

    return new Uint32Array(count)
}

async function tikJS(text:string, model='cl100k_base') {
    if(!tikParser || lastTikModel !== model){
        // The old parser is freed only after the imports, since calls made meanwhile still encode with it.
        if(model === 'cl100k_base'){
            const {Tiktoken} = await import('@dqbd/tiktoken')
            const cl100k_base = await import("@dqbd/tiktoken/encoders/cl100k_base.json");
            tikParser?.free()
            lastTikModel = model   
        
            tikParser = new Tiktoken(
                cl100k_base.bpe_ranks,
                cl100k_base.special_tokens,
                cl100k_base.pat_str
            );
        }
        if(model === 'o200k_base'){
            const {Tiktoken} = await import('@dqbd/tiktoken')
            const o200k_base = await import("src/etc/o200k_base.json");
            tikParser?.free()
            lastTikModel = model
            tikParser = new Tiktoken(
                o200k_base.bpe_ranks,
                o200k_base.special_tokens,
                o200k_base.pat_str
            );
        }
    }
    return tikParser.encode(text)
}

async function geminiTokenizer(text:string) {
    const db = getDatabase()
    const fetchResult = await globalFetch(`https://generativelanguage.googleapis.com/v1beta/${db.aiModel}:countTextTokens`, {
        "headers": {
            "content-type": "application/json",
            "authorization": `Bearer ${db.google.accessToken}`
        },
        "body": JSON.stringify({
            "prompt":{
                text: text
            }
        }),
        "method": "POST"
    })

    if(!fetchResult.ok){
        //fallback to tiktoken
        return await tikJS(text)
    }

    const result = fetchResult.data

    return result.tokenCount ?? 0
}

async function tokenizeWebTokenizers(text:string, type:tokenizerType) {
    if(type !== tokenizersType || !tokenizersTokenizer){
        const webTokenizer = await import('@mlc-ai/web-tokenizers')
        switch(type){
            case "novellist":
                tokenizersTokenizer = await webTokenizer.Tokenizer.fromSentencePiece(
                    await (await fetch("/token/trin/spiece.model")
                ).arrayBuffer())
                break
            case "claude":
                tokenizersTokenizer = await webTokenizer.Tokenizer.fromJSON(
                    await (await fetch("/token/claude/claude.json")
                ).arrayBuffer())
                break
            case 'llama3':
                tokenizersTokenizer = await webTokenizer.Tokenizer.fromJSON(
                    await (await fetch("/token/llama/llama3.json")
                ).arrayBuffer())
                break
            case 'cohere':
                tokenizersTokenizer = await webTokenizer.Tokenizer.fromJSON(
                    await (await fetch("/token/cohere/tokenizer.json")
                ).arrayBuffer())
                break
            case 'novelai':
                tokenizersTokenizer = await webTokenizer.Tokenizer.fromSentencePiece(
                    await (await fetch("/token/nai/nerdstash_v2.model")
                ).arrayBuffer())
                
                break
            case 'llama':
                tokenizersTokenizer = await webTokenizer.Tokenizer.fromSentencePiece(
                    await (await fetch("/token/llama/llama.model")
                ).arrayBuffer())
                break
            case 'mistral':
                tokenizersTokenizer = await webTokenizer.Tokenizer.fromSentencePiece(
                    await (await fetch("/token/mistral/tokenizer.model")
                ).arrayBuffer())
                break
            case 'DeepSeek':
                tokenizersTokenizer = await webTokenizer.Tokenizer.fromJSON(
                    await (await fetch("/token/deepseek/tokenizer.json")
                ).arrayBuffer())
                break
            case 'DeepSeekV4':
                tokenizersTokenizer = await webTokenizer.Tokenizer.fromJSON(
                    await (await fetch("/token/deepseek/v4/tokenizer.json")
                ).arrayBuffer())
                break
            case 'GLM4':
                tokenizersTokenizer = await webTokenizer.Tokenizer.fromJSON(
                    await (await fetch("/token/glm4/tokenizer.json")
                ).arrayBuffer())
                break
            case 'GLM5':
                tokenizersTokenizer = await webTokenizer.Tokenizer.fromJSON(
                    await (await fetch("/token/glm5/tokenizer.json")
                ).arrayBuffer())
                break

        }
        tokenizersType = type
    }
    return (tokenizersTokenizer.encode(text))
}

export async function tokenizerChar(char:character) {
    const encoded = await encode(char.name + '\n' + char.firstMessage + '\n' + char.desc)
    return encoded.length
}

export async function tokenize(data:string, db?:Database) {
    const encoded = await encode(data, db)
    return encoded.length
}

export async function tokenizeAccurate(data:string, consistantChar?:boolean, db?:Database) {
    data = risuChatParser(data.replace('{{slot}}',''), {
        tokenizeAccurate: true,
        consistantChar: consistantChar,
        db,
    })
    const encoded = await encode(data, db)
    return encoded.length
}


export class ChatTokenizer {

    private chatAdditionalTokens:number
    private useName:'name'|'noName'
    private readonly chatCounts = new WeakMap<OpenAIChat, {
        content: string, name: string | undefined, identity: string, count: number,
    }>()

    constructor(chatAdditionalTokens:number, useName:'name'|'noName', private reuseChatCounts = false){
        this.chatAdditionalTokens = chatAdditionalTokens
        this.useName = useName
    }
    async tokenizeChat(data:OpenAIChat, args:{
        countThoughts?:boolean,
    } = {}) {
        const identity = this.reuseChatCounts && !data.multimodals?.length && !args.countThoughts
            ? this.chatCountIdentity()
            : null
        const previous = identity === null ? undefined : this.chatCounts.get(data)
        if (previous?.identity === identity && previous.content === data.content && previous.name === data.name) {
            return previous.count
        }
        const content = data.content
        const name = data.name
        let encoded = (await encode(data.content)).length + this.chatAdditionalTokens
        if(data.name && this.useName ==='name'){
            encoded += (await encode(data.name)).length + 1
        }
        if(data.multimodals && data.multimodals.length > 0){
            for(const multimodal of data.multimodals){
                encoded += await this.tokenizeMultiModal(multimodal)
            }
        }
        if(data.thoughts && data.thoughts.length > 0 && args.countThoughts){
            for(const thought of data.thoughts){
                encoded += (await encode(thought)).length + 1
            }
        }
        if (identity !== null && identity === this.chatCountIdentity()
            && content === data.content && name === data.name && !data.multimodals?.length) {
            this.chatCounts.set(data, { content, name, identity, count: encoded })
        }
        return encoded
    }
    private chatCountIdentity(): string | null {
        const db = getDatabase()
        const model = getModelInfo(db.aiModel)
        const pluginTokenizer = pluginV2.providerOptions.get(db.currentPluginProvider)?.tokenizer ?? 'none'
        if ((db.aiModel === 'custom' && pluginTokenizer === 'custom')
            || (model.tokenizer === LLMTokenizer.GoogleCloud && db.googleClaudeTokenizing)) return null
        return JSON.stringify([
            db.aiModel, db.customTokenizer, db.currentPluginProvider,
            db.googleClaudeTokenizing, model.tokenizer, pluginTokenizer,
        ])
    }
    async tokenizeChats(data:OpenAIChat[]){
        const db = getDatabase()
        if(!db.useTokenizerCaching){
            let itemCount = data.length
            for(const chat of data){
                if(chat.name && this.useName === 'name'){
                    itemCount++
                }
            }
            const candidate = {
                itemCount,
                aggregateInputBytes: () => {
                    const encoder = new TextEncoder()
                    let bytes = 0
                    for(const chat of data){
                        bytes += encoder.encode(chat.content).byteLength
                        if(chat.name && this.useName === 'name'){
                            bytes += encoder.encode(chat.name).byteLength
                        }
                    }
                    return bytes
                },
                buildTexts: () => {
                    const texts:string[] = []
                    for(const chat of data){
                        texts.push(chat.content)
                        if(chat.name && this.useName === 'name'){
                            texts.push(chat.name)
                        }
                    }
                    return texts
                },
            }
            const modelInfo = getModelInfo(db.aiModel)
            const modelTokenizerId = modelInfo.tokenizer === LLMTokenizer.tiktokenCl100kBase
                ? 'cl100k_base'
                : modelInfo.tokenizer === LLMTokenizer.tiktokenO200Base
                    ? 'o200k_base'
                    : null
            try {
                const counts = await tryNativeTokenizerCountBatch(candidate, {
                    isTauri,
                    aiModel: db.aiModel,
                    customTokenizer: db.customTokenizer,
                    modelTokenizerId,
                    pluginTokenizer: pluginV2.providerOptions.get(db.currentPluginProvider)?.tokenizer,
                })
                if(counts){
                    let encoded = 0
                    let index = 0
                    for(const chat of data){
                        encoded += counts[index++] + this.chatAdditionalTokens
                        if(chat.name && this.useName === 'name'){
                            encoded += counts[index++] + 1
                        }
                        if(chat.multimodals && chat.multimodals.length > 0){
                            for(const multimodal of chat.multimodals){
                                encoded += this.tokenizeMultiModal(multimodal)
                            }
                        }
                    }
                    return encoded
                }
            }
            catch {
                // Preserve the existing JavaScript tokenizer on native capability failures.
            }
        }
        let encoded = 0
        for(const chat of data){
            encoded += await this.tokenizeChat(chat)
        }
        return encoded
    }

    tokenizeMultiModal(data:MultiModal){
        const db = getDatabase()
        if(!supportsInlayImage()){
            return this.chatAdditionalTokens
        }
        if(db.gptVisionQuality === 'low'){
            return 87
        }

        let encoded = this.chatAdditionalTokens
        let height = data.height ?? 0
        let width = data.width ?? 0

        if(height === width){
            if(height > 768){
                height = 768
                width = 768
            }
        }
        else if(height > width){
            if(width > 768){
                width = 768
                height = height * (768 / width)
            }
        }
        else{
            if(height > 768){
                height = 768
                width = width * (768 / height)
            }
        }

        const chunkSize = Math.ceil(width / 512) * Math.ceil(height / 512)
        encoded += chunkSize * 2
        encoded += 85

        return encoded
    }
    
}

export async function tokenizeNum(data:string) {
    const encoded = await encode(data)
    return encoded
}

/**
 * Removes the result `strongBan` keeps for a bias row that is removed or changed. A row with CBS
 * bans a different text in each chat, so its results cannot be found from the row.
 */
export function forgetStrongBan(text:string) {
    const data = unescapeBiasText(text)
    if(!hasCbsSyntax(data)){
        localStorage.removeItem('strongBan_' + data)
    }
}

export async function strongBan(data:string, bias:{[key:number]:number}) {

    const db = getDatabase()
    const modelInfo = getModelInfo(db.aiModel)
    const pluginTokenizer = pluginV2.providerOptions.get(db.currentPluginProvider)?.tokenizer
    const tokenizer = JSON.stringify([
        db.aiModel,
        db.customTokenizer,
        db.currentPluginProvider,
        db.googleClaudeTokenizing,
        modelInfo.tokenizer,
        pluginTokenizer,
    ])
    // Results of earlier versions hold a whole bias list and no tokenizer, so they are computed again.
    const kept = JSON.parse(localStorage.getItem('strongBan_' + data) ?? 'null')
    if(kept?.tokenizer === tokenizer && Array.isArray(kept.tokens)){
        for(const token of kept.tokens){
            bias[token] = -100
        }
        return bias
    }
    const tokens = new Set<number>()
    const ban = (token:number) => {
        bias[token] = -100
        tokens.add(token)
    }
    const keep = () => localStorage.setItem('strongBan_' + data, JSON.stringify({ tokenizer, tokens: [...tokens] }))
    let charAlt = [
        data,
        data.trim(),
        data.toLocaleUpperCase(),
        data.toLocaleLowerCase(),
        data[0].toLocaleUpperCase() + data.slice(1),
        data[0].toLocaleLowerCase() + data.slice(1),
    ]

    let banChars = " !\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~“”‘’«»「」…–―※"

    const runJavaScript = async () => {
        let unbanChars:number[] = []
        for(const char of banChars){
            unbanChars.push((await tokenizeNum(char))[0])
        }
        for(const char of banChars){
            const encoded = await tokenizeNum(char)
            if(encoded.length > 0 && !unbanChars.includes(encoded[0])){
                ban(encoded[0])
            }
            for(const alt of charAlt){
                const encoded = await tokenizeNum(alt + char)
                if(encoded.length > 0 && !unbanChars.includes(encoded[0])){
                    ban(encoded[0])
                }
                const encoded2 = await tokenizeNum(char + alt)
                if(encoded2.length > 0 && !unbanChars.includes(encoded2[0])){
                    ban(encoded2[0])
                }
            }
        }
    }

    let banCharacterCount = 0
    for(const _char of banChars){
        banCharacterCount++
    }
    const nativeBatchCandidate = {
        itemCount: banCharacterCount * (2 + charAlt.length * 2),
        aggregateInputBytes: () => {
            const encoder = new TextEncoder()
            let banCharacterBytes = 0
            for(const char of banChars){
                banCharacterBytes += encoder.encode(char).byteLength
            }
            const alternateBytes = charAlt.reduce(
                (total, alternate) => total + encoder.encode(alternate).byteLength,
                0,
            )
            return (
                2 * (charAlt.length + 1) * banCharacterBytes +
                2 * banCharacterCount * alternateBytes
            )
        },
        buildTexts: () => {
            const texts:string[] = []
            for(const char of banChars){
                texts.push(char)
            }
            for(const char of banChars){
                texts.push(char)
                for(const alt of charAlt){
                    texts.push(alt + char, char + alt)
                }
            }
            return texts
        },
    }

    const modelTokenizerId = modelInfo.tokenizer === LLMTokenizer.tiktokenCl100kBase
        ? 'cl100k_base'
        : modelInfo.tokenizer === LLMTokenizer.tiktokenO200Base
            ? 'o200k_base'
            : null
    let nativeIds:number[][]|null = null
    try {
        nativeIds = await tryNativeTokenizerIdsBatch(nativeBatchCandidate, {
            isTauri,
            aiModel: db.aiModel,
            customTokenizer: db.customTokenizer,
            modelTokenizerId,
            pluginTokenizer,
        })
    } catch {
        await runJavaScript()
        keep()
        return bias
    }

    if(nativeIds){
        let index = 0
        const unbanChars:number[] = []
        for(const _char of banChars){
            unbanChars.push(nativeIds[index++][0])
        }
        for(const _char of banChars){
            const encoded = nativeIds[index++]
            if(encoded.length > 0 && !unbanChars.includes(encoded[0])){
                ban(encoded[0])
            }
            for(const _alt of charAlt){
                const encodedWithPrefix = nativeIds[index++]
                if(encodedWithPrefix.length > 0 && !unbanChars.includes(encodedWithPrefix[0])){
                    ban(encodedWithPrefix[0])
                }
                const encodedWithSuffix = nativeIds[index++]
                if(encodedWithSuffix.length > 0 && !unbanChars.includes(encodedWithSuffix[0])){
                    ban(encodedWithSuffix[0])
                }
            }
        }
    }
    else {
        await runJavaScript()
    }
    keep()
    return bias
}

export async function getCharToken(char?:character|null, db?:Database){
    let persistant = 0
    let dynamic = 0

    if(!char){
        const c = getCurrentCharacter()
        char = c
    }


    const basicTokenize = async (data:string) => {
        data = data.replace(/{{char}}/g, char.name).replace(/<char>/g, char.name)
        return await tokenize(data, db)
    }

    persistant += await basicTokenize(char.desc)
    persistant += await basicTokenize(char.personality ?? '')
    persistant += await basicTokenize(char.scenario ?? '')
    for(const lore of char.globalLore){
        let cont = lore.content.split('\n').filter((line) => {
            if(line.startsWith('@@')){
                return false
            }
            if(line === ''){
                return false
            }
            return true
        }).join('\n')
        dynamic += await basicTokenize(cont)
    }

    return {persistant, dynamic}
}

export async function getChatToken(chat:Chat) {
    let persistant = 0

    const chatTokenizer = new ChatTokenizer(0, 'name')
    const chatf = chat.message.map((d) => {
        return {
            role: d.role === 'user' ? 'user' : 'assistant',
            content: d.data,
        } as OpenAIChat
    })
    for(const chat of chatf){
        persistant += await chatTokenizer.tokenizeChat(chat)
    }

    return persistant
}
