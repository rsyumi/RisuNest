import { recordNativeLogError } from '../../nativeLog'
import { isTauri } from '../../platform'
import { consoleLog, installConsoleCapture, isConsoleLogLevel } from '../../consoleLog'
import { attachPluginReadProvenance, collectPluginReadProvenance, getPluginReadToken, type PluginReadProvenance } from '../pluginReadBaselines'
import { createPluginSnapshotPartDecoder } from '../pluginSnapshotStream'
import { type PluginDownloadHandler } from './pluginDownload'
import { installWebviewBridge } from '../../webviewDownload'
import { installCanvasWebpCompatibility } from './canvasWebp'
import { risunestStorageWriteMethods } from '../risunestHostContext'
import { listenForUserInput } from '../pluginReloadActivity'

type MsgType =
    | 'CALL_ROOT'
    | 'CALL_INSTANCE'
    | 'INVOKE_CALLBACK'
    | 'CALLBACK_RETURN'
    | 'RESPONSE'
    | 'RELEASE_INSTANCE'
    | 'ABORT_SIGNAL'
    | 'SCRIPT_SETTLED'
    | 'PLUGIN_ERROR'
    | 'PLUGIN_CONSOLE';

interface RpcMessage {
    type: MsgType;
    reqId?: string;
    id?: string;
    ids?: string[];
    method?: string;
    args?: any[];
    result?: any;
    error?: string;
    errorName?: string;
    errorDom?: boolean;
    abortId?: string;
    provenance?: PluginReadProvenance[];
    argProvenance?: PluginReadProvenance[][];
    /** Tokens for argument objects that had none and are now saved. */
    savedTokens?: (string | undefined)[];
    entries?: { level: unknown; message: unknown }[];
    generation?: number;
}

interface RemoteRef {
    __type: 'REMOTE_REF';
    id: string;
}

interface CallbackRef {
    __type: 'CALLBACK_REF';
    id: string;
}

interface AbortSignalRef {
    __type: 'ABORT_SIGNAL_REF';
    abortId: string;
    aborted: boolean;
}

interface PendingCallback {
    resolve: Function;
    reject: Function;
    /** Stops forwarding aborts to the guest. */
    dispose: () => void;
    abortedIds: () => string[];
}


const GUEST_BRIDGE_SCRIPT = `
await (async function() {
    const pendingRequests = new Map();
    const callbackRegistry = new Map();
    const callbackIdByFunction = new WeakMap();
    // WeakMap so dropped proxies do not pin their ref ids for the whole
    // plugin lifetime; release() also removes the mapping explicitly.
    const proxyRefRegistry = new WeakMap();
    const releaseBuffer = [];
    const flushReleases = () => {
        if (releaseBuffer.length === 0) return;
        const ids = releaseBuffer.splice(0);
        try {
            send({ type: 'RELEASE_INSTANCE', ids: ids });
        } catch (_) {
            // Frame is tearing down; host clears its registry anyway
        }
    };
    const releaseRegistry = new FinalizationRegistry((id) => {
        // Schedule one flush per burst: first push arms the microtask.
        if (releaseBuffer.length === 0) queueMicrotask(flushReleases);
        releaseBuffer.push(id);
    });
    const abortControllers = new Map();
    function abortById(abortId) {
        const controller = abortControllers.get(abortId);
        if (controller) {
            controller.abort();
            abortControllers.delete(abortId);
        }
    }
    const readProvenance = new WeakMap();

    function attachReadProvenance(value, entries) {
        for (const entry of entries || []) {
            let object = value;
            for (const key of entry.path) object = object?.[key];
            if (object && typeof object === 'object') readProvenance.set(object, entry.token);
        }
    }

    function collectReadProvenance(value) {
        const entries = [];
        const seen = new WeakSet();
        function visit(object, path) {
            if (!object || typeof object !== 'object' || seen.has(object)) return;
            seen.add(object);
            const token = readProvenance.get(object);
            if (token) entries.push({ path, token });
            if (ArrayBuffer.isView(object)) return;
            for (const [key, child] of Object.entries(object)) visit(child, [...path, Array.isArray(object) ? Number(key) : key]);
        }
        visit(value, []);
        return entries;
    }

    // A host error's type crosses the bridge as its name, with a flag for a DOMException, so the
    // plugin gets the same kind of error. A request that its own aborted signal ends rejects with
    // that signal's reason, as fetch does.
    const nativeErrors = new Map([['TypeError', TypeError], ['RangeError', RangeError], ['SyntaxError', SyntaxError],
        ['ReferenceError', ReferenceError], ['EvalError', EvalError], ['URIError', URIError]]);

    function remoteError(message, data, signals) {
        const name = typeof data.errorName === 'string' && data.errorName ? data.errorName : 'Error';
        const aborted = name === 'AbortError' && signals.find(signal => signal.aborted);
        if (aborted && aborted.reason !== undefined) return aborted.reason;
        if (name === 'Error') return new Error(message);
        if (data.errorDom === true) return new DOMException(message, name);
        const NativeError = nativeErrors.get(name);
        if (NativeError) return new NativeError(message);
        const error = new Error(message);
        Object.defineProperty(error, 'name', { value: name, writable: true, configurable: true });
        return error;
    }

    function serializeArg(arg, signals) {
        if (typeof arg === 'function') {
            const existingId = callbackIdByFunction.get(arg);
            if (existingId) {
                return { __type: 'CALLBACK_REF', id: existingId };
            }
            const id = 'cb_' + Math.random().toString(36).substring(2);
            callbackRegistry.set(id, arg);
            callbackIdByFunction.set(arg, id);
            return { __type: 'CALLBACK_REF', id: id };
        }
        if (arg && typeof arg === 'object') {
            const refId = proxyRefRegistry.get(arg);
            if (refId) {
                return { __type: 'REMOTE_REF', id: refId };
            }
            if (arg.constructor === Object) {
                let out = null;
                for (const [key, val] of Object.entries(arg)) {
                    if (val instanceof AbortSignal) {
                        if (!out) out = { ...arg };
                        const abortId = 'abort_' + Math.random().toString(36).substring(2);
                        signals.push(val);

                        if (!val.aborted) {
                            val.addEventListener('abort', () => {
                                send({ type: 'ABORT_SIGNAL', abortId });
                            }, { once: true });
                        }

                        out[key] = { __type: 'ABORT_SIGNAL_REF', abortId, aborted: val.aborted };
                    }
                }
                if (out) return out;
            }
        }
        return arg;
    }

    function deserializeResult(val) {
        if (val && typeof val === 'object' && val.__type === 'REMOTE_REF') {
            const proxy = new Proxy({}, {
                get: (target, prop) => {
                    if (prop === 'then') return undefined;
                    if (prop === 'release') {
                        return () => {
                            proxyRefRegistry.delete(proxy);
                            send({ type: 'RELEASE_INSTANCE', id: val.id });
                        };
                    }
                    return (...args) => {
                        // Extracted methods must pin their owning proxy:
                        // without this reference the proxy could be
                        // collected (and auto-released) while this
                        // function is still callable.
                        void proxy;
                        return sendRequest('CALL_INSTANCE', {
                            id: val.id,
                            method: prop,
                            args: args
                        });
                    };
                }
            });
            // Store the mapping so we can serialize it back
            proxyRefRegistry.set(proxy, val.id);
            // Held value must be the id string, never the proxy itself:
            // the registry holds it strongly until cleanup fires.
            releaseRegistry.register(proxy, val.id);
            return proxy;
        }
        if (val && typeof val === 'object' && val.__type === 'CALLBACK_STREAMS') {
            //specialType, one of
            // - Response
            // - none
            const specialType = val.__specialType;
            if (specialType === 'Response') {
                return new Response(val.value, val.init);
            }
            return val.value;
        }
        if (val && typeof val === 'object' && val.__type === 'IFRAME_OBJECT_STREAM') {
            return assembleIframeObjectStream(val.value, val.select);
        }
        return val;
    }

    async function assembleIframeObjectStream(stream, select) {
        const result = {};
        // Rebuilds values sent in parts; a value reaches the result only when its last part arrives.
        const parts = (${createPluginSnapshotPartDecoder.toString()})();
        let complete = false;
        const reader = stream.getReader();
        try {
            while (true) {
                const next = await reader.read();
                if (next.done) {
                    if (parts.open) throw new Error('Incomplete iframe object stream value');
                    if (!complete) throw new Error('Incomplete iframe object stream');
                    if (select === 'character') return result.characters[0];
                    if (select === 'conversation') return result.characters[0].chats[0];
                    return result;
                }
                const chunks = next.value?.type === 'batch' ? next.value.chunks : [next.value];
                if (!Array.isArray(chunks)) throw new Error('Invalid iframe object stream batch');
                for (const frame of chunks) {
                    if (complete) throw new Error('Unexpected frame after iframe object stream completion');
                    const chunk = parts.accept(frame);
                    if (chunk === undefined) continue;
                    if (chunk?.type === 'provenance') {
                        complete = true;
                        attachReadProvenance(result, chunk.entries);
                        continue;
                    }
                    if (!chunk || typeof chunk.key !== 'string') {
                        throw new Error('Invalid iframe object stream chunk');
                    }
                    if (chunk.type === 'set') {
                        Object.defineProperty(result, chunk.key, {
                            value: chunk.value, enumerable: true, configurable: true, writable: true
                        });
                    } else if (chunk.type === 'arrayStart') {
                        Object.defineProperty(result, chunk.key, {
                            value: [], enumerable: true, configurable: true, writable: true
                        });
                    } else if (chunk.type === 'arrayPush') {
                        if (!Array.isArray(result[chunk.key])) throw new Error('Invalid iframe array chunk');
                        result[chunk.key].push(chunk.value);
                    } else if (chunk.type === 'characterStart') {
                        result.characters.push({ ...chunk.value, chats: [] });
                    } else if (chunk.type === 'conversationStart') {
                        result.characters.at(-1).chats.push({ ...chunk.value, message: [] });
                    } else if (chunk.type === 'message') {
                        result.characters.at(-1).chats.at(-1).message.push(chunk.value);
                    } else if (chunk.type === 'recordStart') {
                        Object.defineProperty(result, chunk.key, {
                            value: {}, enumerable: true, configurable: true, writable: true
                        });
                    } else if (chunk.type === 'recordSet') {
                        const record = result[chunk.key];
                        if (!record || Object.getPrototypeOf(record) !== Object.prototype || typeof chunk.entryKey !== 'string') {
                            throw new Error('Invalid iframe record chunk');
                        }
                        Object.defineProperty(record, chunk.entryKey, {
                            value: chunk.value, enumerable: true, configurable: true, writable: true
                        });
                    } else {
                        throw new Error('Unknown iframe object stream chunk');
                    }
                }
            }
        } catch (error) {
            await reader.cancel().catch(() => {});
            throw error;
        } finally {
            reader.releaseLock();
        }
    }

    // Each object is visited once, so cycles end and a buffer reached twice is
    // listed once.
    function collectTransferables(obj, transferables = [], seen = new Set(transferables)) {
        if (!obj || typeof obj !== 'object' || seen.has(obj)) return transferables;
        seen.add(obj);

        if (obj instanceof ArrayBuffer ||
            obj instanceof MessagePort ||
            obj instanceof ImageBitmap ||
            (typeof OffscreenCanvas !== 'undefined' && obj instanceof OffscreenCanvas)) {
            transferables.push(obj);
        }
        else if (ArrayBuffer.isView(obj) && obj.buffer instanceof ArrayBuffer) {
            if (!seen.has(obj.buffer)) {
                seen.add(obj.buffer);
                transferables.push(obj.buffer);
            }
        }
        else if (Array.isArray(obj)) {
            obj.forEach(item => collectTransferables(item, transferables, seen));
        }
        else if (obj.constructor === Object) {
            Object.values(obj).forEach(value => collectTransferables(value, transferables, seen));
        }

        return transferables;
    }

    // Same rule as the host: a failed stream never reaches the other side as a clean end.
    function streamErrorMessage(error) {
        try {
            if (error && typeof error.message === 'string' && error.message) return error.message;
            if (error !== undefined && error !== null && error !== '') return String(error);
        } catch (_) {}
        return 'Stream failed';
    }

    function replaceStreamsWithPorts(obj, onAllStreamsFinished) {
        const ports = [];
        const cleanups = [];
        let activeStreams = 0;
        if (!obj || typeof obj !== 'object') return { result: obj, ports, cleanups };

        function replace(val) {
            if (!(val instanceof ReadableStream)) return val;

            const ch = new MessageChannel();
            ports.push(ch.port2);
            activeStreams++;

            const reader = val.getReader();
            let credits = 0;
            let reading = false;
            let finished = false;

            function finish() {
                if (finished) return;
                finished = true;
                ch.port1.onmessage = null;
                ch.port1.close();
                activeStreams--;
                if (activeStreams === 0 && onAllStreamsFinished) {
                    onAllStreamsFinished();
                }
            }

            cleanups.push(() => {
                reader.cancel().catch(() => {});
                finish();
            });

            async function pump() {
                if (reading || finished) return;
                reading = true;
                try {
                    while (credits > 0 && !finished) {
                        credits--;
                        const { done, value } = await reader.read();
                        if (finished) return;
                        if (done) { ch.port1.postMessage({ done: true }); finish(); return; }
                        ch.port1.postMessage({ done: false, value });
                    }
                } catch (e) {
                    try { ch.port1.postMessage({ done: true, error: streamErrorMessage(e) }); } catch(_) {}
                    finish();
                } finally {
                    reading = false;
                }
            }

            ch.port1.onmessage = (e) => {
                if (e.data?.cancel) {
                    // The abort behind a cancel is sent on another channel and may arrive later.
                    (e.data.abortIds || []).forEach(abortById);
                    reader.cancel().catch(() => {});
                    finish();
                } else if (e.data?.pull) {
                    credits++;
                    pump();
                }
            };

            return { __type: 'STREAM_PORT', portIndex: ports.length - 1 };
        }

        if (obj instanceof ReadableStream) return { result: replace(obj), ports, cleanups };
        if (obj.constructor === Object) {
            const out = {};
            for (const k of Object.keys(obj)) out[k] = replace(obj[k]);
            return { result: out, ports, cleanups };
        }

        return { result: obj, ports, cleanups };
    }

    function reconstructStreamsFromPorts(obj, ports, signals) {
        if (!obj || typeof obj !== 'object') return obj;

        function reconstruct(val) {
            if (!val || val.__type !== 'STREAM_PORT' || typeof val.portIndex !== 'number') return val;

            const port = ports[val.portIndex];
            if (!port) throw new Error('Stream port at index ' + val.portIndex + ' not received');

            return new ReadableStream({
                start(controller) {
                    port.onmessage = (e) => {
                        if (e.data.done) {
                            // A failed read is a TypeError, as fetch reports a body that fails midway,
                            // unless the request's own signal ended it.
                            if (e.data.error) controller.error(signals.find(signal => signal.aborted)?.reason ?? new TypeError(e.data.error));
                            else controller.close();
                            port.onmessage = null;
                            port.close();
                        } else {
                            controller.enqueue(e.data.value);
                        }
                    };
                },
                pull() {
                    port.postMessage({ pull: true });
                },
                cancel() {
                    port.postMessage({ cancel: true });
                    port.onmessage = null;
                    port.close();
                }
            }, { highWaterMark: 0 });
        }

        if (obj.__type === 'STREAM_PORT') return reconstruct(obj);
        if (Object.prototype.toString.call(obj) === '[object Object]') {
            const out = {};
            let changed = false;
            for (const k of Object.keys(obj)) {
                out[k] = reconstruct(obj[k]);
                if (!Object.is(out[k], obj[k])) changed = true;
            }
            // Without streams the result is kept as it is, so references back to it stay intact.
            return changed ? out : obj;
        }

        return obj;
    }

    function send(payload, transferables = []) {
        window.parent.postMessage(payload, '*', transferables);
    }

    const nonTextInputTypes = new Set([
        'button', 'checkbox', 'color', 'file', 'hidden', 'image',
        'radio', 'range', 'reset', 'submit'
    ]);
    let focusedInputReportFrame = 0;

    function getFocusedTextInput() {
        const element = document.activeElement;
        if (element instanceof HTMLTextAreaElement) {
            return !element.disabled && !element.readOnly ? element : null;
        }
        if (element instanceof HTMLInputElement) {
            return !element.disabled && !element.readOnly && !nonTextInputTypes.has(element.type)
                ? element
                : null;
        }
        return element instanceof HTMLElement && element.isContentEditable ? element : null;
    }

    function reportFocusedInput() {
        focusedInputReportFrame = 0;
        const element = getFocusedTextInput();
        if (!element) {
            send({ type: 'RISU_PLUGIN_INPUT_FOCUS', rect: null });
            return;
        }

        const rect = element.getBoundingClientRect();
        send({
            type: 'RISU_PLUGIN_INPUT_FOCUS',
            rect: { top: rect.top, bottom: rect.bottom }
        });
    }

    function scheduleFocusedInputReport() {
        if (!focusedInputReportFrame) {
            focusedInputReportFrame = requestAnimationFrame(reportFocusedInput);
        }
    }

    document.addEventListener('focusin', reportFocusedInput);
    document.addEventListener('focusout', scheduleFocusedInputReport);
    window.addEventListener('scroll', scheduleFocusedInputReport, true);

    function sendRequest(type, payload) {
        return new Promise((resolve, reject) => {
            const reqId = Math.random().toString(36).substring(2);
            const signals = [];
            pendingRequests.set(reqId, { resolve, reject, signals, args: payload.args });


            if (payload.args) {
                payload.argProvenance = payload.args.map(collectReadProvenance);
                payload.args = payload.args.map(arg => serializeArg(arg, signals));
            }

            const message = { type: type, reqId: reqId, ...payload };
            const transferables = collectTransferables(message);
            send(message, transferables);
        });
    }

    
    
    
    window.addEventListener('message', async (event) => {
        if (event.source !== window.parent) return;
        const data = event.data;
        if (!data || typeof data !== 'object' || Array.isArray(data)) return;
        const hasId = value => typeof value === 'string' && value.length > 0;
        switch (data.type) {
            case 'RESPONSE':
                if (!hasId(data.reqId) || (data.error !== undefined && typeof data.error !== 'string')) return;
                break;
            case 'EXECUTE_CODE':
                if (!hasId(data.reqId) || typeof data.code !== 'string') return;
                break;
            case 'ABORT_SIGNAL':
                if (!hasId(data.abortId)) return;
                break;
            case 'INVOKE_CALLBACK':
                if (!hasId(data.reqId) || !hasId(data.id) || !Array.isArray(data.args)) return;
                if (data.args.some(arg => arg && arg.__type === 'ABORT_SIGNAL_REF'
                    && (!hasId(arg.abortId) || typeof arg.aborted !== 'boolean'))) return;
                break;
            default:
                return;
        }


        if (data.type === 'RESPONSE' && data.reqId) {
            const req = pendingRequests.get(data.reqId);
            if (req) {
                (data.savedTokens || []).forEach((token, index) => {
                    if (token) attachReadProvenance(req.args?.[index], [{ path: [], token }]);
                });
                if (data.error) req.reject(remoteError(data.error, data, req.signals));
                else {
                    try {
                        const result = await deserializeResult(reconstructStreamsFromPorts(data.result, event.ports, req.signals));
                        attachReadProvenance(result, data.provenance);
                        req.resolve(result);
                    } catch (e) {
                        req.reject(e);
                    }
                }
                pendingRequests.delete(data.reqId);
            }
        }

        else if (data.type === 'EXECUTE_CODE' && data.reqId) {
            const response = { type: 'EXEC_RESULT', reqId: data.reqId };
            try {
                const result = await eval('(async () => {' + data.code + '})()');
                response.result = result;
            } catch (e) {
                response.error = e.message || String(e);
            }
            send(response);
        }

        else if (data.type === 'ABORT_SIGNAL' && data.abortId) {
            abortById(data.abortId);
        }

        else if (data.type === 'INVOKE_CALLBACK' && data.id) {
            const fn = callbackRegistry.get(data.id);
            const response = { type: 'CALLBACK_RETURN', reqId: data.reqId };
            const usedAbortIds = [];
            let transferables = [];
            let streamCleanups = [];

            const releaseAbortControllers = () => {
                for (const id of usedAbortIds) {
                    abortControllers.delete(id);
                }
            };

            const rollbackStreams = () => {
                for (const cleanup of streamCleanups) {
                    try { cleanup(); } catch(_) {}
                }
                streamCleanups = [];
            };

            try {
                if (!fn) throw new Error("Callback not found or released");
                const deserializedArgs = (data.args || []).map(function(a) {
                    if (a && typeof a === 'object' && a.__type === 'ABORT_SIGNAL_REF') {
                        const controller = new AbortController();
                        abortControllers.set(a.abortId, controller);
                        usedAbortIds.push(a.abortId);
                        if (a.aborted) { controller.abort(); }
                        return controller.signal;
                    }
                    return deserializeResult(a);
                });
                const result = await fn(...deserializedArgs);
                response.result = result;
                const { result: streamResult, ports: streamPorts, cleanups } = replaceStreamsWithPorts(response.result, releaseAbortControllers);
                response.result = streamResult;
                streamCleanups = cleanups;
                transferables = collectTransferables(response, streamPorts);
            } catch (e) {
                rollbackStreams();
                delete response.result;
                response.error = (e && e.message) || String(e || "Guest callback error");
            }
            // Keep abort controllers alive while bridged streams remain open
            if (streamCleanups.length === 0) {
                releaseAbortControllers();
            }
            try {
                send(response, transferables);
            } catch (e) {
                rollbackStreams();
                releaseAbortControllers();
                try {
                    send({
                        type: 'CALLBACK_RETURN',
                        reqId: data.reqId,
                        error: 'Failed to post message to parent: ' + ((e && e.message) || String(e || "Unknown error"))
                    });
                } catch(_) {}
            }
        }
    });





    const propertyCache = new Map();

    window.risuai = new Proxy({}, {
        get: (target, prop) => {
            if (propertyCache.has(prop)) {
                return propertyCache.get(prop);
            }
            return (...args) => sendRequest('CALL_ROOT', { method: prop, args: args });
        }
    });
    window.Risuai = window.risuai;

    try {
        // Initialize cached properties
        const propsToInit = await window.risuai._getPropertiesForInitialization();
        for (let i = 0; i < propsToInit.list.length; i++) {
            const key = propsToInit.list[i];
            const value = propsToInit[key];
            propertyCache.set(key, value);
        }

        // Initialize aliases
        const aliases = await window.risuai._getAliases();
        const aliasKeys = Object.keys(aliases);
        for (let i = 0; i < aliasKeys.length; i++) {
            const aliasKey = aliasKeys[i];
            const childrens = Object.keys(aliases[aliasKey]);
            const aliasObj = {};
            for (let j = 0; j < childrens.length; j++) {
                const childKey = childrens[j];
                aliasObj[childKey] = risuai[aliases[aliasKey][childKey]];
            }
            propertyCache.set(aliasKey, aliasObj);
        }

        // Initialize helper functions defined in the guest

        propertyCache.set('unwarpSafeArray', async (safeArray) => {
            const length = await safeArray.length();
            const result = [];
            for (let i = 0; i < length; i++) {
                const item = await safeArray.at(i);
                result.push(item);
            }
            return result;
        });
    } catch (e) {
        console.error('Failed to initialize risuai properties:', e);
    }

    window.initOldApiGlobal = () => {
        const keys = risuai._getOldKeys()
        for(const key of keys){
            window[key] = risuai[key];
        }
    }

    Object.freeze(window.postMessage);
})();
`;

// The first script of a plugin frame, run before plugin code. It keeps one end of a channel and sends
// the other to the host as the frame's first message, so only input this frame received reaches the host.
function reportPluginFrameInput(listen: typeof listenForUserInput): void {
    const channel = new MessageChannel();
    const post = channel.port1.postMessage.bind(channel.port1);
    const later = setTimeout;
    const now = Date.now;
    let timer: ReturnType<typeof setTimeout> | 0 = 0;
    let pending: number | undefined;
    const send = () => {
        post(pending);
        pending = undefined;
        timer = later(() => {
            timer = 0;
            if (pending !== undefined) send();
        }, 100);
    };
    listen(window, () => {
        pending = now();
        if (!timer) send();
    });
    parent.postMessage({ type: 'RISU_PLUGIN_INPUT_PORT' }, '*', [channel.port2]);
}

// risuFetch takes GlobalFetchArgs, which names its signal abortSignal.
const requestSignalKeys = new Map([['nativeFetch', 'signal'], ['risuFetch', 'abortSignal']]);
export const UNREAD_PLUGIN_STREAM_TIMEOUT_MS = 60_000;

// Root calls that change stored data. Unloading a plugin waits for the ones already admitted.
const rootStorageMutations = new Set<string>([
    'setChar', 'setCharacter', 'setCharacterToIndex', 'setChatToIndex', 'setDatabase', 'setDatabaseLite', 'patchDatabase',
    'saveAsset', 'createInlay',
    '_setPluginStorage', '_removePluginStorage', '_clearPluginStorage', '_setSafeLocalStorage', '_removeSafeLocalStorage', '_clearSafeLocalStorage',
    ...risunestStorageWriteMethods,
]);

// A stream may fail with any value (plugin-http fails with plain strings), so
// the other side gets a message that is never empty.
function streamErrorMessage(error: unknown): string {
    try {
        const message = (error as { message?: unknown } | null | undefined)?.message;
        if (typeof message === 'string' && message) return message;
        if (error !== undefined && error !== null && error !== '') return String(error);
    } catch (_) {}
    return 'Stream failed';
}

// A host error's type crosses the bridge as its name, with a flag for a DOMException, so the
// plugin gets the same kind of error. A plugin's errors reach the host as a plain Error with
// their message: host code that branches on an error's kind must not follow one a plugin chose.
const rpcErrorNamePattern = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function rpcErrorFields(error: unknown): Pick<RpcMessage, 'errorName' | 'errorDom'> {
    try {
        const name = (error as { name?: unknown } | null | undefined)?.name;
        if (typeof name !== 'string' || name === 'Error' || !rpcErrorNamePattern.test(name)) return {};
        return error instanceof DOMException ? { errorName: name, errorDom: true } : { errorName: name };
    } catch (_) {
        return {};
    }
}

export class SandboxHost {
    private iframe: HTMLIFrameElement;
    private apiFactory: any;
    private terminated = false;
    private nonce = crypto.randomUUID();
    private csp = `connect-src 'none'; script-src 'nonce-${this.nonce}' 'wasm-unsafe-eval'; frame-src 'none'; object-src 'none'; style-src * 'unsafe-inline'; default-src 'none'; img-src * data: blob:; font-src * data: blob:; media-src * data: blob:; base-uri 'none';`;

    private instanceRegistry = new Map<string, any>();
    private refIdCounter = 0;
    private abortControllers = new Map<string, AbortController>();
    private messageHandlerRef: ((event: MessageEvent) => void) | null = null;
    private disposeConsoleClear: (() => void) | null = null;
    private callbackWrapperCache = new Map<string, Function>();

    private pendingCallbacks = new Map<string, PendingCallback>();
    private pendingStorageMutations = 0;
    private storageDrainWaiters = new Set<() => void>();

    public drainStorageMutations(): Promise<void> {
        if (this.pendingStorageMutations === 0) return Promise.resolve();
        return new Promise(resolve => this.storageDrainWaiters.add(resolve));
    }

    // The guest reports when its top level script has settled. Until the calls
    // it made before that have answered, the script is not finished.
    private scriptSettledListener: (() => void) | null = null;
    private scriptSettledReported = false;
    private settledWaiters = new Set<() => void>();
    private guestReportedSettled = false;
    private pendingHostCalls = 0;
    private unloading = false;
    private invokingUnload = false;
    private activityListener: (() => void) | null = null;
    private userInputListener: ((at: number) => void) | null = null;
    private frameMessageSeen = false;
    private inputPort: MessagePort | null = null;

    public onActivityChanged(listener: () => void) {
        this.activityListener = listener;
    }

    /** Called for trusted user input inside the plugin frame. */
    public onUserInput(listener: (at: number) => void) {
        this.userInputListener = listener;
    }

    public isIdle(): boolean {
        return this.terminated || (this.guestReportedSettled && this.pendingHostCalls === 0
            && this.pendingCallbacks.size === 0 && this.activeStreamCleanups.size === this.unreadStreamCleanups.size);
    }

    public beginUnload(): void {
        this.unloading = true;
    }

    public invokeUnloadCallback(callback: Function): unknown {
        this.invokingUnload = true;
        try { return callback(); }
        finally { this.invokingUnload = false; }
    }

    // Teardown hooks for streams bridged over MessagePort. MessagePort has no
    // 'close' event in stable browsers, so without these the other side of an
    // active stream would wait forever once the iframe is gone.
    private activeStreamCleanups = new Set<() => void>();
    private unreadStreamCleanups = new Set<() => void>();

    constructor(apiFactory: any, private download?: PluginDownloadHandler) {
        this.apiFactory = apiFactory;
    }

    /** Called once, after the guest script settles and its calls have answered. */
    public onScriptSettled(listener: () => void) {
        this.scriptSettledListener = listener;
    }

    /** Resolves once the guest script has settled and its calls have answered, or the sandbox ends. */
    public whenScriptSettled(): Promise<void> {
        if (this.scriptSettledReported || this.terminated) return Promise.resolve();
        return new Promise(resolve => this.settledWaiters.add(resolve));
    }

    private reportScriptSettled() {
        if (this.scriptSettledReported) return;
        if (!this.guestReportedSettled || this.pendingHostCalls > 0) return;
        this.scriptSettledReported = true;
        const listener = this.scriptSettledListener;
        this.scriptSettledListener = null;
        listener?.();
        this.releaseSettledWaiters();
    }

    private releaseSettledWaiters() {
        for (const resolve of this.settledWaiters) resolve();
        this.settledWaiters.clear();
    }

    public executeInIframe(code: string): Promise<any> {
        return new Promise((resolve, reject) => {
            const reqId = 'exec_' + Math.random().toString(36).substring(2);

            const handler = (event: MessageEvent) => {
                if (event.source !== this.iframe.contentWindow) return;
                const data = event.data;

                if (data && typeof data === 'object' && data.type === 'EXEC_RESULT' && data.reqId === reqId) {
                    window.removeEventListener('message', handler);
                    if (data.error) {
                        reject(new Error(data.error));
                    } else {
                        resolve(data.result);
                    }
                }
            };

            window.addEventListener('message', handler);

            this.iframe.contentWindow?.postMessage({
                type: 'EXECUTE_CODE',
                reqId,
                code
            }, '*');
        });
    }

    // Each object is visited once, so cycles end and a buffer reached twice is
    // listed once.
    private collectTransferables(obj: any, transferables: Transferable[] = [], seen = new Set<unknown>(transferables)): Transferable[] {
        if (!obj || typeof obj !== 'object' || seen.has(obj)) return transferables;
        seen.add(obj);

        if (obj instanceof ArrayBuffer ||
            obj instanceof MessagePort ||
            obj instanceof ImageBitmap ||
            obj instanceof WritableStream ||
            obj instanceof TransformStream ||
            (typeof OffscreenCanvas !== 'undefined' && obj instanceof OffscreenCanvas)) {
            transferables.push(obj);
        }
        else if (ArrayBuffer.isView(obj) && obj.buffer instanceof ArrayBuffer) {
            if (!seen.has(obj.buffer)) {
                seen.add(obj.buffer);
                transferables.push(obj.buffer);
            }
        }
        else if (Array.isArray(obj)) {
            obj.forEach(item => this.collectTransferables(item, transferables, seen));
        }
        else if (obj.constructor === Object) {
            Object.values(obj).forEach(value => this.collectTransferables(value, transferables, seen));
        }

        return transferables;
    }


    private serialize(val: any): any {
        if (
            val &&
            (typeof val === 'object' || typeof val === 'function') &&
            val.__classType === 'REMOTE_REQUIRED'
        ) {
            if (val === null) return null;
            if (Array.isArray(val)) return val;


            const id = 'ref_' + (++this.refIdCounter);
            this.instanceRegistry.set(id, val);
            return { __type: 'REMOTE_REF', id } as RemoteRef;
        }

        if(val instanceof Response) {
            return {
                __type: 'CALLBACK_STREAMS',
                __specialType: 'Response',
                value: val.body,
                init: {
                    status: val.status,
                    statusText: val.statusText,
                    headers: Array.from(val.headers.entries())
                }
            };
        }

        if(
            val instanceof WritableStream
            || val instanceof TransformStream
        ) {
            return {
                __type: 'CALLBACK_STREAMS',
                __specialType: 'none',
                value: val
            };
        }
        return val;
    }


    private deserializeArgs(args: any[], usedAbortIds?: string[]) {
        return args.map(arg => {
            if (arg && arg.__type === 'CALLBACK_REF') {
                const cbRef = arg as CallbackRef;

                const cached = this.callbackWrapperCache.get(cbRef.id);
                if (cached) return cached;

                const wrapper = (...innerArgs: any[]) => {
                    // After terminate() the iframe is gone; posting would be a
                    // no-op and the promise would never settle, hanging callers
                    // (e.g. chat output dispatch) that await this callback.
                    if (this.terminated || (this.unloading && !this.invokingUnload) || !this.iframe?.contentWindow) {
                        const rejected = Promise.reject(new Error('Plugin sandbox terminated'));
                        // DOM notifications have no caller awaiting their callback.
                        void rejected.catch(() => {});
                        return rejected;
                    }
                    return new Promise((resolve, reject) => {
                        const reqId = 'cb_req_' + Math.random().toString(36).substring(2);
                        const abortListeners: Array<() => void> = [];
                        const dispose = () => abortListeners.forEach(remove => remove());
                        const signals = new Map<string, AbortSignal>();
                        const abortedIds = () => [...signals].filter(([, signal]) => signal.aborted).map(([id]) => id);
                        this.pendingCallbacks.set(reqId, { resolve, reject, dispose, abortedIds });
                        this.activityListener?.();
                        try {
                            // AbortSignal cannot be structured-cloned for postMessage.
                            // Convert to a serializable ref and forward abort events
                            // via a separate ABORT_SIGNAL message.
                            const sanitizedArgs = innerArgs.map(arg => {
                                if (arg instanceof AbortSignal) {
                                    const abortId = 'abort_' + Math.random().toString(36).substring(2);
                                    const ref: AbortSignalRef = {
                                        __type: 'ABORT_SIGNAL_REF',
                                        abortId,
                                        aborted: arg.aborted
                                    };
                                    signals.set(abortId, arg);
                                    if (!arg.aborted) {
                                        const forwardAbort = () => {
                                            try {
                                                this.iframe.contentWindow?.postMessage({
                                                    type: 'ABORT_SIGNAL',
                                                    abortId
                                                } as RpcMessage, '*');
                                            } catch (_) { /* iframe already removed */ }
                                        };
                                        arg.addEventListener('abort', forwardAbort, { once: true });
                                        abortListeners.push(() => arg.removeEventListener('abort', forwardAbort));
                                    }
                                    return ref;
                                }
                                return this.serialize(arg);
                            });

                            const message = {
                                type: 'INVOKE_CALLBACK',
                                id: cbRef.id,
                                reqId,
                                args: sanitizedArgs
                            };
                            const transferables = this.collectTransferables(message);
                            this.iframe.contentWindow?.postMessage(message, '*', transferables);
                        } catch (error) {
                            dispose();
                            this.pendingCallbacks.delete(reqId);
                            this.activityListener?.();
                            reject(error);
                        }
                    });
                };
                this.callbackWrapperCache.set(cbRef.id, wrapper);
                return wrapper;
            }
            if (arg && arg.__type === 'REMOTE_REF') {
                const remoteRef = arg as RemoteRef;
                const instance = this.instanceRegistry.get(remoteRef.id);
                if (instance) {
                    return instance;
                }
                throw new Error(`Remote instance ${remoteRef.id} not found or already released`);
            }
            if (arg && typeof arg === 'object' && arg.constructor === Object) {
                let out: any = null;
                for (const [key, val] of Object.entries<any>(arg)) {
                    if (val && val.__type === 'ABORT_SIGNAL_REF') {
                        if (!out) out = { ...arg };
                        const abortRef = val as AbortSignalRef, controller = new AbortController();

                        if (abortRef.aborted) controller.abort();
                        else this.abortControllers.set(abortRef.abortId, controller);

                        usedAbortIds?.push(abortRef.abortId);
                        out[key] = controller.signal;
                    }
                }
                if (out) return out;
            }
            return arg;
        });
    }

    private replaceStreamsWithPorts(obj: any, onAllStreamsFinished?: () => void): { result: any, ports: MessagePort[], cleanups: (() => void)[] } {
        const ports: MessagePort[] = [];
        const cleanups: (() => void)[] = [];
        let activeStreams = 0;
        if (!obj || typeof obj !== 'object') return { result: obj, ports, cleanups };

        const replace = (val: any): any => {
            if (!(val instanceof ReadableStream)) return val;

            const ch = new MessageChannel();
            ports.push(ch.port2);
            activeStreams++;

            const reader = val.getReader();
            let credits = 0;
            let reading = false;
            let finished = false;
            let unreadTimeout: ReturnType<typeof setTimeout>;

            const finish = () => {
                if (finished) return;
                finished = true;
                clearTimeout(unreadTimeout);
                ch.port1.onmessage = null;
                ch.port1.close();
                this.activeStreamCleanups.delete(cleanup);
                this.unreadStreamCleanups.delete(cleanup);
                activeStreams--;
                if (activeStreams === 0) {
                    onAllStreamsFinished?.();
                }
                this.activityListener?.();
            };

            const cleanup = () => {
                if (finished) return;
                reader.cancel().catch(() => {});
                finish();
            };
            this.activeStreamCleanups.add(cleanup);
            this.unreadStreamCleanups.add(cleanup);
            unreadTimeout = setTimeout(() => {
                try { ch.port1.postMessage({ done: true, error: 'Unread plugin response expired' }); } catch (_) {}
                cleanup();
            }, UNREAD_PLUGIN_STREAM_TIMEOUT_MS);
            this.activityListener?.();
            cleanups.push(cleanup);

            const pump = async () => {
                if (reading || finished) return;
                reading = true;
                try {
                    while (credits > 0 && !finished) {
                        credits--;
                        const { done, value } = await reader.read();
                        if (finished) return;
                        if (done) { ch.port1.postMessage({ done: true }); finish(); return; }
                        ch.port1.postMessage({ done: false, value });
                    }
                } catch (e) {
                    try { ch.port1.postMessage({ done: true, error: streamErrorMessage(e) }); } catch(_) {}
                    finish();
                } finally {
                    reading = false;
                }
            };

            ch.port1.onmessage = (e: MessageEvent) => {
                if (e.data?.cancel) {
                    reader.cancel().catch(() => {});
                    finish();
                } else if (e.data?.pull) {
                    clearTimeout(unreadTimeout);
                    if (this.unreadStreamCleanups.delete(cleanup)) this.activityListener?.();
                    credits++;
                    pump();
                }
            };

            return { __type: 'STREAM_PORT', portIndex: ports.length - 1 };
        };

        if (obj instanceof ReadableStream) return { result: replace(obj), ports, cleanups };
        if (obj.constructor === Object) {
            const out: any = {};
            for (const k of Object.keys(obj)) out[k] = replace(obj[k]);
            // Without streams the object is sent as it is, so references back to it stay intact.
            return { result: ports.length ? out : obj, ports, cleanups };
        }

        return { result: obj, ports, cleanups };
    }

    // Aborts reach the guest until every stream the callback returned has ended.
    private reconstructStreamsFromPorts(obj: any, ports: readonly MessagePort[], callback: PendingCallback): any {
        let openStreams = 0;

        const reconstruct = (val: any): any => {
            if (val?.__type !== 'STREAM_PORT' || typeof val.portIndex !== 'number') return val;

            const port = ports[val.portIndex];
            if (!port) throw new Error(`Stream port at index ${val.portIndex} not received`);

            const cleanups = this.activeStreamCleanups;
            let cleanup: (() => void) | null = null;
            const unregister = () => {
                if (cleanup) {
                    cleanups.delete(cleanup);
                    cleanup = null;
                    openStreams--;
                    if (openStreams === 0) callback.dispose();
                    this.activityListener?.();
                }
            };
            openStreams++;

            const activityChanged = () => this.activityListener?.();
            return new ReadableStream({
                start(controller) {
                    port.onmessage = (e: MessageEvent) => {
                        if (e.data.done) {
                            if (e.data.error) controller.error(new Error(e.data.error));
                            else controller.close();
                            port.onmessage = null;
                            port.close();
                            unregister();
                        } else {
                            controller.enqueue(e.data.value);
                        }
                    };
                    cleanup = () => {
                        controller.error(new Error('Sandbox terminated'));
                        port.onmessage = null;
                        port.close();
                        unregister();
                    };
                    cleanups.add(cleanup);
                    activityChanged();
                },
                pull() {
                    port.postMessage({ pull: true });
                },
                cancel() {
                    port.postMessage({ cancel: true, abortIds: callback.abortedIds() });
                    port.onmessage = null;
                    port.close();
                    unregister();
                }
            });
        };

        let result = obj;
        if (obj?.__type === 'STREAM_PORT') result = reconstruct(obj);
        else if (obj?.constructor === Object) {
            result = {};
            for (const k of Object.keys(obj)) result[k] = reconstruct(obj[k]);
        }
        if (openStreams === 0) callback.dispose();
        return result;
    }

    private disposeUndeliveredResult(result: any) {
        const streams = new Set<any>();
        const collect = (value: any) => {
            if (value instanceof Response) value = value.body;
            if (value instanceof ReadableStream || value instanceof WritableStream || value instanceof TransformStream) {
                streams.add(value);
            }
        };
        collect(result);
        if (result && result.constructor === Object) Object.values(result).forEach(collect);
        for (const stream of streams) {
            if (stream instanceof ReadableStream) void stream.cancel().catch(() => {});
            else if (stream instanceof WritableStream) void stream.abort().catch(() => {});
            else {
                void stream.readable.cancel().catch(() => {});
                void stream.writable.abort().catch(() => {});
            }
        }
    }

    private closeActiveStreams() {
        for (const cleanup of [...this.activeStreamCleanups]) {
            try { cleanup(); } catch(_) {}
        }
        this.activeStreamCleanups.clear();
    }

    public run(container: HTMLElement|HTMLIFrameElement, userCode: string, sourceLabel = 'anonymous') {
        if (this.terminated) throw new Error('Plugin sandbox terminated');
        if(container instanceof HTMLIFrameElement) {
            this.iframe = container;
        } else {
            this.iframe = document.createElement('iframe');
            container.appendChild(this.iframe);
        }

        this.iframe.style.width = "100%";
        this.iframe.style.height = "100%";
        this.iframe.style.border = "none";

        this.iframe.style.backgroundColor = "transparent";
        // A frame whose color scheme differs from its document's is painted opaque, so keep the
        // plugin document's default scheme instead of inheriting the app theme's.
        this.iframe.style.colorScheme = "normal";
        this.iframe.setAttribute('allowTransparency', 'true');
        this.iframe.setAttribute('data-risu-plugin-frame', '');

        this.iframe.sandbox.add('allow-scripts');
        this.iframe.sandbox.add('allow-modals')
        this.iframe.sandbox.add('allow-downloads')

        this.iframe.setAttribute('csp', this.csp);

        const messageHandler = async (event: MessageEvent) => {
            if (this.terminated || event.source !== this.iframe.contentWindow) return;
            const data = event.data as RpcMessage;
            const firstMessage = !this.frameMessageSeen;
            this.frameMessageSeen = true;
            if (!data || typeof data !== 'object' || Array.isArray(data)) return;

            // Only the frame's first script can send its first message, so a port sent later is the plugin's.
            if ((data.type as string) === 'RISU_PLUGIN_INPUT_PORT') {
                const port = event.ports[0];
                if (!firstMessage || !port) return;
                this.inputPort = port;
                port.onmessage = ({ data }) => {
                    if (!this.terminated && Number.isFinite(data)) this.userInputListener?.(data);
                };
                return;
            }

            if (data.type === 'PLUGIN_CONSOLE') {
                if (!Array.isArray(data.entries)) return;
                if (data.generation !== consoleLog.generation) {
                    // A frame can finish loading after its clear notification was sent.
                    this.iframe.contentWindow?.postMessage({ type: 'CLEAR_CONSOLE', generation: consoleLog.generation }, '*');
                    return;
                }
                for (const entry of data.entries.slice(0, 200)) {
                    if (!entry || !isConsoleLogLevel(entry.level) || typeof entry.message !== 'string') continue;
                    consoleLog.append(entry.level, sourceLabel, entry.message);
                }
                return;
            }

            if (data.type === 'PLUGIN_ERROR') {
                if (typeof data.error === 'string' && data.error.trim()) {
                    const message = `[${sourceLabel}] ${data.error.slice(0, 8192)}`;
                    if (isTauri) void recordNativeLogError(message).catch(() => {});
                }
                return;
            }


            if (data.type === 'CALLBACK_RETURN') {
                const req = this.pendingCallbacks.get(data.reqId!);
                if (req) {
                    if (data.error) {
                        req.dispose();
                        req.reject(new Error(data.error));
                    } else {
                        try {
                            req.resolve(this.reconstructStreamsFromPorts(data.result, event.ports, req));
                        } catch (e) {
                            req.dispose();
                            req.reject(e);
                        }
                    }
                    this.pendingCallbacks.delete(data.reqId!);
                    this.activityListener?.();
                }
                return;
            }

            if (data.type === 'ABORT_SIGNAL') {
                const controller = this.abortControllers.get(data.abortId!);
                if (controller) {
                    controller.abort();
                    this.abortControllers.delete(data.abortId!);
                }
                return;
            }


            if (data.type === 'RELEASE_INSTANCE') {
                if (data.id) this.instanceRegistry.delete(data.id!);
                if (Array.isArray(data.ids)) for (const id of data.ids) this.instanceRegistry.delete(id);
                return;
            }

            if (data.type === 'SCRIPT_SETTLED') {
                this.guestReportedSettled = true;
                this.reportScriptSettled();
                this.activityListener?.();
                return;
            }


            if (data.type === 'CALL_ROOT' || data.type === 'CALL_INSTANCE') {
                const response: RpcMessage = { type: 'RESPONSE', reqId: data.reqId };
                const usedAbortIds: string[] = [];
                let transferables: Transferable[] = [];
                let streamCleanups: (() => void)[] = [];

                const releaseAbortControllers = () => {
                    for (const id of usedAbortIds) this.abortControllers.delete(id);
                };

                const rollbackStreams = () => {
                    for (const cleanup of streamCleanups) {
                        try { cleanup(); } catch(_) {}
                    }
                    streamCleanups = [];
                };

                this.pendingHostCalls += 1;
                this.activityListener?.();
                const storageMutation = data.type === 'CALL_INSTANCE'
                    ? ['setItem', 'removeItem', 'clear'].includes(String(data.method))
                    : rootStorageMutations.has(String(data.method));
                if (storageMutation) this.pendingStorageMutations += 1;
                let args: any[] | undefined;
                try {

                    args = this.deserializeArgs(data.args || [], usedAbortIds) as any[];
                    const signalKey = data.type === 'CALL_ROOT' ? requestSignalKeys.get(String(data.method)) : undefined;
                    let downloadSignal: AbortSignal | undefined;
                    if (data.type === 'CALL_ROOT' && data.method === '_downloadFile' && this.download) {
                        const id = crypto.randomUUID();
                        const controller = new AbortController();
                        this.abortControllers.set(id, controller);
                        usedAbortIds.push(id);
                        downloadSignal = controller.signal;
                    }
                    if (signalKey && !args[1]?.[signalKey]) {
                        const id = crypto.randomUUID();
                        const controller = new AbortController();
                        this.abortControllers.set(id, controller);
                        usedAbortIds.push(id);
                        args[1] = { ...args[1], [signalKey]: controller.signal };
                    }
                    if (Array.isArray(data.argProvenance)) {
                        args.forEach((arg, index) => attachPluginReadProvenance(arg, data.argProvenance![index] ?? []));
                    }
                    let result: any;


                    if (data.type === 'CALL_ROOT') {
                        if (data.method === '_encodeCanvasWebp') {
                            if (!isTauri) throw new Error('Native WebP encoding is unavailable')
                            const { encodeNativeCanvasWebp } = await import('./nativeCanvasWebp')
                            result = await encodeNativeCanvasWebp(args[0], args[1], args[2], args[3], () => this.terminated);
                        } else if (downloadSignal) {
                            result = await this.download!(args[0], args[1], downloadSignal);
                        } else {
                            const fn = this.apiFactory[data.method!];
                            if (typeof fn !== 'function') throw new Error(`API method ${data.method} not found`);
                            result = await fn(...args);
                        }
                    } else {
                        const instance = this.instanceRegistry.get(data.id!);
                        if (!instance) throw new Error("Instance not found or released");
                        if (typeof instance[data.method!] !== 'function') throw new Error(`Method ${data.method} missing on instance`);
                        result = await instance[data.method!](...args);
                    }


                    if (this.terminated || !this.iframe.contentWindow) {
                        this.disposeUndeliveredResult(result);
                        return;
                    }
                    response.result = this.serialize(result);
                    response.provenance = collectPluginReadProvenance(result);
                    const { result: streamResult, ports: streamPorts, cleanups } = this.replaceStreamsWithPorts(response.result, releaseAbortControllers);
                    response.result = streamResult;
                    streamCleanups = cleanups;
                    transferables = this.collectTransferables(response, streamPorts);

                } catch (err: any) {
                    rollbackStreams();
                    delete response.result;
                    const method = typeof data.method === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,79}$/.test(data.method)
                        ? data.method : 'unknown';
                    response.error = `[Plugin API: ${method}] ` + (err?.message || String(err || "Host execution error"));
                    Object.assign(response, rpcErrorFields(err));
                } finally {
                    const savedTokens = (args ?? []).map((arg, index) =>
                        data.argProvenance?.[index]?.some(entry => !entry.path.length) ? undefined : getPluginReadToken(arg));
                    if (savedTokens.some(Boolean)) response.savedTokens = savedTokens;
                    if (streamCleanups.length === 0) releaseAbortControllers();
                    this.pendingHostCalls -= 1;
                    if (storageMutation && --this.pendingStorageMutations === 0) {
                        for (const resolve of this.storageDrainWaiters) resolve();
                        this.storageDrainWaiters.clear();
                    }
                    this.reportScriptSettled();
                    this.activityListener?.();
                }

                if (import.meta.env.DEV) {
                    console.log("Original request:", data);
                    console.log('Original response:', response, transferables);
                }
                const target = this.terminated ? null : this.iframe.contentWindow;
                if (!target) {
                    rollbackStreams();
                    return;
                }
                try {
                    target.postMessage(response, '*', transferables);
                } catch (error) {
                    rollbackStreams();
                    releaseAbortControllers();
                    try {
                        this.iframe.contentWindow?.postMessage({
                            type: 'RESPONSE',
                            reqId: data.reqId,
                            error: 'Failed to post message to iframe: ' + ((error as any)?.message || String(error || "Unknown error"))
                        }, '*');
                    } catch(_) {}
                    console.error('Failed to post message to iframe:', error);
                }
            }
        };

        this.messageHandlerRef = messageHandler;
        window.addEventListener('message', this.messageHandlerRef);
        this.disposeConsoleClear = consoleLog.onClear(generation => {
            this.iframe.contentWindow?.postMessage({ type: 'CLEAR_CONSOLE', generation }, '*');
        });


        const html = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="UTF-8">
        <meta http-equiv="Content-Security-Policy" content="${this.csp}" id="csp-meta">
        <script nonce="${this.nonce}">(${reportPluginFrameInput.toString()})(${listenForUserInput.toString()});</script>
      </head>
      <body>
        <style>
            body {
                background-color: transparent;
            }
        </style>
        <script nonce="${this.nonce}">
            document.querySelector('meta#csp-meta')?.remove();
            let consoleEntries = [];
            let consoleChars = 0;
            let consoleDropped = 0;
            let consoleTimer;
            let consoleGeneration = ${consoleLog.generation};
            window.addEventListener('message', event => {
                if (event.source !== parent || event.data?.type !== 'CLEAR_CONSOLE') return;
                consoleGeneration = event.data.generation;
                consoleEntries = [];
                consoleChars = consoleDropped = 0;
                clearTimeout(consoleTimer);
                consoleTimer = undefined;
            });
            const flushConsole = () => {
                clearTimeout(consoleTimer);
                consoleTimer = undefined;
                if (consoleDropped) consoleEntries.push({ level: 'warn', message: consoleDropped + ' console messages omitted' });
                const entries = consoleEntries;
                consoleEntries = [];
                consoleChars = consoleDropped = 0;
                if (entries.length) {
                    try { parent.postMessage({ type: 'PLUGIN_CONSOLE', entries, generation: consoleGeneration }, '*'); } catch (_) {}
                }
            };
            (${installConsoleCapture.toString()})(console, (level, message) => {
                while (consoleEntries.length && (consoleEntries.length >= 199 || consoleChars + message.length > 262144)) {
                    consoleChars -= consoleEntries.shift().message.length;
                    consoleDropped++;
                }
                consoleEntries.push({ level, message });
                consoleChars += message.length;
                consoleTimer ??= setTimeout(flushConsole, 100);
            });
            const reportedErrors = new WeakSet();
            const reportPluginError = (error) => {
                if (error && typeof error === 'object') {
                    if (reportedErrors.has(error)) return;
                    reportedErrors.add(error);
                }
                const parts = [];
                const seen = new Set();
                let current = error;
                while (current != null && parts.length < 5 && !seen.has(current)) {
                    seen.add(current);
                    try {
                        parts.push(current.message ? (current.name ? current.name + ': ' : '') + current.message : String(current));
                    } catch (_) { parts.push('Unprintable plugin error'); }
                    try { current = current.cause; } catch (_) { break; }
                }
                const message = parts.join('\\n').slice(0, 8192);
                try { console.error(message); } catch (_) {}
                flushConsole();
                try { parent.postMessage({ type: 'PLUGIN_ERROR', error: message }, '*'); } catch (_) {}
            };
            window.addEventListener('error', event => { if (event.error) reportPluginError(event.error); });
            window.addEventListener('unhandledrejection', event => reportPluginError(event.reason));
            (async () => {
                ${GUEST_BRIDGE_SCRIPT}
                ${isTauri ? `(${installCanvasWebpCompatibility.toString()})((data, width, height, quality) => window.risuai._encodeCanvasWebp(data, width, height, quality));` : ''}
                ${this.download ? `(${installWebviewBridge.toString()})((name, source) => window.risuai._downloadFile(name, source), reportPluginError);` : ''}
                    
                const settled = () => {
                    flushConsole();
                    try { parent.postMessage({ type: 'SCRIPT_SETTLED' }, '*'); } catch (_) {}
                };
                (async () => {
                    ${userCode}
                })().then(settled, error => { try { reportPluginError(error); } finally { settled(); } })
            })();
            //# sourceURL=risu-plugin-v3/${encodeURIComponent(sourceLabel)}.js
        </script>
      </body>
      </html>
    `;

        this.iframe.srcdoc = html;

        return () => {
            this.terminate();
        };
    }

    public terminate() {
        this.terminated = true;
        this.disposeConsoleClear?.();
        this.disposeConsoleClear = null;
        for (const controller of this.abortControllers.values()) controller.abort();
        if (this.messageHandlerRef) {
            window.removeEventListener('message', this.messageHandlerRef);
            this.messageHandlerRef = null;
        }
        this.inputPort?.close();
        this.inputPort = null;
        this.userInputListener = null;
        this.releaseSettledWaiters();
        if (this.iframe) {
            this.iframe.remove();
        }
        this.closeActiveStreams();
        this.instanceRegistry.clear();
        for (const pending of this.pendingCallbacks.values()) {
            pending.dispose();
            pending.reject(new Error('Plugin sandbox terminated'));
        }
        this.pendingCallbacks.clear();
        this.abortControllers.clear();
        this.callbackWrapperCache.clear();
        this.activityListener?.();
        this.activityListener = null;
    }
}
