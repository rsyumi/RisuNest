import { normalizePocketFeatures } from '../drive/pocketRisuFeatures'
import { Packr, Unpackr, decode } from "msgpackr/index-no-eval";
import * as fflate from "fflate";
import { getDatabase, presetTemplate, type Database } from "./database.svelte";
import localforage from "localforage";
import { forageStorage } from "../globalApi.svelte";
import { isTauri } from "src/ts/platform"
import {
    writeFile,
    exists,
    mkdir,
    readFile,
} from "@tauri-apps/plugin-fs"
import { nativeDataPath } from "./nativePaths"
import { noRestoreLosses, RisuSaveDamagedError, type RestoreLosses } from "./restoreLosses"

const packr = new Packr({
    useRecords:false
});

const unpackr = new Unpackr({
    int64AsType: 'number',
    useRecords:false
})

const disableRemoteSaving = () => {
    try {
        const db = getDatabase()
        return !db.enableRemoteSaving
    } catch (error) {
        return true
    }
}
const checkedRemoteExistence = new Set<string>();
const magicHeader = new Uint8Array([0, 82, 73, 83, 85, 83, 65, 86, 69, 0, 7]);
const magicCompressedHeader = new Uint8Array([0, 82, 73, 83, 85, 83, 65, 86, 69, 0, 8]);
const magicStreamCompressedHeader = new Uint8Array([0, 82, 73, 83, 85, 83, 65, 86, 69, 0, 9]);
export const magicRisuSaveHeader = new TextEncoder().encode("RISUSAVE\0");

async function checkCompressionStreams(){
    if(!CompressionStream){
        const {makeCompressionStream} = await import('compression-streams-polyfill/ponyfill');
        //@ts-expect-error polyfill CompressionStream type is incompatible with globalThis.CompressionStream
        globalThis.CompressionStream = makeCompressionStream(TransformStream);
    }
    if(!DecompressionStream){
        const {makeDecompressionStream} = await import('compression-streams-polyfill/ponyfill');
        //@ts-expect-error polyfill DecompressionStream type is incompatible with globalThis.DecompressionStream
        globalThis.DecompressionStream = makeDecompressionStream(TransformStream);
    }
}

export function encodeRisuSaveLegacy(data:any, compression:'noCompression'|'compression' = 'noCompression'){
    let encoded:Uint8Array = packr.encode(data)
    if(compression === 'compression'){
        encoded = fflate.compressSync(encoded)
        const result = new Uint8Array(encoded.length + magicCompressedHeader.length);
        result.set(magicCompressedHeader, 0)
        result.set(encoded, magicCompressedHeader.length)
        return result
    }
    else{
        const result = new Uint8Array(encoded.length + magicHeader.length);
        result.set(magicHeader, 0)
        result.set(encoded, magicHeader.length)
        return result
    }
}

export async function encodeRisuSaveCompressionStream(data:any) {
    await checkCompressionStreams()
    let encoded:Uint8Array = packr.encode(data)
    const cs = new CompressionStream('gzip');
    const writer = cs.writable.getWriter();
    writer.write(encoded as any);
    writer.close();
    const buf = await new Response(cs.readable).arrayBuffer()
    const result = new Uint8Array(new Uint8Array(buf).length + magicStreamCompressedHeader.length);
    result.set(magicStreamCompressedHeader, 0)
    result.set(new Uint8Array(buf), magicStreamCompressedHeader.length)
    return result
}

export type toSaveType = {
    character: string[];
    chat: [string, string][];
    botPreset: boolean;
    modules: boolean;
    loadouts: boolean;
    plugins: boolean;
    pluginCustomStorage: boolean;
}

export enum RisuSaveType {
    CONFIG = 0,
    ROOT = 1,
    CHARACTER_WITH_CHAT = 2,
    CHAT = 3,
    BOTPRESET = 4,
    MODULES = 5,
    REMOTE = 6,
    CHARACTER_WITHOUT_CHAT = 7,
    ROOT_COMPONENT = 8,
    PLUGINS = 9,
    LOADOUTS = 10,
    PLUGIN_STORAGE = 11,
    PLUGIN_STORAGE_META = 12,
}

type EncodeBlockArg = {
    compression:boolean
    data:string
    type:RisuSaveType
    name:string
    cache?:boolean
    skipRemoteSaving?:boolean
}

export async function encodeRisuSaveBlock(arg: {
    compression: boolean
    data: string
    type: RisuSaveType
    name: string
}): Promise<Uint8Array> {
    let dataBuffer: Uint8Array
    if (arg.compression) {
        await checkCompressionStreams()
        const stream = new CompressionStream('gzip')
        const writer = stream.writable.getWriter()
        writer.write(new TextEncoder().encode(arg.data) as any)
        writer.close()
        dataBuffer = new Uint8Array(await new Response(stream.readable).arrayBuffer())
    } else {
        dataBuffer = new TextEncoder().encode(arg.data)
    }
    const nameBuffer = new TextEncoder().encode(arg.name)
    const lengthBuffer = new ArrayBuffer(4)
    new Uint32Array(lengthBuffer)[0] = dataBuffer.length
    const result = new Uint8Array(2 + 1 + nameBuffer.length + 4 + dataBuffer.length)
    result.set(new Uint8Array([arg.type, arg.compression ? 1 : 0]), 0)
    result.set(new Uint8Array([nameBuffer.length]), 2)
    result.set(nameBuffer, 3)
    result.set(new Uint8Array(lengthBuffer), 3 + nameBuffer.length)
    result.set(dataBuffer, 7 + nameBuffer.length)
    return result
}

type EncodeBlockOption = {
    remote: 'none'|'prefer'|'force'
}

const risuSaveCacheForage = localforage.createInstance({
    name: 'risuSaveCache'
});
export class RisuSaveEncoder {

    private blocks: { [key: string]: Uint8Array } = {};
    private compression: boolean = false;

    async init(data:Database,arg:{
        compression?: boolean,
        skipRemoteSavingOnCharacters?: boolean
    } = {}){
        const {
            compression = false,
            skipRemoteSavingOnCharacters = true
        } = arg;
        this.compression = compression;
        let obj:Record<any,any> = {}
        let keys = Object.keys(data)
        for(const key of keys){
            if(key !== 'characters' && key !== 'botPresets' && key !== 'modules'){
                obj[key] = data[key]
            }
        }
        this.blocks['root'] = await this.encodeBlock({
            compression,
            data: JSON.stringify(obj),
            type: RisuSaveType.ROOT,
            name: 'root'
        });
        this.blocks['preset'] = await this.encodeBlock({
            compression,
            data: JSON.stringify(data.botPresets),
            type: RisuSaveType.BOTPRESET,
            name: 'preset'
        });
        this.blocks['modules'] = await this.encodeBlock({
            compression,
            data: JSON.stringify(data.modules),
            type: RisuSaveType.MODULES,
            name: 'modules'
        });
        this.blocks['loadouts'] = await this.encodeBlock({
            compression,
            data: JSON.stringify(data.loadouts),
            type: RisuSaveType.LOADOUTS,
            name: 'loadouts'
        });
        this.blocks['plugins'] = await this.encodeBlock({
            compression,
            data: JSON.stringify(data.plugins),
            type: RisuSaveType.PLUGINS,
            name: 'plugins'
        });
        this.blocks['pluginStorage'] = await this.encodeBlock({
            compression,
            data: JSON.stringify(data.pluginCustomStorage),
            type: RisuSaveType.PLUGIN_STORAGE,
            name: 'pluginStorage'
        });
        for( const character of data.characters) {
            this.blocks[character.chaId] = await this.encodeBlock({
                compression,
                data: JSON.stringify(character),
                type: RisuSaveType.CHARACTER_WITH_CHAT,
                name: character.chaId,
                skipRemoteSaving: skipRemoteSavingOnCharacters
            }, {
                remote: 'prefer'
            });
        }
        this.blocks['config'] = await this.encodeBlock({
            compression,
            data: JSON.stringify({
                version: 1
            }),
            type: RisuSaveType.CONFIG,
            name: "config"
        })
    }

    async set(data:Database, toSave:toSaveType){
        let obj:Record<any,any> = {}
        let keys = Object.keys(data)
        for(const key of keys){
            if(
                key !== 'characters' && key !== 'botPresets' && key !== 'modules' &&
                key !== 'loadouts' && key !== 'plugins' && key !== 'pluginCustomStorage'
            ){
                obj[key] = data[key]
            }
        }

        const savedId = new Set<string>();
        for(const character of data.characters) {
            const index = toSave.character.indexOf(character.chaId);
            if (index !== -1) {
                this.blocks[character.chaId] = await this.encodeBlock({
                    compression: this.compression,
                    data: JSON.stringify(character),
                    type: RisuSaveType.CHARACTER_WITH_CHAT,
                    name: character.chaId
                }, {
                    remote: 'prefer'
                });
                savedId.add(character.chaId);
                toSave.character.splice(index, 1);
            }
            else if(!this.blocks[character.chaId]){
                this.blocks[character.chaId] = await this.encodeBlock({
                    compression: this.compression,
                    data: JSON.stringify(character),
                    type: RisuSaveType.CHARACTER_WITH_CHAT,
                    name: character.chaId
                }, {
                    remote: 'prefer'
                });
                savedId.add(character.chaId);
            }
        }
        if(toSave.character.length > 0){
            console.log(`Deleting character data: ${toSave.character.join(', ')}`);
            //probably deleted characters
            for(const chaId of toSave.character){
                if(!savedId.has(chaId)){
                    delete this.blocks[chaId];
                }
            }
        }

        if(toSave.botPreset){
            this.blocks['preset'] = await this.encodeBlock({
                compression: this.compression,
                data: JSON.stringify(data.botPresets),
                type: RisuSaveType.BOTPRESET,
                name: 'preset'
            });
        }
        if(toSave.modules){
            this.blocks['modules'] = await this.encodeBlock({
                compression: this.compression,
                data: JSON.stringify(data.modules),
                type: RisuSaveType.MODULES,
                name: 'modules'
            });
        }

        if(toSave.loadouts){
            this.blocks['loadouts'] = await this.encodeBlock({
                compression: this.compression,
                data: JSON.stringify(data.loadouts),
                type: RisuSaveType.LOADOUTS,
                name: 'loadouts'
            });
        }

        if(toSave.pluginCustomStorage){
            this.blocks['pluginStorage'] = await this.encodeBlock({
                compression: this.compression,
                data: JSON.stringify(data.pluginCustomStorage),
                type: RisuSaveType.PLUGIN_STORAGE,
                name: 'pluginStorage'
            });
        }

        if(toSave.plugins){
            this.blocks['plugins'] = await this.encodeBlock({
                compression: this.compression,
                data: JSON.stringify(data.plugins),
                type: RisuSaveType.PLUGINS,
                name: 'plugins'
            });
        }

        obj["__directory"] = Object.keys(this.blocks).filter(key => key !== 'root');
        this.blocks['root'] = await this.encodeBlock({
            compression: this.compression,
            data: JSON.stringify(obj),
            type: RisuSaveType.ROOT,
            name: 'root'
        });
    }

    encode(arg:{
        compression?: boolean
    } = {}){
        if(!this.blocks['config']){
            return null
        }
        let totalLength = 0
        for(const key in this.blocks){
            totalLength += this.blocks[key].length;
        }
        totalLength += magicRisuSaveHeader.length;
        const arrayBuf = new ArrayBuffer(totalLength);
        const view = new Uint8Array(arrayBuf);
        let offset = 0;
        view.set(magicRisuSaveHeader, offset);
        offset += magicRisuSaveHeader.length;
        for(const key in this.blocks){
            view.set(this.blocks[key], offset);
            offset += this.blocks[key].length;
        }
        console.log(Object.keys(this.blocks).length, 'blocks encoded');
        return arrayBuf;
    }

    async encodeBlock(arg:EncodeBlockArg, option:EncodeBlockOption = { remote: 'none' }){
        if(
            option.remote === 'force' ||
            (
                option.remote === 'prefer' &&
                isTauri
            ) &&
            !disableRemoteSaving()
        ){
            return await this.encodeRemoteBlock(arg);
        }
        return await this.encodeRawBlock(arg);
    }

    async encodeRawBlock(arg:EncodeBlockArg){
        const cacheBlock = arg.cache ?? true;
        const buf = await encodeRisuSaveBlock(arg)
        await risuSaveCacheForage.setItem(`risuSaveBlock_${arg.name}`, {
            type: arg.type,
            data: arg.data,
            name: arg.name,
        });
        return buf;
    }

    async encodeRemoteBlock(arg:EncodeBlockArg){
        console.log(`Encoding remote block: ${arg.name}`);
        const encoded = new TextEncoder().encode(arg.data);
        const fileName = `remotes/${arg.name}.local.bin`
        const nativeName = async () => await nativeDataPath('remotes', `${arg.name}.local.bin`)

        if(arg.skipRemoteSaving && checkedRemoteExistence.has(arg.name) === false){
            let fileExists = false;
            if(isTauri){
                fileExists = await exists(await nativeName());
            }
            else{
                const stored = await forageStorage.keys();
                if(stored.includes(fileName)){
                    fileExists = true;
                }
            }
            if(!fileExists){
                console.log(`Remote file ${fileName} does not exist, disabling skipRemoteSaving for this block.`);
                arg.skipRemoteSaving = false;
            }
            checkedRemoteExistence.add(arg.name);
        }

        if(!arg.skipRemoteSaving){
            if(isTauri){
                const directory = await nativeDataPath('remotes')
                if(!(await exists(directory))){
                    await mkdir(directory, { recursive: true });
                }
                await writeFile(await nativeName(), encoded!);
            }
            else{
                await forageStorage.setItem(fileName, encoded);
            }
        }
        return await this.encodeBlock({
            compression: false,
            data: JSON.stringify({
                v: 1,
                type: arg.type,
                name: arg.name,
            }),
            type: RisuSaveType.REMOTE,
            name: arg.name
        });
    }
}

const SPLIT_CHATS_KEY = '__risuSplitChats'

type ChatBlockPayload = {
    v: number
    chaId: string
    chatId: string
    chat: any
}

/** returns the recorded chat order of a split character, or null if the character holds its chats itself */
function getSplitChatIds(character:any):string[]|null{
    const chats = character?.chats
    if(!chats || typeof chats !== 'object' || Array.isArray(chats) || !(SPLIT_CHATS_KEY in chats)){
        return null
    }
    if(!Array.isArray(chats.ids)){
        return []
    }
    return chats.ids.filter((id:unknown) => typeof id === 'string')
}

function makeMissingChatPlaceholder(chatId:string){
    return {
        id: chatId,
        name: 'Chat (failed to load)',
        note: '',
        localLore: [],
        message: [{
            time: Date.now(),
            data: `[Chat data could not be loaded. Chat ID: ${chatId}. It may still be recoverable from a backup.]`,
            role: 'char'
        }]
    }
}

/** parts of the database with a block of their own, which is empty or null when the database has no such part */
const databasePartTypes = new Set<RisuSaveType>([
    RisuSaveType.BOTPRESET, RisuSaveType.MODULES, RisuSaveType.PLUGINS, RisuSaveType.LOADOUTS, RisuSaveType.PLUGIN_STORAGE,
])

/** blocks that hold one character or chat; losing any other block loses a whole part of the database */
const singleRecordTypes = new Set<RisuSaveType>([
    RisuSaveType.CHARACTER_WITH_CHAT, RisuSaveType.CHARACTER_WITHOUT_CHAT, RisuSaveType.CHAT,
])

/** parses a block that holds a list or an object, never anything else */
function parseBlock(content:string, shape:'list'|'object'){
    const value = JSON.parse(content)
    if(!value || typeof value !== 'object' || Array.isArray(value) !== (shape === 'list')){
        throw new RisuSaveDamagedError(`A RisuSave block does not hold the ${shape} it is for`)
    }
    return value
}

export type RisuSaveDecodeOptions = {
    /** receives the counts of what the decoded database leaves out */
    losses?: RestoreLosses
    /** leaves out and counts a damaged character or chat instead of rejecting the save */
    skipDamaged?: boolean
}

export class RisuSaveDecoder {
    private blocks: {
        name: string;
        type: RisuSaveType;
        compression: boolean;
        content: string;
    }[] = []
    async decode(data: Uint8Array, { losses = noRestoreLosses(), skipDamaged = false }: RisuSaveDecodeOptions = {}): Promise<Database> {
        console.log('Decoding RisuSave data');
        let offset = magicRisuSaveHeader.length;
        //@ts-expect-error Database has required fields, but we initialize empty and populate incrementally during decode
        let db:Database = {}
        const loadedBlocks = new Set<string>();
        /** names of the blocks the save holds, readable or not */
        const heldBlocks = new Set<string>();
        /** names of the blocks the save refers to without a usable block */
        const absentBlocks = new Set<string>();
        /** names of the damaged characters that were left out */
        const damagedCharacters = new Set<string>();
        /** counts a damaged character or chat where that is allowed, and rejects the save otherwise */
        const leaveOutDamaged = (type: RisuSaveType, name: string) => {
            if(!skipDamaged || !singleRecordTypes.has(type)){
                throw new RisuSaveDamagedError(`A RisuSave block of type ${type} cannot be read`);
            }
            if(type !== RisuSaveType.CHAT){
                damagedCharacters.add(name);
            }
            losses.damaged += 1;
        }
        while (offset < data.length) {
            let type: RisuSaveType, name = '';
            try {
                type = data[offset];
                const compression = data[offset + 1] === 1;
                offset += 2;

                const nameLength = data[offset];
                offset += 1;
                name = new TextDecoder().decode(data.subarray(offset, offset + nameLength));
                offset += nameLength;

                const newArrayBuf = new ArrayBuffer(4);
                const lengthSubUint8Buf = data.slice(offset, offset + 4);
                new Uint8Array(newArrayBuf).set(lengthSubUint8Buf);
                const length = new Uint32Array(newArrayBuf)[0];
                offset += 4;
                heldBlocks.add(name);

                let blockData = data.subarray(offset, offset + length);
                offset += length;
                //a header cut short leaves NaN here, and nothing tells what followed
                if (!(offset <= data.length)) {
                    throw new RisuSaveDamagedError('The RisuSave data ends inside a block');
                }

                if (compression) {
                    //decode using DecompressionStream
                    await checkCompressionStreams();
                    const cs = new DecompressionStream('gzip');
                    const writer = cs.writable.getWriter();
                    //reading the result reports the same failure
                    writer.write(blockData as any).catch(() => {});
                    writer.close().catch(() => {});
                    const buf = await new Response(cs.readable).arrayBuffer();
                    blockData = new Uint8Array(buf);
                }

                loadedBlocks.add(name);
                this.blocks.push({
                    name,
                    type,
                    compression,
                    content: new TextDecoder().decode(blockData)
                })   
            } catch (error) {
                if (error instanceof RisuSaveDamagedError) throw error;
                leaveOutDamaged(type, name);
                continue
            }
        }
        console.log('blocks',this.blocks)
        let directory: string[] = []
        let rootRead = false
        /** characters saved with CHARACTER_WITHOUT_CHAT + CHAT blocks, in block order */
        const splitCharacters: { character: any, chatIds: string[] }[] = []
        const chatRecords: ChatBlockPayload[] = []
        for(let i = 0; i < this.blocks.length; i++){
            const key = i;
            if(databasePartTypes.has(this.blocks[key].type) && ['', 'null'].includes(this.blocks[key].content.trim())){
                continue
            }
            try {
                switch(this.blocks[key].type){
                    case RisuSaveType.ROOT:{
                        const rootData = parseBlock(this.blocks[key].content, 'object');
                        rootRead = true;
                        for(const rootKey in rootData){
                            if(!db[rootKey] && !rootKey.startsWith('__')){
                                db[rootKey] = rootData[rootKey];
                            }
                            if(rootKey === '__directory'){
                                directory = rootData[rootKey];
                                console.log('RisuSave directory:', directory);
                                for(const dirKey of directory){
                                    if(!loadedBlocks.has(dirKey)){
                                        try {
                                            console.log(`Loading directory block ${dirKey} from cache`);
                                            const dirData:{
                                                type:RisuSaveType
                                                data:string
                                                name:string
                                            } = await risuSaveCacheForage.getItem(`risuSaveBlock_${dirKey}`) as any;

                                            if(dirData){
                                                this.blocks.push({
                                                    name: dirData.name,
                                                    type: dirData.type,
                                                    compression: false,
                                                    content: dirData.data
                                                });
                                                loadedBlocks.add(dirKey);
                                            }
                                            else{
                                                absentBlocks.add(dirKey);
                                            }
                                        } catch (error) {
                                            console.error(`Error loading directory block ${dirKey}:`, error);
                                            absentBlocks.add(dirKey);
                                        }
                                    }
                                }
                            }
                        }
                        break;
                    }
                    case RisuSaveType.CHARACTER_WITH_CHAT:
                    case RisuSaveType.CHARACTER_WITHOUT_CHAT:{
                        db.characters ??= [];
                        const character = parseBlock(this.blocks[key].content, 'object');
                        //a CHARACTER_WITHOUT_CHAT block with a chats array is a legacy full character
                        const chatIds = this.blocks[key].type === RisuSaveType.CHARACTER_WITHOUT_CHAT ? getSplitChatIds(character) : null;
                        if(chatIds){
                            //chats are attached after all blocks are read
                            character.chats = [];
                            splitCharacters.push({ character, chatIds });
                        }
                        db.characters.push(character);
                        break
                    }
                    case RisuSaveType.CHAT:{
                        const payload:ChatBlockPayload = JSON.parse(this.blocks[key].content);
                        if(
                            !payload || typeof payload.chaId !== 'string' || typeof payload.chatId !== 'string' ||
                            !payload.chat || typeof payload.chat !== 'object' || Array.isArray(payload.chat)
                        ){
                            console.warn(`Invalid chat block ${this.blocks[key].name}, ignoring.`);
                            losses.data += 1;
                            break;
                        }
                        chatRecords.push(payload);
                        break;
                    }
                    case RisuSaveType.BOTPRESET:{
                        db.botPresets = parseBlock(this.blocks[key].content, 'list');
                        break;
                    }
                    case RisuSaveType.MODULES:{
                        db.modules = parseBlock(this.blocks[key].content, 'list');
                        break;
                    }
                    case RisuSaveType.CONFIG:{
                        //ignore for now
                        break;
                    }
                    case RisuSaveType.PLUGINS:{
                        db.plugins = parseBlock(this.blocks[key].content, 'list');
                        break;
                    }
                    case RisuSaveType.LOADOUTS:{
                        db.loadouts = parseBlock(this.blocks[key].content, 'list');
                        break;
                    }
                    case RisuSaveType.PLUGIN_STORAGE:{
                        db.pluginCustomStorage = parseBlock(this.blocks[key].content, 'object');
                        break;
                    }
                    case RisuSaveType.PLUGIN_STORAGE_META:{
                        // Upstream SaveKV shares type 12 under `kv:<namespace>` names; it is not restored.
                        const name = this.blocks[key].name;
                        if(name.startsWith('kv:')){
                            console.warn('Skipped unsupported RisuSave data block', name);
                        }
                        if(name !== 'pluginStorageMeta'){
                            losses.data += 1;
                            break;
                        }
                        const meta = parseBlock(this.blocks[key].content, 'object');
                        if(Object.keys(meta).length > 0){
                            db.pluginStorageMeta = meta;
                        }
                        break;
                    }
                    case RisuSaveType.REMOTE:{
                        const remoteInfo:{
                            v:number
                            type:RisuSaveType
                            name:string
                        } = JSON.parse(this.blocks[key].content);
                        const fileName = `remotes/${remoteInfo.name}.local.bin`
                        let remoteData:Uint8Array|null = null
                        if(isTauri){
                            try {
                                const native = await nativeDataPath('remotes', `${remoteInfo.name}.local.bin`)
                                if(await exists(native)){
                                    remoteData = await readFile(native);
                                }
                            } catch (error) {
                                console.error(`Error reading remote file ${fileName} in Tauri:`, error);
                            }
                        }
                        else{
                            try {
                                const stored = await forageStorage.getItem(fileName);
                                if(stored){
                                    remoteData = stored as Uint8Array;
                                }
                            } catch (error) {
                                console.error(`Error reading remote file ${fileName}:`, error);
                            }
                        }

                        if(!remoteData){
                            console.warn(`Remote file ${fileName} not found.`);
                            losses.remote += 1;
                            break;
                        }
                        const decoded = new TextDecoder().decode(remoteData)

                        //add to blocks for further processing
                        this.blocks.push({
                            name: remoteInfo.name,
                            type: remoteInfo.type,
                            compression: false,
                            content: decoded
                        });
                        break;
                    }
                    case RisuSaveType.ROOT_COMPONENT:{
                        const componentData:{
                            data:any
                            key:string
                        } = JSON.parse(this.blocks[key].content);
                        db[componentData.key] = componentData.data;
                        break;
                    }
                    default:{
                        console.warn(`Not Implemented RisuSaveType: ${this.blocks[key].type} for ${this.blocks[key].name}`);
                        losses.data += 1;
                    }
                }   
            } catch (error) {
                console.error(`Error processing block ${this.blocks[key].name}:`, error);
                leaveOutDamaged(this.blocks[key].type, this.blocks[key].name);
            }
        }
        if(!rootRead){
            throw new RisuSaveDamagedError('The RisuSave data has no root block');
        }
        db.characters ??= [];
        const chatLosses = attachSplitChats(db, splitCharacters, chatRecords)
        for(const { chaId } of chatLosses.leftOver){
            losses[damagedCharacters.has(chaId) ? 'damaged' : 'data'] += 1
        }
        for(const name of chatLosses.absentBlocks){
            absentBlocks.add(name)
        }
        losses.missing += [...absentBlocks].filter((name) => !heldBlocks.has(name)).length
        //to fix botpreset bugs
        if(!Array.isArray(db.botPresets) || db.botPresets.length === 0){
            db.botPresets = [presetTemplate]
            db.botPresetsId = 0
        }

        return db
    }
}

/**
 * Attaches decoded CHAT blocks to their split characters, in the recorded order.
 * Missing chats become placeholders, unlisted chats of an existing character are appended,
 * chats of a character that does not exist are dropped.
 * Returns the chats that found no place and the block names of the missing ones.
 */
function attachSplitChats(db:Database, splitCharacters:{ character: any, chatIds: string[] }[], chatRecords:ChatBlockPayload[]){
    const losses = { leftOver: [] as ChatBlockPayload[], absentBlocks: [] as string[] }
    if(splitCharacters.length === 0 && chatRecords.length === 0){
        return losses
    }
    const recordsByCharacter = new Map<string, ChatBlockPayload[]>()
    for(const record of chatRecords){
        if(!recordsByCharacter.has(record.chaId)){
            recordsByCharacter.set(record.chaId, [])
        }
        recordsByCharacter.get(record.chaId).push(record)
    }
    const used = new Set<ChatBlockPayload>()
    const takeChat = (record:ChatBlockPayload) => {
        if(used.has(record)){
            //only possible with duplicated chaIds; give each character its own copy
            return JSON.parse(JSON.stringify(record.chat))
        }
        used.add(record)
        return record.chat
    }

    for(const { character, chatIds } of splitCharacters){
        const records = recordsByCharacter.get(character.chaId) ?? []
        const takenHere = new Set<ChatBlockPayload>()
        const chats:any[] = []
        for(const chatId of chatIds){
            const record = records.find((r) => r.chatId === chatId && !takenHere.has(r))
            if(record){
                takenHere.add(record)
                const chat = takeChat(record)
                chat.id ??= chatId
                chats.push(chat)
            }
            else{
                console.error(`Chat block ${chatId} of character ${character.chaId} is missing, inserting a placeholder.`)
                chats.push(makeMissingChatPlaceholder(chatId))
                losses.absentBlocks.push(`chat-${character.chaId}-${chatId}`)
            }
        }
        character.chats = chats
    }

    //chat blocks that are not in the order list of their character
    for(const record of chatRecords){
        if(used.has(record)){
            continue
        }
        const parent = (db.characters ?? []).find((c) => c?.chaId === record.chaId)
        if(!parent){
            console.warn(`Discarding chat ${record.chatId}: character ${record.chaId} does not exist.`)
            losses.leftOver.push(record)
            continue
        }
        if(!Array.isArray(parent.chats)){
            parent.chats = []
        }
        if(parent.chats.some((c) => c?.id === record.chatId)){
            //a legacy character already holding this chat
            losses.leftOver.push(record)
            continue
        }
        console.warn(`Recovering chat ${record.chatId} of character ${record.chaId} that is not in its chat list.`)
        used.add(record)
        record.chat.id ??= record.chatId
        parent.chats.push(record.chat)
    }

    for(const { character } of splitCharacters){
        const page = character.chatPage
        if(character.chats.length > 0 && !(Number.isInteger(page) && page >= 0 && page < character.chats.length)){
            character.chatPage = 0
        }
    }
    return losses
}

// msgpackr appends up to 100 characters of the decoded data to this message.
const MSGPACK_TRAILING_DATA_ERROR = 'Data read, but end of buffer not reached'

/** Every RisuSave RisuNest writes carries its plugin metadata block ahead of the characters. */
function writtenByRisuNest(data: Uint8Array): boolean {
    if (checkHeader(data) !== 'risusave') return false
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
    let offset = magicRisuSaveHeader.length
    while (offset + 3 <= data.length) {
        const type = data[offset]
        const nameEnd = offset + 3 + data[offset + 2]
        if (nameEnd + 4 > data.length) return false
        if (type === RisuSaveType.CHARACTER_WITH_CHAT || type === RisuSaveType.CHARACTER_WITHOUT_CHAT) return false
        if (type === RisuSaveType.PLUGIN_STORAGE_META
            && new TextDecoder().decode(data.subarray(offset + 3, nameEnd)) === 'pluginStorageMeta') return true
        offset = nameEnd + 4 + view.getUint32(nameEnd, true)
    }
    return false
}

/** Rejects a save with a damaged block, a character or chat excepted when `skipDamaged` is set; `losses` counts what is left out. */
export async function decodeRisuSave(data: Uint8Array, options?: RisuSaveDecodeOptions) {
    try {
        const risuNestSave = writtenByRisuNest(data)
        return normalizePocketFeatures(await decodeRisuSaveRaw(data, options), { risuNestSave })
    } catch (error) {
        // Callers show and log this message, so it never carries decoded save content.
        if (error instanceof Error && error.message.startsWith(MSGPACK_TRAILING_DATA_ERROR)) throw new Error(MSGPACK_TRAILING_DATA_ERROR)
        throw error
    }
}

async function decodeRisuSaveRaw(data: Uint8Array, options?: RisuSaveDecodeOptions) {
    try {
        const header = checkHeader(data)
        switch(header){
            case "compressed":
                data = data.slice(magicCompressedHeader.length)
                return decode(fflate.decompressSync(data))
            case "raw":
                data = data.slice(magicHeader.length)
                return unpackr.decode(data)
            case "stream":{
                await checkCompressionStreams()
                data = data.slice(magicStreamCompressedHeader.length)
                const cs = new DecompressionStream('gzip');
                const writer = cs.writable.getWriter();
                writer.write(data as any);
                writer.close();
                const buf = await new Response(cs.readable).arrayBuffer()
                return unpackr.decode(new Uint8Array(buf))
            }
            case "risusave":{
                const decoder = new RisuSaveDecoder();
                return await decoder.decode(data, options);
            }
        }
        return unpackr.decode(data)
    }
    catch (error) {
        console.error('Error decoding RisuSave data:', error);
        if (error instanceof RisuSaveDamagedError) throw error
        try {
            console.log('risudecode')
            const risuSaveHeader = new Uint8Array(Buffer.from("\u0000\u0000RISU",'utf-8'))
            const realData = data.subarray(risuSaveHeader.length)
            const dec = unpackr.decode(realData)
            return dec   
        } catch (error) {
            const buf = Buffer.from(fflate.decompressSync(Buffer.from(data)))
            try {
                return JSON.parse(buf.toString('utf-8'))                            
            } catch (error) {
                return unpackr.decode(buf)
            }
        }
    }
}

function checkHeader(data: Uint8Array) {

    let header:'none'|'compressed'|'raw'|'stream'|'risusave' = 'raw'

    if (data.length < magicHeader.length) {
      return false;
    }
  
    for (let i = 0; i < magicHeader.length; i++) {
      if (data[i] !== magicHeader[i]) {
        header = 'none'
        break
      }
    }

    if(header === 'none'){
        header = 'compressed'
        for (let i = 0; i < magicCompressedHeader.length; i++) {
            if (data[i] !== magicCompressedHeader[i]) {
                header = 'none'
                break
            }
        }
    }

    if(header === 'none'){
        header = 'stream'
        for (let i = 0; i < magicStreamCompressedHeader.length; i++) {
            if (data[i] !== magicStreamCompressedHeader[i]) {
                header = 'none'
                break
            }
        }
    }

    if(header === 'none'){
        header = 'risusave'
        for (let i = 0; i < magicRisuSaveHeader.length; i++) {
            if (data[i] !== magicRisuSaveHeader[i]) {
                header = 'none'
                break
            }
        }
    }

    // All bytes matched
    return header;
  }
