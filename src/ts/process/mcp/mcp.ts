import type { OutputPluginDispatch } from "../request/request";
import { approveLocalMCP, forgetLocalMCPApproval, type LocalMCPConfiguration } from './stdioApproval';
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
import { untilAborted } from "src/ts/abortSignals";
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

/** A message waits this long in all for servers that do not answer. */
const MESSAGE_LIMIT_MS = 10_000;
/** After such a wait messages go without the server for this long. */
const PAUSE_MS = 30_000;
/** The first start of a local server may install it. */
const START_LIMIT_MS = 300_000;

/** The attempt that runs for a server. Everything else that needs the server waits for it. */
const attempts = new Map<string, { work: Promise<void>, asked: boolean, stop: AbortController, signal?: AbortSignal }>();
const failures = new Map<string, { retryAt: number, error: unknown }>();
/** The tool names each server listed last, to tell a lost tool from one that never existed. */
const listedTools = new Map<string, string[]>();
/** The servers whose loss was shown and that have not worked since. */
const announcedOutages = new Set<string>();
/** The server that the user is adding. No module names it yet. */
const adding = new Set<string>();

class MCPTimeoutError extends Error {
    constructor() { super('MCP server did not answer in time') }
}

class LocalMCPError extends Error {
    constructor(cause: unknown) { super(`Failed to initialize stdio MCP: ${cause}`, { cause }) }
}

function rememberFailure(mcp:string, error:unknown) {
    // The entry of a local server can hold keys.
    console.error(mcp.startsWith('stdio:') ? 'MCP: a local server failed:' : `MCP: ${mcp} failed:`, error);
    // Only a server that does not answer costs time, so any other one is tried again for each message.
    failures.set(mcp, { error, retryAt: error instanceof MCPTimeoutError ? Date.now() + PAUSE_MS : 0 });
}

/** Whether a message, or its call of `tool`, tries this server now. */
function isDue(mcp:string, tool?:string) {
    const failure = failures.get(mcp);
    if(!failure) return true;
    // A tool call does not wait again for a server that its message already goes without.
    return Date.now() >= failure.retryAt && (!tool || !!listedTools.get(mcp)?.includes(tool));
}

async function withinLimit<T>(work: T|Promise<T>, limit: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    try {
        return await Promise.race([work, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new MCPTimeoutError()), limit);
        })]);
    } finally {
        clearTimeout(timer);
    }
}

function localConfiguration(mcp:string): LocalMCPConfiguration & { url?: string } | undefined {
    try {
        const config = JSON.parse(mcp.slice('stdio:'.length));
        return !config.url && config.command && config.args ? config : undefined;
    } catch {
        return undefined;
    }
}

/** Starts a local server and waits until it answers. */
async function startLocalMCP(mcp:string, { command, args, env }: LocalMCPConfiguration, ended: AbortSignal) {
    const { Command } = await import('@tauri-apps/plugin-shell');
    const listeners = new Set<(message: JsonRPC) => void | Promise<void>>();
    const cmd = Command.create(command, Array.isArray(args) ? args : [args], {
        env: env || {}
    })
    const pingIds: unknown[] = [];
    let answer: () => void;
    const answered = new Promise<void>(resolve => { answer = resolve });
    cmd.stdout.on('data', ((line) => {
        console.log('MCP JSON:', line);
        try {
            const data = JSON.parse(line);
            if(pingIds.includes(data.id)){
                answer();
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
        stopped.abort(new Error('MCP client stopped'));
        if (MCPs[mcp] === client) delete MCPs[mcp];
    });
    const child = await spawnMCPProcess(command, () => cmd.spawn());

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
        stopped.abort(new Error('MCP client stopped'));
        listeners.clear();
        void Promise.resolve(child.kill()).catch((error) => console.error('Failed to stop the local MCP:', error));
    }

    //ping-pong before handshake, ensure MCP is ready
    const connect = async () => {
        let ready = false;
        void answered.then(() => { ready = true });
        for(let sent = 0; !ready && !stopped.signal.aborted; sent++){
            const pingId = v4();
            pingIds.push(pingId);
            console.log('Sending ping to MCP:', pingId);
            await writeMCPMessage(child, {
                jsonrpc: "2.0",
                id: pingId,
                method: "ping"
            })
            // A process that is still being installed does not read, and a write to its full pipe would block the app.
            await Promise.race([answered, sleep(sent < 10 ? 1000 : 10_000)]);
        }
        if(!stopped.signal.aborted) await client.checkHandshake();
    }

    try {
        ended.throwIfAborted();
        await untilAborted(untilAborted(withinLimit(connect(), START_LIMIT_MS), stopped.signal), ended);
        return client;
    } catch (error) {
        client.destroy();
        throw error;
    }
}

async function connectRemoteMCP(mcp:string, url:string, asked:boolean, ended: AbortSignal) {
    if(
        !url.startsWith('https://') &&
        !url.startsWith('http://')
    ){
        throw new Error('Invalid MCP URL');
    }

    const current = MCPs[mcp];
    const client = current instanceof MCPClient ? current : new MCPClient(url);
    client.registerRefreshToken = (arg) => {
        DBState.db.authRefreshes = [
            ...DBState.db.authRefreshes.filter(refresh => refresh.url !== mcp),
            { url: mcp, ...arg },
        ]
    };
    client.getRefreshToken = async () => {
        return DBState.db.authRefreshes.findLast(refresh => refresh.url === mcp);
    };
    client.mayLogin = asked;
    try {
        const handshake = Promise.resolve(client.checkHandshake());
        await untilAborted(asked ? handshake : withinLimit(handshake, MESSAGE_LIMIT_MS), ended);
        return client;
    } catch (error) {
        client.destroy();
        if(MCPs[mcp] === client) delete MCPs[mcp];
        throw error;
    } finally {
        client.mayLogin = false;
    }
}

async function openMCP(mcp:string, asked:boolean, ended: AbortSignal): Promise<MCPClient> {
    if(!mcp.startsWith('stdio:')) return connectRemoteMCP(mcp, mcp, asked, ended);
    let url: string;
    try {
        const local = localConfiguration(mcp);
        if(local) {
            if(!isTauriDesktop) throw new Error(language.mcpDesktopOnly);
            return await startLocalMCP(mcp, local, ended);
        }
        url = JSON.parse(mcp.slice('stdio:'.length)).url;
        if(!url) throw new Error('MCP JSON does not contain a valid URL');
    } catch (error) {
        throw new LocalMCPError(error);
    }
    return connectRemoteMCP(mcp, url, asked, ended);
}

/** Connects one server. `asked` tells that a person waits for it, who can log in. */
async function connectMCP(mcp:string, asked:boolean, signal?:AbortSignal): Promise<void> {
    for(let running = attempts.get(mcp); running; running = attempts.get(mcp)) {
        try {
            await running.work;
        } catch (error) {
            // An attempt for a message cannot log in, and one that the person cancelled tells nothing about the server.
            if((!asked || running.asked) && !running.signal?.aborted) throw error;
        }
    }
    signal?.throwIfAborted();
    const client = MCPs[mcp];
    if(client instanceof MCPClient && client.initialized) return;

    const stop = new AbortController();
    const end = () => stop.abort(signal.reason);
    signal?.addEventListener('abort', end);
    const work = (async () => {
        try {
            MCPs[mcp] = await openMCP(mcp, asked, stop.signal);
            failures.delete(mcp);
        } catch (error) {
            rememberFailure(mcp, error);
            throw error;
        } finally {
            attempts.delete(mcp);
            signal?.removeEventListener('abort', end);
        }
    })();
    attempts.set(mcp, { work, asked, stop, signal });
    return work;
}

async function createInternalMCP(mcp:string): Promise<MCPClientLike|undefined> {
    switch(mcp) {
        case 'internal:fs': return new (await import('./filesystemclient')).FileSystemClient();
        case 'internal:risuai': return new (await import('./risuaccess')).RisuAccessClient();
        case 'internal:aiaccess': return new (await import('./aiaccess')).AIAccessClient();
        case 'internal:googlesearch': return new (await import('./googlesearchclient')).GoogleSearchClient();
        case 'internal:graphmem': return new (await import('./graphmem')).GraphMemClient();
        case 'internal:dice': return new (await import('./dice')).DiceClient();
    }
}

/**
 * Connects the MCP servers of the enabled modules at the same time. A server that cannot be reached is left out, so that
 * it does not stop a message. Only `person`, a user looking at the servers, and a server in `additionalMCPs`, which the
 * user is adding, may open a login and wait longer than a message does. Each entry of `opened` resolves once its server
 * is connected or left out, with the error that such a user has to see. `timeLeft` limits the wait for a list of tools.
 */
async function connectMCPs({ additionalMCPs = [], person = false, signal, tool }: {
    additionalMCPs?: string[], person?: boolean, signal?: AbortSignal, tool?: string
}) {
    const enabled = [...new Set([...getModuleMcps(), ...additionalMCPs])];
    const callOnly = callOnlyMCPUrls.filter(mcp => !enabled.includes(mcp));
    for (const clients of [MCPs, callOnlyMCPs]) {
        for (const key of Object.keys(clients)) {
            if (key.startsWith('plugin:') && clients[key] !== registeredCustomPluginMCPs.get(key)) {
                delete clients[key];
            }
        }
    }
    const unused = (key:string) => !enabled.includes(key) && !adding.has(key);
    for(const key of Object.keys(MCPs).filter(unused)) {
        MCPs[key].destroy()
        delete MCPs[key];
    }
    for(const [key, { stop }] of attempts) {
        if(unused(key)) stop.abort(new Error('MCP client stopped'));
    }
    for(const key of [...failures.keys()].filter(unused)) failures.delete(key);

    const isAsked = (mcp:string) => person || additionalMCPs.includes(mcp);
    const servers:string[] = [];
    const opened = new Map<string, Promise<unknown>>();
    // These can ask the user for something, so they take turns and have no limit.
    for(const mcp of [...enabled, ...callOnly]) {
        const clients = callOnly.includes(mcp) ? callOnlyMCPs : MCPs;
        if(mcp.startsWith('internal:') || mcp.startsWith('plugin:')) {
            if(clients[mcp]) continue;
            const client = mcp.startsWith('plugin:') ? registeredCustomPluginMCPs.get(mcp) : await createInternalMCP(mcp);
            if(!client || clients[mcp]) continue;
            clients[mcp] = client;
            try {
                await client.checkHandshake();
            } catch (error) {
                if(!person) throw error;
                opened.set(mcp, Promise.resolve(error));
            }
            continue;
        }
        const client = clients[mcp];
        if(client && (!(client instanceof MCPClient) || client.initialized)) continue;
        if(!isAsked(mcp) && !isDue(mcp, tool)) continue;
        const local = mcp.startsWith('stdio:') && isTauriDesktop ? localConfiguration(mcp) : undefined;
        if(local && !await approveLocalMCP(local)) continue;
        servers.push(mcp);
    }

    const deadline = Date.now() + MESSAGE_LIMIT_MS;
    const open = async (mcp:string): Promise<unknown> => {
        const asked = isAsked(mcp);
        const connected = connectMCP(mcp, asked, asked ? signal : undefined);
        try {
            if(!asked) await withinLimit(connected, deadline - Date.now());
            else await (signal ? untilAborted(connected, signal) : connected);
        } catch (error) {
            // The attempt remembers its own end, but a local server can still be starting.
            if(error instanceof MCPTimeoutError) rememberFailure(mcp, error);
            if(asked && error instanceof LocalMCPError) return error;
        }
    };
    for(const mcp of servers) opened.set(mcp, open(mcp));
    return { enabled, callOnly, opened, timeLeft: () => person ? MESSAGE_LIMIT_MS : deadline - Date.now() };
}

type Connections = Awaited<ReturnType<typeof connectMCPs>>;

/** Waits for every server and gives the first error to show. */
async function allOpened({ opened }: Connections) {
    return (await Promise.all(opened.values())).find(error => error !== undefined);
}

export async function initializeMCPs() {
    await allOpened(await connectMCPs({}));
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
async function reachableTools(key:string, client:MCPClient|MCPClientLike|undefined, limit:number, dispatch?: OutputPluginDispatch, tool?:string):Promise<MCPTool[]> {
    if(!client || !isDue(key, tool)) return [];
    try {
        const tools = await (client instanceof MCPClient
            ? withinLimit(client.getToolList(), limit)
            : client.getToolList(dispatch));
        dispatch?.signal.throwIfAborted();
        failures.delete(key);
        announcedOutages.delete(key);
        listedTools.set(key, tools.map(tool => tool.name));
        return tools;
    } catch (error) {
        dispatch?.signal.throwIfAborted();
        rememberFailure(key, error);
        if(client instanceof MCPClient && !client.initialized) {
            client.destroy();
            if(MCPs[key] === client) delete MCPs[key];
        }
        return [];
    }
}

/** Lists each server as soon as it is connected, so that a silent one does not use up the time of the others. */
function listServers({ enabled, opened, timeLeft }: Connections, dispatch?: OutputPluginDispatch, tool?:string) {
    const lists = new Map<string, Promise<MCPTool[]>>();
    for(const key of enabled) {
        if(!opened.has(key) && !(MCPs[key] instanceof MCPClient)) continue;
        const list = (async () => {
            await opened.get(key);
            return reachableTools(key, MCPs[key], timeLeft(), dispatch, tool);
        })();
        // A call that found its tool does not wait for the other lists.
        list.catch(() => {});
        lists.set(key, list);
    }
    return lists;
}

async function listTools(connections: Connections, dispatch?: OutputPluginDispatch):Promise<MCPToolWithURL[]> {
    const lists = listServers(connections, dispatch);
    const tools:MCPToolWithURL[] = [];
    for(const key of connections.enabled) {
        const list = await (lists.get(key) ?? reachableTools(key, MCPs[key], connections.timeLeft(), dispatch));
        tools.push(...list.map(tool => ({ ...tool, mcpURL: key })));
    }
    return tools;
}

function connectedMeta(enabled:string[]) {
    const meta:Record<string, typeof MCPClient.prototype.serverInfo> = {};
    for(const key of enabled) {
        if(MCPs[key]) meta[key] = MCPs[key].serverInfo
    }
    return meta;
}

export async function getMCPTools(dispatch?: OutputPluginDispatch, signal = dispatch?.signal) {
    signal?.throwIfAborted();
    const lookup = async () => {
        const connections = await connectMCPs({});
        dispatch?.signal.throwIfAborted();
        return listTools(connections, dispatch);
    };
    return signal ? untilAborted(lookup(), signal) : lookup();
}

/** Connects the servers for a user who looks at them. One that does not start does not hide those that work. */
export async function inspectMCPs(signal?:AbortSignal) {
    const connections = await connectMCPs({ person: true, signal });
    const tools = await listTools(connections);
    return { meta: connectedMeta(connections.enabled), tools, failure: await allOpened(connections) };
}

export async function getMCPMeta(additionalMCPs?:string[], signal?:AbortSignal) {
    const connections = await connectMCPs({ additionalMCPs, signal });
    const failure = await allOpened(connections);
    if(failure) throw failure;
    return connectedMeta(connections.enabled);
}

export async function callMCPTool(methodName:string, args:any, dispatch?: OutputPluginDispatch):Promise<RPCToolCallContent[]> {
    dispatch?.signal.throwIfAborted();
    const connecting = connectMCPs({ tool: methodName });
    const connections = await (dispatch ? untilAborted(connecting, dispatch.signal) : connecting);
    const lists = listServers(connections, dispatch, methodName);
    for(const key of [...connections.enabled, ...connections.callOnly]) {
        const listing = lists.get(key) ?? reachableTools(key, MCPs[key] ?? callOnlyMCPs[key], connections.timeLeft(), dispatch, methodName);
        const tools = await (dispatch ? untilAborted(listing, dispatch.signal) : listing);
        const tool = tools.find(t => t.name === methodName);
        if(tool) {
            return await (MCPs[key] ?? callOnlyMCPs[key]).callTool(methodName, args, dispatch);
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

/** `signal` ends the wait for servers that do not answer. */
export async function getTools(dispatch?: OutputPluginDispatch, signal?: AbortSignal){
    const tools = await getMCPTools(dispatch, signal);
    announceOutages();
    return tools;
}

//Currently just a wrapper for callMCPTool, but can be extended later for more than MCPs
export async function callTool(methodName:string, args:any, dispatch?: OutputPluginDispatch) {
    return await callMCPTool(methodName, args, dispatch);
}

export async function importMCPModule(signal?:AbortSignal){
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
        adding.add(x)
        const metas = (await getMCPMeta([x], signal))
        console.log(metas)
        const meta = metas[x];
        signal?.throwIfAborted()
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
        if(!signal?.aborted) alertError(error)
    } finally {
        adding.delete(x)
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
