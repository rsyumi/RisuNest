import type { OutputPluginDispatch } from "../request/request";
import { approveLocalMCP, forgetLocalMCPApproval } from './stdioApproval';
import { getCurrentChat, getDatabase } from "src/ts/storage/database.svelte";
import { MCPClient, MCPLoginRequiredError, type JsonRPC, type MCPTool, type RPCToolCallContent } from "./mcplib";
import { alertStore, DBState } from "src/ts/stores.svelte";
import { getModuleMcps } from "../modules";
import { alertError, alertInput, alertNormal, alertToast } from "src/ts/alert";
import { language } from 'src/lang';
import { get } from 'svelte/store';
import { v4 } from "uuid";
import type { MCPClientLike } from "./internalmcp";
import { isTauriDesktop } from "src/ts/platform"
import { sleep } from "src/ts/util";
import { registeredCustomPluginMCPs } from "./pluginmcp";
import { spawnMCPProcess, writeMCPMessage } from "./stdio";

export type MCPToolWithURL = MCPTool & {
    mcpURL: string;
};

export const MCPs:Record<string,MCPClient|MCPClientLike> = {};
export const callOnlyMCPs:Record<string,MCPClient|MCPClientLike> = {};
const callOnlyMCPUrls = [
    'internal:risuai',
]

// While a server is down it holds one message up for at most this long, and later messages do not wait for it at all.
const CONNECTION_LIMIT_MS = 10_000;
const FIRST_RETRY_MS = 30_000;
const LAST_RETRY_MS = 600_000;
const failures = new Map<string, { retryAt: number, pause: number, error: unknown }>();
/** The tool names each server listed last, to tell a lost tool from one that never existed. */
const listedTools = new Map<string, string[]>();
/** The servers whose loss was shown and that have not worked since. */
const announcedOutages = new Set<string>();

function recentFailure(mcp:string) {
    const failure = failures.get(mcp);
    return failure && Date.now() < failure.retryAt ? failure : undefined;
}

function rememberFailure(mcp:string, error:unknown, retryLater = true) {
    const previous = failures.get(mcp);
    const pause = !retryLater ? 0 : previous ? Math.min(previous.pause * 2, LAST_RETRY_MS) : FIRST_RETRY_MS;
    failures.set(mcp, { retryAt: Date.now() + pause, pause, error });
}

async function withinLimit<T>(work: T|Promise<T>, expired: () => void): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    try {
        return await Promise.race([work, new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                reject(new Error('MCP server did not answer in time'));
                expired();
            }, CONNECTION_LIMIT_MS);
        })]);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Connects the MCP servers of the enabled modules. A server that cannot be reached is left out, so that it does not
 * stop a message. Only `person`, a user looking at the servers, and a server in `additionalMCPs`, which the user is
 * adding, may open a login, wait without a limit and report a local server that does not start.
 */
export async function initializeMCPs(additionalMCPs?:string[], person = false) {
    for (const clients of [MCPs, callOnlyMCPs]) {
        for (const key of Object.keys(clients)) {
            if (key.startsWith('plugin:') && clients[key] !== registeredCustomPluginMCPs.get(key)) {
                delete clients[key];
            }
        }
    }
    const db = getDatabase()
    const mcpUrls = getModuleMcps()
    if(additionalMCPs && additionalMCPs.length > 0) {
        for(const mcp of additionalMCPs) {
            if(!mcpUrls.includes(mcp)) {
                mcpUrls.push(mcp);
            }
        }
    }
    const callOnlyMCPUrlsThatIsNotInDefault:string[] = [];
    for(const mcp of callOnlyMCPUrls) {
        if(!mcpUrls.includes(mcp)) {
            mcpUrls.push(mcp);
            callOnlyMCPUrlsThatIsNotInDefault.push(mcp);
        }
    }
    for(const mcp of mcpUrls) {
        const asked = person || !!additionalMCPs?.includes(mcp);
        if(asked) {
            failures.delete(mcp);
            const client = MCPs[mcp];
            if(client instanceof MCPClient && !client.initialized) {
                client.destroy();
                delete MCPs[mcp];
            }
        }
        if(!MCPs[mcp] && !recentFailure(mcp)) {

            let mcpUrl = mcp;

            if(mcp.startsWith('internal:')) {
                switch(mcp) {
                    case 'internal:fs':{
                        const { FileSystemClient } = await import('./filesystemclient');
                        MCPs[mcp] = new FileSystemClient();
                        break;
                    }
                    case 'internal:risuai':{
                        const { RisuAccessClient } = await import('./risuaccess');
                        MCPs[mcp] = new RisuAccessClient();
                        break;
                    }
                    case 'internal:aiaccess':{
                        const { AIAccessClient } = await import('./aiaccess');
                        MCPs[mcp] = new AIAccessClient();
                        break;
                    }
                    case 'internal:googlesearch': {
                        const { GoogleSearchClient } = await import('./googlesearchclient');
                        MCPs[mcp] = new GoogleSearchClient();
                        break;
                    }
                    case 'internal:graphmem':{
                        const { GraphMemClient } = await import('./graphmem');
                        MCPs[mcp] = new GraphMemClient();
                        break;
                    }
                    case 'internal:dice':{
                        const { DiceClient } = await import('./dice');
                        MCPs[mcp] = new DiceClient();
                        break;
                    }
                }

                await MCPs[mcp].checkHandshake();
                continue;
            }

            if(mcp.startsWith('plugin:')){
                const customMCP = registeredCustomPluginMCPs.get(mcp);
                if(customMCP){
                    MCPs[mcp] = customMCP;
                    await MCPs[mcp].checkHandshake();
                    continue;
                }
                continue;
            }
            if(mcp.startsWith('stdio:')){
                const MCPJSON = mcp.slice('stdio:'.length);
                let stopProcess: (() => void) | undefined;
                try {
                    const MCPData = JSON.parse(MCPJSON);
                    if(MCPData.url) {
                        mcpUrl = MCPData.url;
                    }
                    else if(MCPData.command && MCPData.args) {
                        const command = MCPData.command as string;
                        const args: string[] = Array.isArray(MCPData.args) ? MCPData.args : [MCPData.args];
                        const env: Record<string, string> = MCPData.env || {};

                        if(!isTauriDesktop){
                            throw new Error(language.mcpDesktopOnly);
                        }

                        if (!await approveLocalMCP(MCPData)) continue;

                        const { Command } = await import('@tauri-apps/plugin-shell');
                        const listeners = new Set<(message: JsonRPC) => void | Promise<void>>();
                        const cmd = Command.create(command, args, {
                            env: env
                        })
                        let gotPong = false;
                        let pingIds: string[] = [];
                        cmd.stdout.on('data', ((line) => {
                            console.log('MCP JSON:', line);
                            try {
                                const data = JSON.parse(line);
                                if(pingIds.includes(data.id)){
                                    gotPong = true
                                    return
                                }
                                for(const listener of listeners) {
                                    listener(data);
                                }
                            } catch (error) {
                                console.error('Failed to parse MCP JSON:', error);
                            }
                        }))
                        const stopped = new AbortController();
                        const client = new MCPClient(mcp);
                        cmd.on('close', () => {
                            stopped.abort();
                            if (MCPs[mcp] === client) delete MCPs[mcp];
                        });
                        const child = await spawnMCPProcess(command, () => cmd.spawn());
                        stopProcess = () => {
                            stopped.abort();
                            void Promise.resolve(child.kill()).catch((error) => console.error('Failed to stop the local MCP:', error));
                        };

                        client.customTransport = {
                            signal: stopped.signal,
                            send: async (data) => {
                                console.log('Sending data to MCP:', data);
                                await writeMCPMessage(child, data)
                            },
                            addListener: (callback) => {
                                listeners.add(callback);
                            },
                            removeListener: (callback) => {
                                listeners.delete(callback);
                            },
                        }

                        client.onDestroy = () => {
                            stopProcess?.();
                            for(const listener of listeners) {
                                client.customTransport?.removeListener(listener);
                            }
                        }

                        //ping-pong before handshake, ensure MCP is ready
                        for(let i=0;i<10;i++){
                            const pingId = v4();
                            pingIds.push(pingId);
                            console.log('Sending ping to MCP:', pingId);
                            await writeMCPMessage(child, {
                                jsonrpc: "2.0",
                                id: pingId,
                                method: "ping"
                            })
                            await sleep(1000)
                            if(gotPong || stopped.signal.aborted){
                                break;
                            }
                        }

                        if(!gotPong){
                            throw new Error('MCP did not respond');
                        }

                        if(asked) await client.checkHandshake();
                        else await withinLimit(client.checkHandshake(), () => {});
                        MCPs[mcp] = client;
                        continue
                    }
                    else {
                        throw new Error('MCP JSON does not contain a valid URL');
                    }
                }                   
                catch (error) {
                    stopProcess?.();
                    const failure = new Error(`Failed to initialize stdio MCP: ${error}`, { cause: error });
                    if(asked) throw failure;
                    console.error(failure);
                    rememberFailure(mcp, failure);
                    continue;
                }
            }

            const registerRefresh:typeof MCPClient.prototype.registerRefreshToken = (arg) => {
                DBState.db.authRefreshes = [
                    ...DBState.db.authRefreshes.filter(refresh => refresh.url !== mcp),
                    { url: mcp, ...arg },
                ]
            }

            const getRefresh:typeof MCPClient.prototype.getRefreshToken = async () => {
                return DBState.db.authRefreshes.findLast(refresh => refresh.url === mcp);
            }

            try {
                
                if(
                    !mcpUrl.startsWith('https://') &&
                    !mcpUrl.startsWith('http://')
                ){
                    throw new Error('Invalid MCP URL');
                }
                    
                const mcpClient = new MCPClient(mcpUrl);
                mcpClient.registerRefreshToken = registerRefresh;
                mcpClient.getRefreshToken = getRefresh;
                mcpClient.mayLogin = asked;
                if(asked) await mcpClient.checkHandshake()
                else await withinLimit(mcpClient.checkHandshake(), () => mcpClient.destroy())
                mcpClient.mayLogin = false;
                MCPs[mcp] = mcpClient;
            } catch (error) {
                console.error(`MCP: Failed to initialize MCP at ${mcp}:`, error);
                rememberFailure(mcp, error);
            }
        }
    }

    for(const key of Object.keys(MCPs)) {
        if(!mcpUrls.includes(key)) {
            MCPs[key].destroy()
            delete MCPs[key];
        }
    }
    for(const key of failures.keys()) {
        if(!mcpUrls.includes(key)) failures.delete(key);
    }

    for(const mcp of callOnlyMCPUrlsThatIsNotInDefault) {
        if(MCPs[mcp]) {
            callOnlyMCPs[mcp] = MCPs[mcp];
            delete MCPs[mcp];
        }
    }
}

/** Tells once per outage which enabled servers a message goes without. */
function announceOutages() {
    const { type } = get(alertStore);
    // A toast would take the place of a running task's progress, so a later message tells it.
    if(type === 'wait' || type === 'progress') return;
    const notices:string[] = [];
    for(const mcp of new Set(getModuleMcps())) {
        const failure = failures.get(mcp);
        if(!failure || announcedOutages.has(mcp)) continue;
        announcedOutages.add(mcp);
        const name = getDatabase().modules.find(module => module.mcp?.url === mcp)?.name || 'MCP';
        notices.push(failure.error instanceof MCPLoginRequiredError
            ? language.mcpLoginRequired(name)
            : language.mcpToolsUnavailable(name));
    }
    if(notices.length > 0) alertToast(notices.join(' '));
}

/** The tools of one client, or none while its server cannot be reached. */
async function reachableTools(key:string, client:MCPClient|MCPClientLike, dispatch?: OutputPluginDispatch):Promise<MCPTool[]> {
    if(recentFailure(key)) return [];
    try {
        const tools = await (client instanceof MCPClient
            ? withinLimit(client.getToolList(), () => { if(!client.initialized) client.destroy() })
            : client.getToolList(dispatch));
        dispatch?.signal.throwIfAborted();
        failures.delete(key);
        announcedOutages.delete(key);
        listedTools.set(key, tools.map(tool => tool.name));
        return tools;
    } catch (error) {
        dispatch?.signal.throwIfAborted();
        console.error(`MCP: Failed to list the tools of ${key}:`, error);
        rememberFailure(key, error, client instanceof MCPClient);
        return [];
    }
}

export async function getMCPTools(additionalMCPs?:string[], dispatch?: OutputPluginDispatch) {
    dispatch?.signal.throwIfAborted();
    await initializeMCPs(additionalMCPs);
    dispatch?.signal.throwIfAborted();
    const tools:MCPToolWithURL[] = [];
    for(const key of Object.keys(MCPs)) {
        const list = await reachableTools(key, MCPs[key], dispatch);
        const t = list.map(tool => {
            return {
                ...tool,
                mcpURL: key
            }
        })

        tools.push(...t);
    }
    return tools;
}

export async function getMCPMeta(additionalMCPs?:string[]) {
    await initializeMCPs(additionalMCPs);
    const meta:Record<string, typeof MCPClient.prototype.serverInfo> = {};
    for(const key of Object.keys(MCPs)) {
        meta[key] = MCPs[key].serverInfo
    }
    return meta;
}

export async function callMCPTool(methodName:string, args:any, dispatch?: OutputPluginDispatch):Promise<RPCToolCallContent[]> {
    dispatch?.signal.throwIfAborted();
    await initializeMCPs();
    dispatch?.signal.throwIfAborted();
    const combinedMCPs = {...MCPs, ...callOnlyMCPs};
    for(const key of Object.keys(combinedMCPs)) {
        const tools = await reachableTools(key, combinedMCPs[key], dispatch);
        const tool = tools.find(t => t.name === methodName);
        if(tool) {
            return await combinedMCPs[key].callTool(methodName, args, dispatch);
        }
    }
    for(const [key, { error }] of failures) {
        if(!listedTools.get(key)?.includes(methodName)) continue;
        return [{
            type: 'text',
            text: `Error calling ${methodName}: ${error}`
        }]
    }
    return  [{
        type: 'text',
        text: `Tool ${methodName} not found on any MCP`
    }]
}

//Currently just a wrapper for getMCPTools, but can be extended later for more than MCPs
export async function getTools(dispatch?: OutputPluginDispatch){
    const tools = await getMCPTools(undefined, dispatch);
    announceOutages();
    return tools;
}

//Currently just a wrapper for callMCPTool, but can be extended later for more than MCPs
export async function callTool(methodName:string, args:any, dispatch?: OutputPluginDispatch) {
    return await callMCPTool(methodName, args, dispatch);
}

export async function importMCPModule(){
    const x = await alertInput('Please enter the URL of the MCP module to import:', [
        ['internal:aiaccess', 'LLM Call Client (internal:aiaccess)'],
        ['internal:risuai', 'Risu Access Client (internal:risuai)'],
        ['internal:fs', 'File System Client (internal:fs)'],
        ['internal:googlesearch', 'Google Search Client (internal:googlesearch)'],
        ['internal:dice', 'Dice Tool Client (internal:dice)'],
        ['internal:graphmem', 'Graph Memory Client (internal:graphmem)'],
        ['https://mcp.paypal.com/sse', 'PayPal MCP (https://mcp.paypal.com/sse)'],
        ['https://mcp.linear.app/sse', 'Linear MCP (https://mcp.linear.app/sse)'],
        ['https://rag-mcp-2.whatsmcp.workers.dev/sse', 'OneContext MCP (https://rag-mcp-2.whatsmcp.workers.dev/sse)'],
        ['https://browser.mcp.cloudflare.com/sse', 'Cloudflare Browser MCP (https://browser.mcp.cloudflare.com/sse)'],
        ['https://mcp.deepwiki.com/mcp', 'DeepWiki MCP (https://mcp.deepwiki.com/mcp)'],
    ])

    if(
        !x.startsWith('http://localhost') &&
        !x.startsWith('http://127') &&
        !x.startsWith('https:') &&
        !x.startsWith('internal:') &&
        !x.startsWith('stdio:') &&
        !x.startsWith('plugin:')
    ){
        alertError('Invalid URL');
        return;
    }
    let registered = false
    try {
        if (x.startsWith('stdio:')) {
            const config = JSON.parse(x.slice('stdio:'.length));
            if (!config.url && config.command && config.args) {
                if (!isTauriDesktop) {
                    throw new Error(language.mcpDesktopOnly);
                }
                const confirmed = await approveLocalMCP(config);
                if (!confirmed) return;
            }
        }
        const metas = (await getMCPMeta([x]))
        console.log(metas)
        const meta = metas[x];
        if(!meta) {
            alertError('MCP module not found or invalid URL');
            return;
        }
        const db = getDatabase();
        db.modules.push({
            name: meta.serverInfo.name,
            description: "MCP from " + x,
            mcp: {
                url: x
            },
            id: v4(),
            lorebook: [{
                comment: "MCP Info",
                content: `@@mcp\n\n<MCP Info>Name:${meta.serverInfo.name}\nVersion:${meta.serverInfo.version}\nInst:${meta.instructions ?? 'None'}</MCP Info>`,
                key: '',
                alwaysActive: true,
                secondkey: "",
                insertorder: 0,
                mode: "normal",
                selective: false
            }]
        })
        registered = true
        alertNormal(`MCP module imported successfully!\nName: ${meta.serverInfo.name}`);

    } catch (error) {
        alertError(error)
    } finally {
        // A local command approved for a module that was not added has no owner.
        if (!registered) {
            await forgetLocalMCPApproval(x, getDatabase().modules.flatMap((module) => module.mcp?.url ? [module.mcp.url] : []))
                .catch((error) => console.error('Failed to remove the local MCP approval:', error))
        }
    }
}

export type toolCallData = {
    call: {
        id: string,
        name: string,
        arg: any
    },
    response: RPCToolCallContent[],
}

// A tool call belongs to the conversation whose message references it, so it
// travels with that conversation instead of living beside it on one device.
export async function encodeToolCall(call:toolCallData){
    call.call.id = call.call.id || v4();
    const chat = getCurrentChat()
    if(chat){
        chat.toolCalls ??= {}
        chat.toolCalls[call.call.id] = call
    }
    return `<tool_call>${call.call.id}\uf100${call.call.name}</tool_call>\n\n`;
}

export async function decodeToolCall(text:string):Promise<toolCallData|undefined> {
    text = text.trim();
    if(text.startsWith('<tool_call>')){
        text = text.slice('<tool_call>'.length, 0).trim();
    }
    if(text.endsWith('</tool_call>')){
        text = text.slice(0, -'</tool_call>'.length).trim();
    }
    const [callId, callName] = text.split('\uf100');
    if(!callId) {
        return undefined;
    }
    return getCurrentChat()?.toolCalls?.[callId];
}
