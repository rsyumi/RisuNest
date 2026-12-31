import { userScriptConsole } from '../../userScriptConsole'
import { pluginStartupGate } from '../pluginStartupGate'
import { parseRisuChat } from '../parseRisuChat'
import { createPluginDeviceKeyspace } from '../pluginDeviceKeyspace'
import type { PluginOwnerStorage } from '../pluginStorageStore'
import { Mutex } from "src/ts/mutex";
import { allowedDbKeys, customProviderStore, getV2PluginAPIs, handlePluginInstallViaPlugin, pluginStorageStore, pluginV2, type PluginV2ProviderArgument, type PluginV2ProviderOptions, type PluginV2ProviderResult, type RisuPlugin } from "../plugins.svelte";
import { SandboxHost } from "./factory";
import { createPluginDownloadHandler } from './pluginDownload';
import { createPluginEmbeddingProcesser, EmbeddingIndex } from './embeddingIndex';
import { assertDbFieldFilter, dropFieldFilteredKeys, patchReadsDatabase, type DbFieldFilter, type DbPath } from './databaseFieldAccess';
import { attachPluginReadProvenance, getPluginReadToken } from '../pluginReadBaselines';
import { PLUGIN_STORAGE_INDEX_KEY, PLUGIN_STORAGE_LEGACY_MAP_KEY } from 'src/ts/process/coldPayloadExpansion';
import { findPluginPermissionUses, pluginPermissions, type PluginPermission } from './pluginPermissionUses';
import versionData from "../../../../version.json";
import { getDatabase } from "src/ts/storage/database.svelte";
import { isArchivedCharacter } from "src/ts/storage/workingSetCatalog";
import { SafeLocalPluginStorage, SafeLocalStorage, tagWhitelist } from "../pluginSafeClass";
import { beginPluginClaimSession, type PluginClaimSession } from "../pluginClaimSession";
import DOMPurify from 'dompurify';
import { additionalChatMenu, additionalFloatingActionButtons, additionalHamburgerMenu, additionalSettingsMenu, bodyIntercepterStore, chatPanelStore, DBState, selectedCharID, type MenuDef } from "src/ts/stores.svelte";
import { v4 } from "uuid";
import { alertConfirm, alertError, alertNormal, alertPluginPermissions } from "src/ts/alert";
import { language } from "src/lang";
import { checkCharOrder, downloadFile, forageStorage, getFetchLogs } from "src/ts/globalApi.svelte";
import { changeColorScheme, updateColorScheme, updateTextThemeAndCSS, type ColorScheme } from "src/ts/gui/colorscheme";
import { isThemeExcluded } from "src/ts/gui/receivedDisplaySettings";
import { isTauri } from "src/ts/platform";
import { get } from "svelte/store";
import { registerMCPModule, unregisterMCPModule } from "src/ts/process/mcp/pluginmcp";
import { getInlayAsset, getInlayAssetMetadata } from "src/ts/process/files/inlays";
import { galleryInlayItem } from "src/ts/gallery/inlayGalleryState";
import { getLLMCache, searchLLMCache } from "src/ts/translator/translator";
import { hasher } from "src/ts/parser/parser.svelte";
import { getPluginPermissionStore } from "src/ts/storage/nativePluginPermissions";
import { LLMFlags, LLMFormat, LLMProvider, LLMTokenizer, type LLMModel } from "src/ts/model/types";
import { sendChat as processSendChat, doingChat } from "src/ts/process/index.svelte";
import { reserveGeneration } from "src/ts/process/generationState";
import { beginGenerationEndRun, type GenerationEndRun } from "src/ts/process/generationEnd";
import { getModelInfo } from "src/ts/model/modellist";
import type { ModelModeExtended } from "src/ts/process/request/shared";
import { requestChatDataMain } from "src/ts/process/request/request";
import { holdModelCall } from "src/ts/process/generationBackground";
import { joinAbortSignals } from "src/ts/abortSignals";
import { getModuleLorebooks } from "src/ts/process/modules";
import { createInlayFromData } from "src/ts/process/files/inlays";
import {
    registerTTSPreprocessor,
    unregisterTTSPreprocessor,
    registerTTSPostprocessor,
    unregisterTTSPostprocessor,
    type BeforeTTSContext,
    type BeforeTTSResult,
    type AfterTTSContext,
    type AfterTTSResult,
    type TTSHookFn,
} from "src/ts/process/ttsHooks";
import {
    flushPendingDataLocally,
    assertPersistentMutationAllowed,
    getPersistentStorageAuthorityEpoch,
    acquireCompleteConversation,
    getPersistentDataRuntime,
    captureSelectedConversationTarget,
    getActiveConversationSession,
    getPersistentNavigationGeneration,
    invalidateActiveConversationSession,
    refreshSelectedConversationAfterReplacement,
} from "src/ts/storage/persistentDataRuntime.svelte";
import type { CompleteConversationLease } from "src/ts/storage/activeWorkingSet.svelte";
import { getPersistentRevision, commitPersistentUnitIntent } from "src/ts/storage/persistentDataRuntime.svelte";
import { invalidatePluginDeviceKeyspaces } from '../pluginDeviceKeyspace';
import { appendCurrentConversationMessage } from "src/ts/conversationMutations";
import {
    registerChatOutputListener,
    removeChatOutputListener,
    type ChatOutputListener,
    type ChatOutputListenerOptions,
} from '../pluginChatOutputListeners'
import {
    createProductionPluginDatabaseAccess,
    linkPluginQueryAbortSignals,
    type PluginDatabaseAccess,
    type PluginCharacterQuery,
    type PluginConversationMessageQuery,
    type PluginConversationQuery,
    type PluginFullObjectCallContext,
} from "../pluginDatabaseAccess";
import { createRisunestPrivateApi } from './risunestPrivateApi';
import { createRisunestHostMethods } from '../risunestHostMethods';
import { chatViewEvents } from '../chatViewHost.svelte';
import { generationEndEvents } from '../generationEndHost';
import { conversationPatchAccess } from '../conversationPatchHost';
import { hostToolBridge, registerOwnedPluginMCP } from '../hostToolHost';
import { additionalMessageButtons, normalizeMessageButtonRoles, type MessageButtonDef, type MessageButtonTarget } from '../messageButtons.svelte';
import { recordPluginProvider } from '../pluginProviderOwners';
import { createProviderReporter, type PluginGeneration } from '../../network/generationRequests'
import { recordUserInput } from '../pluginReloadActivity';

/*
    V3 API for RisuAI Plugins

    Before adding new APIs here, please check the limitations

    - APIs must be a functions
        - If you want nested objects, first add as a plain function, `_getPluginStorage` for example
            And add it too _getAliases function ({'pluginStorage':{'getItem': '_getPluginStorage', ... }})
            This will make pluginStorage.getItem() work in plugins
        - If you need constants, use _getPropertiesForInitialization to set them up
            For example apiVersion and apiVersionCompatibleWith are set this way,
            Accessable in plugins as risuai.apiVersion
    - APIs must return, or accept as parameters, only the following types:
        - Serializable data (string, number, boolean, null, array, object)
        - Class instances marked with __classType = 'REMOTE_REQUIRED'
        - Callback functions (only as parameters)
        - Note that Class or Callbacks inside arrays or objects are not supported
*/

// Listeners by receiver plugin name, then channel name.
const pluginChannel = new Map<string, Map<string, Function>>();

function allowsIPC(allowedIPC: readonly string[] | undefined, pluginName: string): boolean {
    return !!allowedIPC && (allowedIPC.includes(pluginName) || allowedIPC.includes('*'));
}
type TrackedEventListener = {
    target: EventTarget
    type: string
    listener: EventListenerOrEventListenerObject
    options: boolean | AddEventListenerOptions
}
const documentEventListeners: TrackedEventListener[] = [];
// One access object per plugin. The owner is fixed here, so no call a plugin
// makes can widen past its own rows.
const pluginDatabaseAccessByOwner = new Map<string, PluginDatabaseAccess>()

function getPluginDatabaseAccess(owner: string, storage: PluginOwnerStorage): PluginDatabaseAccess {
    const access = createProductionPluginDatabaseAccess({
        owner,
        getPersistentRevision,
        commitPersistentUnitIntent,
        flushPendingData: flushPendingDataLocally,
        assertPersistentMutationAllowed,
        getStorageAuthorityEpoch: getPersistentStorageAuthorityEpoch,
        getCompatibilityDatabase: () => DBState.db,
        getSelectedCharacterId: () =>
            getDatabase().characters[get(selectedCharID)]?.chaId ?? null,
        getLiveRuntime: () => getPersistentDataRuntime(),
        captureSelectedConversationTarget,
        acquireCompleteConversation,
        refreshSelectedConversationAfterReplacement,
        invalidateActiveConversationSession,
        reportIdentityReplacementRejected: (diagnostic) => {
            console.warn('Plugin full-object identity replacement rejected', diagnostic)
        },
        getNavigationGeneration: getPersistentNavigationGeneration,
        storageObservation: storage.observation,
        readPluginStorageSnapshot: () => storage.snapshot(),
        prepareAuthoritativeDatabaseUpdate: async (database) => {
            if (!Object.prototype.hasOwnProperty.call(database, 'plugins')) return database
            return {
                ...database,
                plugins: await handlePluginInstallViaPlugin(database.plugins as RisuPlugin[], owner, 'setDatabase'),
            }
        },
        snapshot: <T>(value: T) => $state.snapshot(value) as T,
    })
    pluginDatabaseAccessByOwner.set(owner, access)
    return access
}

// A plugin frame keeps its initial document, the plugin source included, in srcdoc, and
// removing the attribute reloads the frame. Serialize an inert copy without it instead.
function serializeWithoutSrcdoc(element: HTMLElement, outer: boolean): string {
    if (!element.hasAttribute('srcdoc') && !element.querySelector('[srcdoc]')) {
        return outer ? element.outerHTML : element.innerHTML;
    }
    const copy = document.implementation.createHTMLDocument('').importNode(element, true);
    copy.removeAttribute('srcdoc');
    copy.querySelectorAll('[srcdoc]').forEach(node => node.removeAttribute('srcdoc'));
    return outer ? copy.outerHTML : copy.innerHTML;
}

class SafeElement {
    #element: HTMLElement;
    #eventTarget: EventTarget;
    __classType = 'REMOTE_REQUIRED' as const;

    constructor(element: HTMLElement) {
        if(element.getAttribute('freezed')){
            throw new Error("This element cannot be accessed by SafeELement")
        }
        this.#element = element;
        this.#eventTarget = element;
    }

    protected setEventTarget(target: EventTarget): void {
        this.#eventTarget = target;
    }

    /** The live element behind a SafeElement or SafeDocument, for host-side readers. */
    static unwrap(value: unknown): HTMLElement | null {
        return value instanceof SafeElement ? value.#element : null;
    }

    public appendChild(child: SafeElement) {
        this.#element.appendChild(child.#element);
    }

    public removeChild(child: SafeElement) {
        this.#element.removeChild(child.#element);
    }

    public replaceChild(newChild: SafeElement, oldChild: SafeElement) {
        this.#element.replaceChild(newChild.#element, oldChild.#element);
    }

    public replaceWith(newElement: SafeElement) {
        this.#element.replaceWith(newElement.#element);
    }

    public cloneNode(deep: boolean = false): SafeElement {
        const cloned = this.#element.cloneNode(deep);
        return new SafeElement(cloned as HTMLElement);
    }

    public prepend(child: SafeElement) {
        this.#element.prepend(child.#element);
    }

    public remove() {
        this.#element.remove();
    }

    public innerText(): string {
        return this.#element.innerText;
    }

    public textContent(): string | null {
        return this.#element.textContent;
    }

    public setTextContent(value: string) {
        this.#element.textContent = value;
    }

    public setInnerText(value: string) {
        this.#element.innerText = value;
    }


    public setAttribute(name: string, value: string) {
        if(!name.startsWith('x-')){
            throw new Error("Can only set attributes starting with 'x-' for security reasons. for other attributes, use dedicated methods.");
        }
        this.#element.setAttribute(name, value);
    }
    public getAttribute(name: string): string | null {
        if(!name.startsWith('x-')){
            throw new Error("Can only get attributes starting with 'x-' for security reasons. for other attributes, use dedicated methods.");
        }
        return this.#element.getAttribute(name);
    }
    public setStyle(property: string, value: string) {
        (this.#element.style as any)[property] = value;
    }
    public getStyle(property: string): string {
        return (this.#element.style as any)[property];
    }
    public getStyleAttribute(): string {
        return this.#element.getAttribute('style') || '';
    }
    public setStyleAttribute(value: string) {
        this.#element.setAttribute('style', value);
    }
    public addClass(className: string) {
        // 
        this.#element.classList.add(className);
    }
    public removeClass(className: string) {
        // 
        this.#element.classList.remove(className);
    }
    public setClassName(className: string){
        this.#element.className = className
    }
    public getClassName(){
        return this.#element.className
    }
    public hasClass(className: string): boolean {
        //We don't need to check the className here since we're just checking
        return this.#element.classList.contains(className);
    }
    public focus() {
        this.#element.focus();
    }
    public getChildren(): SafeClassArray<SafeElement> {
        const children: SafeElement[] = [];
        this.#element.childNodes.forEach(node => {
            if(node instanceof HTMLElement) {
                children.push(new SafeElement(node));
            }
        });
        return new SafeClassArray<SafeElement>(children);
    }
    public getParent(): SafeElement | null {
        if(this.#element.parentElement) {
            return new SafeElement(this.#element.parentElement);
        }
        return null;
    }
    public getInnerHTML(): string {
        return serializeWithoutSrcdoc(this.#element, false);
    }
    public getOuterHTML(): string {
        return serializeWithoutSrcdoc(this.#element, true);
    }
    public clientHeight(): number {
        return this.#element.clientHeight;
    }
    public clientWidth(): number {
        return this.#element.clientWidth;
    }
    public clientTop(): number {
        return this.#element.clientTop;
    }
    public clientLeft(): number {
        return this.#element.clientLeft;
    }
    public nodeName(): string {
        return this.#element.nodeName;
    }
    public nodeType(): number {
        return this.#element.nodeType;
    }
    public querySelectorAll(selector: string): SafeClassArray<SafeElement> {
        const nodeList = this.#element.querySelectorAll(selector);
        const elements: SafeElement[] = [];
        nodeList.forEach(node => {
            if(node instanceof HTMLElement) {
                elements.push(new SafeElement(node));
            }
        });
        return new SafeClassArray<SafeElement>(elements);
    }
    public querySelector(selector: string): SafeElement | null {
        const element = this.#element.querySelector(selector);
        if(element instanceof HTMLElement) {
            return new SafeElement(element);
        }
        return null;
    }
    public getElementById(id: string): SafeElement | null {
        const element = this.querySelector('#' + id);
        return element;
    }
    public getElementsByClassName(className: string): SafeClassArray<SafeElement> {
        return this.querySelectorAll('.' + className);
    }
    public getClientRects(): DOMRectList {
        return this.#element.getClientRects();
    }
    public getBoundingClientRect(): DOMRect {
        return this.#element.getBoundingClientRect();
    }
    public setInnerHTML(value: string) {
        const san = DOMPurify.sanitize(value);
        this.#element.innerHTML = san;
    }
    public setOuterHTML(value: string) {
        const san = DOMPurify.sanitize(value);
        this.#element.outerHTML = san;
    }
    public scrollIntoView(options?: boolean | ScrollIntoViewOptions) {
        this.#element.scrollIntoView(options);
    }
    #eventIdMap = new Map<string, TrackedEventListener>()

    #trackEventListener(id: string, type: string, listener: EventListenerOrEventListenerObject, options: AddEventListenerOptions): void {
        const tracked: TrackedEventListener = { target: this.#eventTarget, type, listener, options }
        this.#eventIdMap.set(id, tracked)
        documentEventListeners.push(tracked)
        tracked.target.addEventListener(tracked.type, tracked.listener, tracked.options)
    }

    public async addEventListener(type:string, listener: (event: any) => void, options?: boolean | AddEventListenerOptions):Promise<string> {
        const realOptions = typeof options === 'boolean' ? { capture: options } : options || {};

        //allowed with unlimited
        const allowedDocumentEventListeners = [
            'click',
            'dblclick',
            'contextmenu',
            'mousedown',
            'mouseup',
            'mousemove',
            'mouseover',
            'mouseleave',
            'pointercancel',
            'pointerdown',
            'pointerenter',
            'pointerleave',
            'pointermove',
            'pointerout',
            'pointerover',
            'pointerup',
            'scroll',
            'scrollend'
        ]

        //allowed, but it has fingerprinting issues,
        //so it will be delayed random ms.
        const allowedDelayedEventListeners = [
            'keydown',
            'keyup',
            'keypress'
        ]

        const id = v4()

        const trimEvent = (event: MouseEvent | KeyboardEvent | Event) => {
            if(event instanceof MouseEvent){
                return {
                    type: event.type,
                    clientX: event.clientX,
                    clientY: event.clientY,
                    button: event.button,
                    buttons: event.buttons,
                    altKey: event.altKey,
                    ctrlKey: event.ctrlKey,
                    shiftKey: event.shiftKey,
                    metaKey: event.metaKey,
                }
            }
            else if(event instanceof KeyboardEvent){
                return {
                    type: event.type,
                    key: event.key,
                    code: event.code,
                    repeat: event.repeat,
                    altKey: event.altKey,
                    ctrlKey: event.ctrlKey,
                    shiftKey: event.shiftKey,
                    metaKey: event.metaKey,
                }
            }
            else{
                return {
                    type: event.type
                }
            }

        }

        if(allowedDocumentEventListeners.includes(type)){
            const modifiedListener = (event: any) => {
                listener(trimEvent(event))
            }
            this.#trackEventListener(id, type, modifiedListener, realOptions)
            return id;
        }
        else if(allowedDelayedEventListeners.includes(type)){
            const modifiedListener = (event: any) => {
                let delay = 0;
                try {
                    delay = (crypto.getRandomValues(new Uint32Array(1))[0] / 100) % 100; //0-99 ms              
                } catch (error) {}
                setTimeout(() => {
                    listener(trimEvent(event));
                }, delay);
            }
            this.#trackEventListener(id, type, modifiedListener, realOptions)
            return id;
        }
        else{
            throw new Error(`Event listener of type '${type}' is not allowed for security reasons.`);
        }        
    }

    // type and options stay in the signature for compatibility. The DOM ignores a removal
    // whose type or capture differs from the registration, so the recorded one is replayed.
    public removeEventListener(type:string, id:string, options?: boolean | EventListenerOptions) {
        const tracked = this.#eventIdMap.get(id);
        if(tracked){
            tracked.target.removeEventListener(tracked.type, tracked.listener, tracked.options);
            const idx = documentEventListeners.indexOf(tracked);
            if(idx !== -1) documentEventListeners.splice(idx, 1);
            this.#eventIdMap.delete(id);
        }
    }

    public matches (selector: string): boolean {
        return this.#element.matches(selector);
    }
}

class SafeDocument extends SafeElement {
    __classType = 'REMOTE_REQUIRED' as const;
    constructor(document: Document) {
        super(document.documentElement);
        this.setEventTarget(document);
    }
    createElement(tagName: string): SafeElement {
        if(!tagWhitelist.includes(tagName.toLowerCase())) {
            console.warn(`Creation of <${tagName}> elements is restricted. Creating a <div> instead.`);
            tagName = 'div';
        }
        if(tagName.toLowerCase() === 'a'){
            console.warn(`<a> can be created but href attribute cannot be set directly for security reasons. Use .createAnchorElement(href: string) to create safe anchor elements.`);
        }
        const element = document.createElement(tagName);
        return new SafeElement(element);
    }
    createAnchorElement(href: string): SafeElement {
        const anchor = document.createElement('a');
        try {
            const url = new URL(href);
            if(url.protocol !== 'http:' && url.protocol !== 'https:'){
                throw new Error("Invalid protocol");
            }
            anchor.setAttribute('href', url.toString());
        } catch (error) {
            console.warn(`Invalid URL provided for anchor element: ${href}. Setting href to '#' instead.`);
            anchor.setAttribute('href', '#');
        }
        return new SafeElement(anchor);
    }
}

type SafeMutationRecordObject = {
    type: string;
    target: SafeElement;
    addedNodes: SafeElement[];
    removedNodes: SafeElement[];
}

class SafeClassArray<T> {
    #items: T[];
    __classType = 'REMOTE_REQUIRED' as const;
    constructor(items: T[] = []) {
        this.#items = items;
    }
    at(index: number): T {
        return this.#items.at(index);
    }
    length(): number {
        return this.#items.length;
    }
    push(item: T) {
        this.#items.push(item);
    }
}

class SafeMutationRecord{
    __classType = 'REMOTE_REQUIRED' as const;
    #type: string;
    #target: SafeElement;
    #addedNodes: SafeClassArray<SafeElement>;
    #removedNodes: SafeClassArray<SafeElement>;
    constructor(type: string, target: SafeElement, addedNodes: SafeElement[], removedNodes: SafeElement[]) {
        this.#type = type;
        this.#target = target;
        this.#addedNodes = new SafeClassArray<SafeElement>(addedNodes);
        this.#removedNodes = new SafeClassArray<SafeElement>(removedNodes);
    }
    getType(): string {
        return this.#type;
    }
    getTarget(): SafeElement {
        return this.#target;
    }
    getAddedNodes(): SafeClassArray<SafeElement> {
        return this.#addedNodes;
    }
    getRemovedNodes(): SafeClassArray<SafeElement> {
        return this.#removedNodes;
    }
}

type SafeMutationCallback = (mutations: SafeClassArray<SafeMutationRecord>) => void;

class SafeMutationObserver {
    #observer: MutationObserver;
    __classType = 'REMOTE_REQUIRED' as const;
    constructor(callback: SafeMutationCallback) {
        this.#observer = new MutationObserver((mutations) => {
            const safeMutations: SafeMutationRecordObject[] = mutations.flatMap(mutation => {
                const target = mutation.target.nodeType === Node.ELEMENT_NODE
                    ? mutation.target
                    : mutation.target.parentElement;
                if(!target){
                    return [];
                }

                const elementMapHelper = (nodeList: NodeList): SafeElement[] => {
                    const elements: SafeElement[] = [];
                    nodeList.forEach(node => {
                        if(node instanceof HTMLElement) {
                            elements.push(new SafeElement(node));
                        }
                    })
                    return elements;
                }

                return [{
                    type: mutation.type,
                    target: new SafeElement(target as HTMLElement),
                    addedNodes: elementMapHelper(mutation.addedNodes),
                    removedNodes: elementMapHelper(mutation.removedNodes)

                }]
            })

            const safeClassed = new SafeClassArray<SafeMutationRecord>([]);
            for(const record of safeMutations){
                safeClassed.push(new SafeMutationRecord(
                    record.type,
                    record.target,
                    record.addedNodes,
                    record.removedNodes,
                ));
            }
            callback(safeClassed);
        });
    }

    observe(element:SafeElement, options: MutationObserverInit) {
        const identifier = v4();
        element.setAttribute('x-identifier', identifier);
        const rawElement = document.querySelector(`[x-identifier="${identifier}"]`) as HTMLElement;
        if(rawElement){
            this.#observer.observe(rawElement, options);
            element.setAttribute('x-identifier', '');
        }
    }

    disconnect() {
        this.#observer.disconnect();
    }

}

const pluginUnloadCallbacks: Map<string, Function[]> = new Map();
const pluginGuestUnloadCallbacks = new Map<string, Function[]>();

const addPluginUnloadCallback = (pluginName: string, callback: Function) => {
    if(!pluginUnloadCallbacks.has(pluginName)){
        pluginUnloadCallbacks.set(pluginName, []);
    }
    pluginUnloadCallbacks.get(pluginName)?.push(callback);
}

const makeMenuUnloadCallback = (menuId:string, menuStore: MenuDef[]) =>{
    return () => {
        const index = menuStore.findIndex(item => item.id === menuId);
        if(index !== -1){
            menuStore.splice(index, 1);
        }
    }
}

const removeChatPanel = (id: string) => {
    const index = chatPanelStore.findIndex(item => item.id === id);
    if(index !== -1){
        chatPanelStore.splice(index, 1);
    }
}

const removePluginChatPanels = (pluginName: string) => {
    for(let i = chatPanelStore.length - 1; i >= 0; i--){
        if(chatPanelStore[i].pluginName === pluginName){
            chatPanelStore.splice(i, 1);
        }
    }
}

const unloadV3Plugin = async (pluginName: string) => {
    const instance = v3PluginInstances.find(p => p.name === pluginName);
    instance?.host.beginUnload?.();
    const guestCallbacks = pluginGuestUnloadCallbacks.get(pluginName) ?? [];
    pluginGuestUnloadCallbacks.delete(pluginName);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
        if (guestCallbacks.length > 0) {
            const settled = Promise.allSettled(guestCallbacks.map(async (callback) =>
                instance?.host.invokeUnloadCallback ? instance.host.invokeUnloadCallback(callback) : callback()));
            await Promise.race([settled, new Promise<void>(resolve => { timeout = setTimeout(resolve, 1000); })]);
        }
    } finally {
        clearTimeout(timeout);
        // Keep DOM and permission access available until the guest finishes its cleanup.
        const callbacks = pluginUnloadCallbacks.get(pluginName) ?? [];
        pluginUnloadCallbacks.delete(pluginName);
        await Promise.allSettled(callbacks.map(async callback => callback()));
        instance?.host.terminate();
        pluginGuestUnloadCallbacks.delete(pluginName);
        await instance?.host.drainStorageMutations?.();
        pluginDatabaseAccessByOwner.get(pluginName)?.closeReadBaselines?.();
        pluginDatabaseAccessByOwner.delete(pluginName);
        const index = v3PluginInstances.indexOf(instance);
        if (index >= 0) v3PluginInstances.splice(index, 1);
        notifyPluginActivity();
    }
}

const patchReadOnlyPaths: DbPath[] = [
    ['plugins'],
    ['pluginCustomStorage', PLUGIN_STORAGE_INDEX_KEY],
    ['pluginCustomStorage', PLUGIN_STORAGE_LEGACY_MAP_KEY],
]

const permissionWrites = new Mutex()
let permissionEpoch = 0
const periodicPermissions = new Set<PluginPermission>(['db', 'dbWrite', 'replacer', 'provider', 'embedding', 'inlay', 'hostTools', 'screenCapture'])
const permissionReconfirmInterval = 7 * 24 * 60 * 60 * 1000
interface PluginPermissionContext {
    name: string
    script: string
    hash: Promise<string>
    signal: AbortSignal
    epoch: number
    decisions: Map<PluginPermission, { granted: boolean; grantedAt: number }>
    pending: Map<PluginPermission, Promise<boolean>>
    /** Keeps one permission dialog open per plugin, so a question waits for the one that may answer it. */
    prompts: Mutex
}

export async function resetAllPluginPermissions() {
    permissionEpoch++
    await permissionWrites.runExclusive(() => getPluginPermissionStore().clearAll())
}

type PluginV3ProviderOptions = PluginV2ProviderOptions & {
    risunestRequestLog?: boolean
    model?: LLMModel
}

export const customV3ProviderMetaStore:LLMModel[] = []

const getPluginPermission = async (context: PluginPermissionContext, permissionDesc: PluginPermission) => {
    if (context.signal.aborted) return false
    if (context.epoch !== permissionEpoch) {
        context.decisions.clear()
        context.pending.clear()
        context.prompts = new Mutex()
        context.epoch = permissionEpoch
    }
    const decided = currentPermissionDecision(context, permissionDesc)
    if (decided !== undefined) return decided

    // Parallel calls from one plugin share the question until the answer is recorded.
    const pending = context.pending.get(permissionDesc)
    if (pending) return pending
    const answer = resolvePluginPermission(context, permissionDesc)
    context.pending.set(permissionDesc, answer)
    try {
        return await answer
    } finally {
        // A reset can start a fresh question while the previous one is open.
        if (context.pending.get(permissionDesc) === answer) context.pending.delete(permissionDesc)
    }
}

/** The answer that still applies in this run, or `undefined` when the stored grant or the user decides. */
function currentPermissionDecision(context: PluginPermissionContext, permission: PluginPermission): boolean | undefined {
    const cached = context.decisions.get(permission)
    if (!cached) return undefined
    const expired = cached.granted && periodicPermissions.has(permission)
        && Date.now() - cached.grantedAt >= permissionReconfirmInterval
    return expired ? undefined : cached.granted
}

/** When each permission that needs no question was granted; 0 for one that never expires. */
async function readSavedGrants(context: PluginPermissionContext, requested: PluginPermission[]) {
    const pluginHash = await context.hash
    const permissions = getPluginPermissionStore()
    return permissionWrites.runExclusive(async () => {
        const saved = new Map<PluginPermission, number>()
        for (const permission of requested) {
            const periodic = periodicPermissions.has(permission)
            const grantedAt = periodic ? await permissions.lastGrantAt(context.name, permission) : 0
            if (periodic && (!grantedAt || Date.now() - grantedAt >= permissionReconfirmInterval)) continue
            if (await permissions.isGranted(pluginHash, permission)) saved.set(permission, grantedAt ?? 0)
        }
        return saved
    })
}

async function resolvePluginPermission(context: PluginPermissionContext, permissionDesc: PluginPermission) {
    const epoch = permissionEpoch
    const isCurrent = () => !context.signal.aborted && epoch === permissionEpoch
    // `requestPluginPermission` passes on any string the plugin sends.
    if (!pluginPermissions.includes(permissionDesc)) return false
    const grantedAt = (await readSavedGrants(context, [permissionDesc])).get(permissionDesc)
    if (!isCurrent()) return false
    if (grantedAt !== undefined) {
        context.decisions.set(permissionDesc, { granted: true, grantedAt })
        return true
    }
    return context.prompts.runExclusive(async () => {
        // The dialog this question waited for can have listed and answered it.
        if (!isCurrent()) return false
        const decided = currentPermissionDecision(context, permissionDesc)
        if (decided !== undefined) return decided
        const permissions = await listPromptPermissions(context, permissionDesc)
        if (!isCurrent()) return false
        return askPluginPermissions(context, epoch, permissions, permissionDesc)
    })
}

/** The requested permission and the undecided ones the plugin's code refers to. */
async function listPromptPermissions(context: PluginPermissionContext, requested: PluginPermission) {
    const later = [...findPluginPermissionUses(context.script)].filter(permission =>
        permission !== requested && currentPermissionDecision(context, permission) === undefined)
    const saved = await readSavedGrants(context, later)
    return pluginPermissions.filter(permission =>
        permission === requested || (later.includes(permission) && !saved.has(permission)))
}

/** The question for a prompt that asks one thing. */
const pluginPermissionConsent: Record<PluginPermission, () => string> = {
    fetchLogs: () => language.fetchLogConsent,
    db: () => language.getFullDatabaseConsent,
    dbWrite: () => language.dbWriteConsent,
    mainDom: () => language.mainDomAccessConsent,
    replacer: () => language.replacerPermissionConsent,
    provider: () => language.providerPermissionConsent,
    sendChat: () => language.sendChatConsent,
    embedding: () => language.embeddingConsent,
    inlay: () => language.inlayPermissionConsent,
    hostTools: () => language.hostToolPermissionConsent,
    screenCapture: () => language.screenCaptureConsent,
}

/** Asks about every listed permission in one dialog and returns the answer for `requested` once it is stored. */
async function askPluginPermissions(context: PluginPermissionContext, epoch: number, permissions: PluginPermission[], requested: PluginPermission) {
    const isCurrent = () => !context.signal.aborted && epoch === permissionEpoch
    const answers = permissions.length === 1
        ? [await alertConfirm(pluginPermissionConsent[permissions[0]]().replace('{}', context.name))]
        : await alertPluginPermissions({
            pluginName: context.name,
            permissions: permissions.map(permission => language.risuNest.pluginPermissions.items[permission]),
        })
    const granted = permissions.filter((_, index) => answers[index])
    const grantedAt = Date.now()
    const pluginHash = await context.hash
    const store = getPluginPermissionStore()
    // A grant that cannot be stored stays undecided and leaves the other answers standing.
    const failures = new Map<PluginPermission, unknown>()
    await permissionWrites.runExclusive(async () => {
        for (const permission of granted) {
            if (!isCurrent()) return
            try {
                // The grant goes last, so changed code never holds one beside the time its earlier version was approved.
                if (periodicPermissions.has(permission)) await store.recordGrant(context.name, permission, grantedAt)
                await store.grant(pluginHash, permission)
            } catch (error) {
                failures.set(permission, error)
                if (permission !== requested) console.error(`Could not store the ${permission} permission of ${context.name}`, error)
            }
        }
    })
    if (!isCurrent()) return false
    for (const permission of permissions) {
        if (!failures.has(permission)) context.decisions.set(permission, { granted: granted.includes(permission), grantedAt })
    }
    if (failures.has(requested)) throw failures.get(requested)
    return granted.includes(requested)
}

const urlBlacklist = ['risuai.xyz', 'risuai.net', 'sionyw.com']

function assertPluginRequestUrlAllowed(url: string): void {
    if (typeof url !== 'string') throw new Error('Invalid URL')
    // `http:host/path` is relative to a page of the same scheme but absolute for a native request, so both hosts are checked.
    const hostnames = [undefined, document.baseURI].flatMap((base) => {
        try {
            // Trailing DNS root dots do not change the destination domain.
            return [new URL(url, base).hostname.toLowerCase().replace(/\.+$/, '')]
        } catch {
            return []
        }
    })
    if (!hostnames.length) throw new Error('Invalid URL')
    const blocked = urlBlacklist.find((domain) =>
        hostnames.some((hostname) => hostname === domain || hostname.endsWith(`.${domain}`)),
    )
    if (blocked) {
        throw new Error(
            `Requests to ${blocked} are blocked for security reasons.`,
        )
    }
}

const authorizationHeaders = [
    'x-api-key',
    'authorization',
    'proxy-authorization',
]

function throwIfPluginReadAborted(signal: AbortSignal): void {
    if (!signal.aborted) return
    throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
}

const makeRisuaiAPIV3 = (
    iframe: HTMLIFrameElement,
    plugin: RisuPlugin,
    claimSession: { current: PluginClaimSession | null } = { current: null },
) => {

    const oldApis = getV2PluginAPIs();
    // Every storage entry point below is bound to this plugin's name, which the
    // host reads from the installed banner. The guest cannot reach the binding.
    const ownedPluginStorage = pluginStorageStore.forOwner(plugin.name)
    const ownedDeviceStorage = createPluginDeviceKeyspace(plugin.name)
    const ownedSafeLocalStorage = new SafeLocalStorage(plugin.name, ownedDeviceStorage)
    const pluginLifetime = new AbortController()
    const providerReporter = createProviderReporter(pluginLifetime.signal)
    const databaseAccess = getPluginDatabaseAccess(plugin.name, ownedPluginStorage)
    const permissionContext: PluginPermissionContext = {
        name: plugin.name,
        script: plugin.script,
        hash: hasher(new TextEncoder().encode(plugin.script)),
        signal: pluginLifetime.signal,
        epoch: permissionEpoch,
        decisions: new Map(),
        pending: new Map(),
        prompts: new Mutex(),
    }
    // An unload waits for the write calls in flight, so they stop waiting for the answer when it starts.
    const writePermissionUntilUnload = (permissionDesc: PluginPermission) => new Promise<boolean>((resolve, reject) => {
        const unloaded = () => resolve(false)
        pluginLifetime.signal.addEventListener('abort', unloaded, { once: true })
        getPluginPermission(permissionContext, permissionDesc)
            .then(resolve, reject)
            .finally(() => pluginLifetime.signal.removeEventListener('abort', unloaded))
    })
    const hasDatabaseWritePermission = async () => {
        const authority = getPersistentStorageAuthorityEpoch()
        const granted = await writePermissionUntilUnload('dbWrite')
        if (!granted || pluginLifetime.signal.aborted) return false
        assertPersistentMutationAllowed(authority)
        return true
    }
    const risunest = createRisunestPrivateApi({
        databaseAccess,
        patchAccess: conversationPatchAccess,
        hostTools: hostToolBridge.forPlugin(plugin.name),
        chatView: chatViewEvents.forOwner(plugin.name),
        generationEnd: generationEndEvents.forOwner(plugin.name),
        hasDatabasePermission: () => getPluginPermission(permissionContext, 'db'),
        hasDatabaseWritePermission,
        hasHostToolPermission: () => getPluginPermission(permissionContext, 'hostTools'),
        lifetimeSignal: pluginLifetime.signal,
    })
    const risunestHost = createRisunestHostMethods({
        pluginName: plugin.name,
        databaseAccess,
        hasDatabasePermission: () => getPluginPermission(permissionContext, 'db'),
        hasDatabaseWritePermission,
        lifetimeSignal: pluginLifetime.signal,
        iframe,
        resolveElement: (value) => SafeElement.unwrap(value),
        hasMainDomPermission: () => getPluginPermission(permissionContext, 'mainDom'),
        hasScreenCapturePermission: () => getPluginPermission(permissionContext, 'screenCapture'),
        hasFetchLogsPermission: () => getPluginPermission(permissionContext, 'fetchLogs'),
    })
    const fullObjectContext = (): PluginFullObjectCallContext => ({
        pluginName: plugin.name,
        signal: pluginLifetime.signal,
    })
    const getCompleteCurrentCharacter = () =>
        databaseAccess.getFullObjectSnapshotStream({}, fullObjectContext())
    // A write the user declines is skipped, and the call still resolves.
    const withDbWrite = <A extends unknown[]>(write: (...args: A) => unknown) =>
        async (...args: A): Promise<void> => {
            if (!(await hasDatabaseWritePermission())) return
            await write(...args)
        }
    const withoutFieldFilteredKeys = async (
        database: Record<string, unknown>,
        apiName: string,
        write: (database: Record<string, unknown>) => unknown,
    ) => {
        const { db, dropped } = dropFieldFilteredKeys(database)
        for (const key of dropped) {
            console.warn(`Plugin "${plugin.name}" attempted to write field-filtered "${key}" using ${apiName}. The change was ignored. Use patchDatabase for partial updates.`)
        }
        // The copy stands for the plugin's object, which keeps the read or the save it comes from.
        const moveToken = (from: unknown, to: unknown) => {
            const token = from === to ? undefined : getPluginReadToken(from)
            if (token) attachPluginReadProvenance(to, [{ path: [], token }])
        }
        moveToken(database, db)
        await write(db)
        moveToken(db, database)
    }
    const setCompleteCurrentCharacter = withDbWrite((character: unknown) =>
        databaseAccess.setCurrentCharacter(
            character as any,
            fullObjectContext(),
        ))
    addPluginUnloadCallback(plugin.name, () => {
        pluginLifetime.abort()
        databaseAccess.closeReadBaselines?.()
        ownedPluginStorage.dispose()
        ownedDeviceStorage.dispose()
    })
    return {

        //Old APIs from v2.1
        risuFetch: (url, options) => {
            console.error(`[DEPRECATION WARNING] risuFetch is deprecated and will be removed in future versions. Please use nativeFetch instead.`)
            assertPluginRequestUrlAllowed(url)
            //scan headers
            const headers = options?.headers || {};
            for(const headerName in headers){
                if(authorizationHeaders.includes(headerName.toLowerCase())){
                    console.warn(`Request contains potentially sensitive header '${headerName}'. handling of such headers may be changed to only work with nativeFetch.`);
                }
            }
            return oldApis.risuFetch(url, options?.chatId ? { ...options, chatId: undefined } : options);
        },
        nativeFetch: (url, options) => {
            assertPluginRequestUrlAllowed(url)
            //scan headers
            const headers = options?.headers || {};
            for(const headerName in headers){
                if(authorizationHeaders.includes(headerName.toLowerCase())){
                    console.warn(`Request contains potentially sensitive header '${headerName}'. handling of such headers may be changed to use server-side approch with write-only api access in the future for better security.`);
                }
            }
            return oldApis.nativeFetch(url, options?.chatId ? { ...options, chatId: undefined } : options);
        },
        getChar: getCompleteCurrentCharacter,
        setChar: setCompleteCurrentCharacter,
        addProvider: (name: string, func: (arg: PluginV2ProviderArgument, abortSignal?: AbortSignal) => Promise<PluginV2ProviderResult>, options?: PluginV3ProviderOptions) => {
            console.warn(`[WARN] addProvider is a powerful API that can potentially be unsafe if used incorrectly. addProvider's functionality might be limited or changed in future updates to ensure security. please use other APIs if possible.`);
            if (pluginLifetime.signal.aborted) return
            const provider: (typeof pluginV2.providers extends Map<string, infer V> ? V : never) = async (arg, abortSignal, admit, log) => {
               const epoch = permissionEpoch
               const allowed = await getPluginPermission(permissionContext, 'provider');
               if(!allowed || pluginLifetime.signal.aborted){
                   return { success: false, content: language.pluginProviderPermissionDenied };
               }
               abortSignal?.throwIfAborted()
               if (admit) {
                   await admit()
                   abortSignal.throwIfAborted()
                   if (pluginLifetime.signal.aborted || epoch !== permissionEpoch) {
                       return { success: false, content: language.pluginProviderPermissionDenied }
                   }
               }
               //mode is overridden to v3, due to vulnerabilities using mode.
               //Alternative to mode will be added in future
               arg.mode = 'v3'
               if (log) {
                   const metadata: PluginGeneration = { name: options?.model?.name || name, plugin: plugin.name, reportsRequests: options?.risunestRequestLog === true }
                   log.provider = metadata
                   if (metadata.reportsRequests) {
                       return providerReporter.run(log.generationId, metadata, abortSignal,
                           () => epoch === permissionEpoch && pluginV2.providers.get(name) === provider,
                           scope => {
                               const args = { ...arg, risunestRequestScope: scope }
                               return func(args, abortSignal)
                           })
                   }
               }
               return await func(arg, abortSignal);
            }
            pluginV2.providers.set(name, provider)
            pluginV2.providerOptions.set(name, options ?? {})
            recordPluginProvider(name, plugin.name)
            customProviderStore.update((names) => names.includes(name) ? names : [...names, name])

            const modelData:LLMModel = {
                id: `pluginmodel:::${name}`,
                name: options?.model?.name ?? name,
                shortName: options?.model?.shortName ?? name,
                fullName: options?.model?.fullName ?? name,
                internalID: options?.model?.internalID ?? `pluginmodel:::${name}`,
                provider: LLMProvider.AsIs,
                format: LLMFormat.Plugin,
                flags: options?.model?.flags ?? [LLMFlags.hasFullSystemPrompt],
                parameters: options?.model?.parameters ?? ['temperature', 'top_p', 'frequency_penalty', 'presence_penalty', 'repetition_penalty', 'min_p', 'top_a', 'top_k', 'thinking_tokens'],
                tokenizer:options?.model?.tokenizer ??  LLMTokenizer.Unknown
            }
            const index = customV3ProviderMetaStore.findIndex((model) => model.id === modelData.id)
            if (index < 0) customV3ProviderMetaStore.push(modelData)
            else customV3ProviderMetaStore[index] = modelData
            addPluginUnloadCallback(plugin.name, () => {
                if (pluginV2.providers.get(name) !== provider) return
                pluginV2.providers.delete(name)
                pluginV2.providerOptions.delete(name)
                customProviderStore.update((names) => names.filter((value) => value !== name))
                const index = customV3ProviderMetaStore.indexOf(modelData)
                if (index >= 0) customV3ProviderMetaStore.splice(index, 1)
            })
        },
        addTTSPreprocessor: async (
            func: TTSHookFn<BeforeTTSContext, BeforeTTSResult>,
        ) => {
            registerTTSPreprocessor(func);
            addPluginUnloadCallback(plugin.name, () => unregisterTTSPreprocessor(func));
        },
        addTTSPostprocessor: async (
            func: TTSHookFn<AfterTTSContext, AfterTTSResult>,
        ) => {
            registerTTSPostprocessor(func);
            addPluginUnloadCallback(plugin.name, () => unregisterTTSPostprocessor(func));
        },
        addRisuScriptHandler: oldApis.addRisuScriptHandler,
        removeRisuScriptHandler: oldApis.removeRisuScriptHandler,
        addRisuReplacer: async (name:string,func:Function) => {
            //permission check for replacer
            const conf = await getPluginPermission(permissionContext, 'replacer');
            if(!conf){
                return;
            }
            if (pluginLifetime.signal.aborted) return
            oldApis.addRisuReplacer(name, func as any);
            addPluginUnloadCallback(plugin.name, () => oldApis.removeRisuReplacer(name, func as any));
        },
        removeRisuReplacer: oldApis.removeRisuReplacer,
        addRisuChatListener: async (mode:'output', func:Function, options?: ChatOutputListenerOptions) => {
            if (mode !== 'output') throw (`chat listener mode ${mode} not found`)
            //permission check, lets use same as replacer
            const conf = await getPluginPermission(permissionContext, 'replacer');
            if(!conf){
                return;
            }
            if (pluginLifetime.signal.aborted) return
            const listener = func as ChatOutputListener
            registerChatOutputListener(pluginV2.chatOutput, listener, options)
            addPluginUnloadCallback(plugin.name, () => removeChatOutputListener(
                pluginV2.chatOutput,
                listener,
            ));
        },
        removeRisuChatListener: (mode:'output', func:Function) => {
            if (mode !== 'output') throw (`chat listener mode ${mode} not found`)
            removeChatOutputListener(pluginV2.chatOutput, func as ChatOutputListener)
        },
        setDatabaseLite: withDbWrite((database: Record<string, unknown>) =>
            withoutFieldFilteredKeys(database, 'setDatabaseLite', (db) => databaseAccess.setDatabaseLite(db, allowedDbKeys))),
        setDatabase: withDbWrite((database: Record<string, unknown>) =>
            withoutFieldFilteredKeys(database, 'setDatabase', (db) => databaseAccess.setDatabase(db, allowedDbKeys))),
        loadPlugins: oldApis.loadPlugins,
        readImage: (path: string) => oldApis.readImage(path, { background: true }),
        readInlay: async (id: string) => {
            const conf = await getPluginPermission(permissionContext, 'inlay');
            if(!conf){
                return null;
            }
            const asset = await getInlayAsset(id, { background: true });
            const metadata = asset && await getInlayAssetMetadata(id);
            const created = metadata && galleryInlayItem(metadata).sortTime;
            return created ? { ...asset, created } : asset;
        },
        saveAsset: oldApis.saveAsset,
        //Same functionality, but new implementation
        getDatabase: async (includeOnly:string[]|'all' = 'all', options?: DbFieldFilter) => {
            // A malformed filter throws before the permission prompt, so the plugin author sees it.
            assertDbFieldFilter(options, allowedDbKeys)
            const conf = await getPluginPermission(permissionContext, 'db');
            if(!conf){
                return null;
            }
            const access = databaseAccess
            const needsCharacters = includeOnly === 'all' || includeOnly.includes('characters')
            if (!needsCharacters) return access.getDatabaseSnapshot(includeOnly, allowedDbKeys, options)
            return {
                __type: 'IFRAME_OBJECT_STREAM',
                value: await access.getDatabaseSnapshotStream(includeOnly, allowedDbKeys, options),
            }
        },
        patchDatabase: async (operations: unknown) => {
            if (patchReadsDatabase(operations) && !(await writePermissionUntilUnload('db'))) return false
            if (!(await hasDatabaseWritePermission())) return false
            await databaseAccess.patchDatabase(operations, {
                allowedKeys: allowedDbKeys,
                readOnlyPaths: patchReadOnlyPaths,
            }, fullObjectContext())
            return true
        },
        queryCharacters: async (input?: PluginCharacterQuery) => {
            const allowed = await getPluginPermission(permissionContext, 'db')
            return allowed ? databaseAccess.queryCharacters(input) : null
        },
        queryConversations: async (input: PluginConversationQuery) => {
            const allowed = await getPluginPermission(permissionContext, 'db')
            return allowed ? databaseAccess.queryConversations(input) : null
        },
        queryConversationMessages: async (input: PluginConversationMessageQuery) => {
            const linked = linkPluginQueryAbortSignals(input.signal, pluginLifetime.signal)
            try {
                throwIfPluginReadAborted(linked.signal)
                const allowed = await getPluginPermission(permissionContext, 'db')
                throwIfPluginReadAborted(linked.signal)
                if (!allowed) return null
                const result = await databaseAccess.queryConversationMessages({
                    ...input,
                    signal: linked.signal,
                })
                throwIfPluginReadAborted(linked.signal)
                return result
            } finally {
                linked.dispose()
            }
        },
        risunestReadConversationContext: (input?: unknown) =>
            risunest.readConversationContext(input),
        risunestPatchConversation: (input?: unknown) =>
            risunest.patchConversation(input),
        risunestReportProviderRequest: providerReporter.report,
        risunestListHostTools: () =>
            risunest.listHostTools(),
        risunestCallHostTool: (input?: unknown) =>
            risunest.callHostTool(input),
        risunestOnChatView: (callback?: unknown) =>
            risunest.onChatView(callback),
        risunestOnGenerationEnd: (callback?: unknown) =>
            risunest.onGenerationEnd(callback),
        ...risunestHost.methods,

        installPlugin: (plugins: RisuPlugin[]) => handlePluginInstallViaPlugin(plugins, plugin.name, 'installPlugin'),

        // --- Color Scheme APIs ---
        changeColorScheme: (name: string) => {
            assertPersistentMutationAllowed()
            changeColorScheme(name)
        },
        setColorScheme: (scheme: ColorScheme) => {
            assertPersistentMutationAllowed()
            scheme = $state.snapshot(scheme)
            const requiredKeys = ['bgcolor','darkbg','borderc','selected','draculared','textcolor','textcolor2','darkBorderc','darkbutton','type'] as const
            for (const key of requiredKeys) {
                if (typeof (scheme as any)[key] !== 'string') {
                    throw new Error(`Invalid color scheme: missing or invalid '${key}'`)
                }
            }
            if (scheme.type !== 'light' && scheme.type !== 'dark') {
                throw new Error('Invalid color scheme type: must be "light" or "dark"')
            }
            const db = DBState.db
            db.colorSchemeName = 'custom'
            db.customColorScheme = scheme
            db.colorScheme = scheme
            updateColorScheme()
        },
        getColorScheme: () => {
            const db = DBState.db
            return {
                name: db.colorSchemeName,
                scheme: $state.snapshot(db.colorScheme)
            }
        },

        // --- Text Theme APIs ---
        changeTextTheme: (name: string) => {
            assertPersistentMutationAllowed()
            if (!['standard','highcontrast'].includes(name)) {
                throw new Error(`Invalid text theme: ${name}`)
            }
            const db = DBState.db
            db.textTheme = name
            if (!isThemeExcluded()) updateTextThemeAndCSS()
        },
        setCustomTextTheme: (theme: {
            FontColorStandard: string,
            FontColorBold: string,
            FontColorItalic: string,
            FontColorItalicBold: string,
            FontColorQuote1: string,
            FontColorQuote2: string
        }) => {
            assertPersistentMutationAllowed()
            theme = $state.snapshot(theme)
            const requiredKeys = ['FontColorStandard','FontColorBold','FontColorItalic','FontColorItalicBold','FontColorQuote1','FontColorQuote2'] as const
            for (const key of requiredKeys) {
                if (typeof (theme as any)[key] !== 'string') {
                    throw new Error(`Invalid text theme: missing or invalid '${key}'`)
                }
            }
            const db = DBState.db
            db.textTheme = 'custom'
            db.customTextTheme = theme
            if (!isThemeExcluded()) updateTextThemeAndCSS()
        },
        getTextTheme: () => {
            const db = DBState.db
            return {
                name: db.textTheme,
                customTheme: $state.snapshot(db.customTextTheme)
            }
        },

        //Deprecated APIs from v2.1
        //Use getArgument / setArgument instead if possible
        getArg: (arg: string) => {
            if (arg.split('::')[0] !== plugin.name) {
                console.warn('getArg: arguments belong to another plugin')
                return undefined
            }
            return oldApis.getArg(arg)
        },
        setArg: (arg: string, value: string | number) => {
            if (arg.split('::')[0] !== plugin.name) {
                console.warn('setArg: arguments belong to another plugin')
                return
            }
            return oldApis.setArg(arg, value)
        },

        //New APIs for v3
        getArgument: async (key:string) => {
            const db = getDatabase()
            for (const p of db.plugins) {
                if (p.name === plugin.name) {
                    return p.realArg[key];
                }
            }
        },
        setArgument: async (key:string, value:string) => {
            assertPersistentMutationAllowed()
            const db = getDatabase();
            for (const p of db.plugins) {
                if (p.name === plugin.name) {
                    p.realArg[key] = value;
                }
            }
        },
        createInlay: async (data: Uint8Array | string, options?: { name?: string }) => {
            if(typeof data !== 'string' && !(data instanceof Uint8Array)){
                throw new Error('data must be a Uint8Array or an image data URI string')
            }
            const conf = await writePermissionUntilUnload('inlay');
            if(!conf){
                return null;
            }
            return await createInlayFromData(data, options?.name, pluginLifetime.signal)
        },
        getCharacterFromIndex: (index:number) => {
            return databaseAccess.getFullObjectSnapshotStream(
                { characterIndex: index }, fullObjectContext(),
            )
        },
        setCharacterToIndex: withDbWrite((index:number, char:any) => {
            return databaseAccess.setCharacterToIndex(
                index,
                char,
                fullObjectContext(),
            )
        }),
        getChatFromIndex: (characterIndex:number, chatIndex:number) => {
            return databaseAccess.getFullObjectSnapshotStream(
                { characterIndex, chatIndex },
                fullObjectContext(),
            )
        },
        parseRisuChat: (text: string, options?: Parameters<typeof parseRisuChat>[1]) =>
            parseRisuChat(text, options, pluginLifetime.signal),
        setChatToIndex: withDbWrite((characterIndex:number, chatIndex:number, chat:any) => {
            return databaseAccess.setChatToIndex(
                characterIndex,
                chatIndex,
                chat,
                fullObjectContext(),
            )
        }),
        getCurrentCharacterIndex: () => {
            const selected = get(selectedCharID)
            if (selected < 0) return selected
            // Plugins see one ordered list without archived characters, so the
            // selected position is counted in that list.
            let position = 0
            for (let index = 0; index < selected; index += 1) {
                const character = DBState.db.characters[index]
                if (character && !isArchivedCharacter(character)) position += 1
            }
            return position
        },
        getCurrentChatIndex: () => {
            const db = DBState.db
            const charId = get(selectedCharID)
            return db.characters[charId].chatPage
        },
        getCurrentLorebookEntries: () => {
            const charId = get(selectedCharID)
            const char = DBState.db.characters[charId]
            if(!char){
                return []
            }
            const page = char.chatPage
            const characterLore = char.globalLore ?? []
            const chatLore = char.chats?.[page]?.localLore ?? []
            const moduleLore = getModuleLorebooks()
            return $state.snapshot(characterLore.concat(chatLore).concat(moduleLore))
        },
        //New names for character APIs, to match API naming conventions
        getCharacter: getCompleteCurrentCharacter,
        setCharacter: setCompleteCurrentCharacter,

        showContainer: (
            //more types may be added in future
            type: 'fullscreen' = 'fullscreen'
        ) => {
            risunestHost.floating.stop();
            iframe.style.display = "block";
            
            switch(type) {
                case 'fullscreen': {
                    //move iframe to body if not already there
                    if(iframe.parentElement !== document.body) {
                        document.body.appendChild(iframe);
                    }

                    //Make iframe cover whole screen
                    iframe.style.position = "fixed";
                    iframe.style.top = "0";
                    iframe.style.left = "0";
                    iframe.style.width = "100%";
                    iframe.style.height = "100%";
                    iframe.style.border = "none";
                    iframe.style.zIndex = "1000";
                    break;
                }
                default: {
                    return
                }
            }
        },
        hideContainer: () => {
            risunestHost.floating.stop();
            iframe.style.display = "none";
        },
        getRootDocument: async () => {
            const conf = await getPluginPermission(permissionContext, 'mainDom');
            if(!conf){
                return null;
            }
            return new SafeDocument(document);
        },
        registerSetting: (
            name:string,
            callback: any,
            icon:string = '',
            iconType:'html'|'img'|'none' = 'none',
            id?:string
        ) => {
            if(iconType !== 'html' && iconType !== 'img' && iconType !== 'none'){
                throw new Error("iconType must be 'html', 'img' or 'none'");
            }
            if(typeof name !== 'string' || name.trim() === ''){
                throw new Error("name must be a non-empty string");
            }
            const menuId = id || v4()
            const menuDef:MenuDef = {
                id: menuId,
                name,
                icon,
                iconType,
                callback
            }
            const existingIndex = additionalSettingsMenu.findIndex(item => item.id === menuId)
            if(existingIndex !== -1){
                additionalSettingsMenu[existingIndex] = menuDef
                addPluginUnloadCallback(
                    plugin.name,
                    makeMenuUnloadCallback(menuId, additionalSettingsMenu)
                )
                return {id: menuId}
            }
            additionalSettingsMenu.push(menuDef)
            addPluginUnloadCallback(
                plugin.name,
                makeMenuUnloadCallback(menuId, additionalSettingsMenu)
            )
            return {id: menuId};
        },
        registerBodyIntercepter: async (callback: (body: any, type: string) => any) => {

            if(await getPluginPermission(permissionContext, 'replacer') === false){
                return null;
            }
            
            const id = v4();
            bodyIntercepterStore.push({
                id,
                callback
            })
            addPluginUnloadCallback(plugin.name, () => {
                const index = bodyIntercepterStore.findIndex(item => item.id === id);
                if(index !== -1){
                    bodyIntercepterStore.splice(index, 1);
                }
            })
            return {id:id};
        },
        
        unregisterBodyIntercepter: (id: string) => {
            const index = bodyIntercepterStore.findIndex(item => item.id === id);
            if(index !== -1){
                bodyIntercepterStore.splice(index, 1);
            }
        },
            
        registerButton: (
            arg: {
                name: string,
                icon: string,
                iconType: 'html'|'img'|'none',
                location?: 'action'|'chat'|'hamburger'|'message',
                id?: string,
                roles?: ('user'|'char')[]
            },
            callback: (target?: MessageButtonTarget) => void
        ) => {
            if (!arg || typeof arg !== 'object' || Array.isArray(arg)) {
                throw new Error('registerButton: first argument must be an options object');
            }
            let { name, icon, iconType, location, id: providedId } = arg;
            location = location || 'action';
            if(iconType !== 'html' && iconType !== 'img' && iconType !== 'none'){
                throw new Error("iconType must be 'html', 'img' or 'none'");
            }
            if(typeof name !== 'string' || name.trim() === ''){
                throw new Error("name must be a non-empty string");
            }
            if(typeof icon !== 'string'){
                throw new Error("icon must be a string");
            }
            const id = providedId || v4()
            const menuDef:MessageButtonDef = {
                name,
                icon,
                iconType,
                callback,
                id,
                roles: normalizeMessageButtonRoles(arg.roles)
            }

            const buttonStores = [additionalFloatingActionButtons, additionalHamburgerMenu, additionalChatMenu, additionalMessageButtons]
            for(const store of buttonStores){
                const existingIndex = store.findIndex(item => item.id === id)
                if(existingIndex !== -1){
                    store[existingIndex] = menuDef
                    addPluginUnloadCallback(
                        plugin.name,
                        makeMenuUnloadCallback(id, store)
                    )
                    return {id}
                }
            }

            switch(location){
                case 'action':{
                    additionalFloatingActionButtons.push(menuDef)
                    addPluginUnloadCallback(
                        plugin.name,
                        makeMenuUnloadCallback(menuDef.id, additionalFloatingActionButtons)
                    )
                    break
                }
                case 'hamburger':{
                    additionalHamburgerMenu.push(menuDef)
                    addPluginUnloadCallback(
                        plugin.name,
                        makeMenuUnloadCallback(menuDef.id, additionalHamburgerMenu)
                    )
                    break
                }
                case 'chat':{
                    additionalChatMenu.push(menuDef)
                    addPluginUnloadCallback(
                        plugin.name,
                        makeMenuUnloadCallback(menuDef.id, additionalChatMenu)
                    )
                    break
                }
                case 'message':{
                    additionalMessageButtons.push(menuDef)
                    addPluginUnloadCallback(
                        plugin.name,
                        makeMenuUnloadCallback(menuDef.id, additionalMessageButtons)
                    )
                    break
                }
                default:{
                    throw new Error("Invalid location for button")
                }
            }
            return {id};
        },
        setChatPanel: (
            content: string | null,
            options: {
                id?: string,
                className?: string,
            } = {}
        ) => {
            const id = options.id || `${plugin.name}:default`;

            if(content === null || content === ''){
                removeChatPanel(id);
                return {id};
            }

            if(typeof content !== 'string'){
                throw new Error("content must be a string or null");
            }

            const panel = {
                id,
                pluginName: plugin.name,
                html: DOMPurify.sanitize(content),
                className: typeof options.className === 'string'
                    ? DOMPurify.sanitize(options.className, {ALLOWED_TAGS: [], ALLOWED_ATTR: []})
                    : undefined,
            }

            const existingIndex = chatPanelStore.findIndex(item => item.id === id);
            if(existingIndex !== -1){
                chatPanelStore[existingIndex] = panel;
            }
            else{
                chatPanelStore.push(panel);
            }
            addPluginUnloadCallback(plugin.name, () => removePluginChatPanels(plugin.name));
            return {id};
        },
        registerMCP: async (...args: Parameters<typeof registerMCPModule>) => {
            if (pluginLifetime.signal.aborted) throw new Error('Plugin sandbox terminated');
            const dispose = await registerOwnedPluginMCP(plugin.name, ...args);
            if (pluginLifetime.signal.aborted) dispose();
            else addPluginUnloadCallback(plugin.name, dispose);
        },
        unregisterMCP: unregisterMCPModule,
        unregisterUIPart: (id: string) => {
            const removeFromMenuStore = (menuStore: MenuDef[]) => {
                const index = menuStore.findIndex(item => item.id === id);
                if(index !== -1){
                    menuStore.splice(index, 1);
                }
            }

            removeFromMenuStore(additionalSettingsMenu);
            removeFromMenuStore(additionalFloatingActionButtons);
            removeFromMenuStore(additionalHamburgerMenu);
            removeFromMenuStore(additionalChatMenu);
            removeFromMenuStore(additionalMessageButtons);
            removeChatPanel(id);
            risunest.unregisterUIPart(id);
        },
        log: (message:string) => {
            userScriptConsole.log(`[RisuAI Plugin: ${plugin.name}] ${message}`);
        },
        createMutationObserver(callback: SafeMutationCallback): SafeMutationObserver {
            const observer = new SafeMutationObserver(callback)
            addPluginUnloadCallback(plugin.name, () => {
                observer.disconnect()
            })
            return observer
        },
        onUnload: (callback: () => void) => {
            const callbacks = pluginGuestUnloadCallbacks.get(plugin.name) ?? [];
            callbacks.push(callback);
            pluginGuestUnloadCallbacks.set(plugin.name, callbacks);
        },
        getFetchLogs: async () => {
            const unsafeFetchLog = getFetchLogs()
            const conf = await getPluginPermission(permissionContext, 'fetchLogs');
            if(!conf){
                return null;
            }
            return unsafeFetchLog.map(log => {

                const url = new URL(log.url);
                return {
                    url: url.origin + url.pathname,
                    body: log.body,
                    status: log.status,
                    response: log.response,
                }
            })
        },

        alert: (msg:string) => {
            return alertNormal(msg)
        },
        alertConfirm: (msg:string) => {
            return alertConfirm(msg)
        },
        alertError: (msg:string) => {
            return alertError(msg)
        },
        getRuntimeInfo: () => {
            return {
                app: {
                    id: 'risunest',
                    version: versionData.version,
                },
                apiVersion: "3.0",
                platform: isTauri ? 'tauri' : 'web',
                saveMethod:
                    isTauri ? 'tauri' :
                    forageStorage.isAccount ? 'account' :
                    'local',
                structuredLocalPluginStorage: isTauri,
            }
        },
        getLocalPluginStorage: () => {
            return new SafeLocalPluginStorage(plugin.name, ownedDeviceStorage)
        },
        checkCharOrder: checkCharOrder,
        requestPluginPermission: (permission:string) => {
            return getPluginPermission(permissionContext, permission as any);
        },
        //Internal use APIs
        // Global aliases the guest installs through initOldApiGlobal(). The list is
        // explicit so host API changes cannot silently alter the guest globals.
        _getOldKeys: () => {
            return [
                'risuFetch',
                'nativeFetch',
                'getArg',
                'getChar',
                'setChar',
                'addProvider',
                'addRisuScriptHandler',
                'removeRisuScriptHandler',
                'addRisuReplacer',
                'removeRisuReplacer',
                'addRisuChatListener',
                'removeRisuChatListener',
                'onUnload',
                'setArg',
                'safeLocalStorage',
                'apiVersion',
                'apiVersionCompatibleWith',
                'getDatabase',
                'pluginStorage',
                'setDatabaseLite',
                'setDatabase',
                'loadPlugins',
                'readImage',
                'saveAsset',
            ]
        },
        _getPropertiesForInitialization: () => {
            const v = {
                apiVersion: "3.0",
                apiVersionCompatibleWith: ["3.0"],
            } as any;

            v.list = Object.keys(v);
            
            return v;
        },
        _getPluginStorage: async (key: string) => {
            const own = await ownedPluginStorage.getItem(key)
            if (own !== null && own !== undefined) return own
            return (await claimSession.current?.claim(key)) ?? null
        },
        _setPluginStorage: (key: string, value: unknown) =>
            ownedPluginStorage.setItem(key, value),
        _removePluginStorage: (key: string) => ownedPluginStorage.removeItem(key),
        _clearPluginStorage: () => ownedPluginStorage.clear(),
        _keyPluginStorage: (index: number) => ownedPluginStorage.key(index),
        _keysPluginStorage: () => ownedPluginStorage.keys(),
        _lengthPluginStorage: () => ownedPluginStorage.length(),
        _getSafeLocalStorage: (key: string) => ownedSafeLocalStorage.getItem(key),
        _setSafeLocalStorage: (key: string, value: string) =>
            ownedSafeLocalStorage.setItem(key, value),
        _removeSafeLocalStorage: (key: string) => ownedSafeLocalStorage.removeItem(key),
        _clearSafeLocalStorage: () => ownedSafeLocalStorage.clear(),
        _keySafeLocalStorage: (index: number) => ownedSafeLocalStorage.key(index),
        _keysSafeLocalStorage: () => ownedSafeLocalStorage.keys(),
        _lengthSafeLocalStorage: () => ownedSafeLocalStorage.length(),
        searchTranslationCache: async (partialKey: string) => {
            return searchLLMCache(partialKey)
        },
        getTranslationCache: async (key: string) => {
            return getLLMCache(key)
        },
        _getAliases: () => {
            return {
                'pluginStorage':{
                    'getItem': '_getPluginStorage',
                    'setItem': '_setPluginStorage',
                    'removeItem': '_removePluginStorage',
                    'clear': '_clearPluginStorage',
                    'key': '_keyPluginStorage',
                    'keys': '_keysPluginStorage',
                    'length': '_lengthPluginStorage',
                },
                'safeLocalStorage':{
                    'getItem': '_getSafeLocalStorage',
                    'setItem': '_setSafeLocalStorage',
                    'removeItem': '_removeSafeLocalStorage',
                    'clear': '_clearSafeLocalStorage',
                    'key': '_keySafeLocalStorage',
                    'keys': '_keysSafeLocalStorage',
                    'length': '_lengthSafeLocalStorage',
                }
            }
        },
        runLLMModel: async (options: {
            mode: ModelModeExtended
            messages: OpenAIChat[]
            staticModel?: string
            allowPlugins?: boolean
            abortSignal?: AbortSignal
        }) => {
            const linked = options.abortSignal
                ? joinAbortSignals([options.abortSignal, pluginLifetime.signal])
                : { signal: pluginLifetime.signal, dispose() {} }
            return holdModelCall(signal => requestChatDataMain({
                formated: options.messages,
                bias: {},
                staticModel: options.staticModel,

                // Calls into plugin-provided models are blocked by default to
                // guard against accidental IPC loops between provider plugins.
                // Plugin authors who need to reach the user's plugin-supplied
                // main or auxiliary model (e.g. a TTS preprocessor that
                // rewrites text with the configured otherAx model) can opt in
                // explicitly with `allowPlugins: true`, accepting responsibility
                // for avoiding provider-to-provider call loops.
                blockPlugins: !options.allowPlugins,
            }, options.mode, signal), linked.signal).then(response => {
                // A streamed answer can still be cancelled while it is read.
                if (response.type !== 'streaming') linked.dispose()
                return response
            }, error => {
                linked.dispose()
                throw error
            })
        },
        sendChat: async (message: string) => {
            const authorityEpoch = getPersistentStorageAuthorityEpoch();
            assertPersistentMutationAllowed(authorityEpoch);
            const navigationGeneration = getPersistentNavigationGeneration();
            const initialCharacter = DBState.db.characters[get(selectedCharID)];
            const characterId = initialCharacter?.chaId;
            const conversationId = initialCharacter?.chats[initialCharacter.chatPage]?.id;
            const isCurrentTarget = () => {
                const current = DBState.db.characters[get(selectedCharID)];
                return getPersistentNavigationGeneration() === navigationGeneration &&
                    current?.chaId === characterId &&
                    current?.chats[current.chatPage]?.id === conversationId;
            };
            const conf = await getPluginPermission(permissionContext, 'sendChat');
            if(!conf){
                return false;
            }

            assertPersistentMutationAllowed(authorityEpoch);
            if(!isCurrentTarget()) return false;
            if(typeof message !== 'string'){
                throw new Error("Message must be a string");
            }

            if(get(doingChat)){
                throw new Error("A chat is already in progress");
            }

            if(getModelInfo(DBState.db.aiModel).id.startsWith('pluginmodel:::')){
                // Executing plugin provider is block because it can be used for loopholes for ipc right now.
                throw new Error("Sending chat with plugin-based model is currently blocked");
            }

            let completeLease: CompleteConversationLease | null = null;
            let endRun: GenerationEndRun | null = null;
            let completed = false;
            const reservation = reserveGeneration();
            if(!reservation){
                throw new Error("A chat is already in progress");
            }
            let appendedMessageId: string | null = null;
            let appendedCharacter: (typeof DBState.db.characters)[number] | null = null;
            let appendedChat: (typeof DBState.db.characters)[number]['chats'][number] | null = null;
            const rollbackAppendedMessage = () => {
                if(!appendedMessageId || !appendedCharacter || !appendedChat) return;
                try {
                    assertPersistentMutationAllowed(authorityEpoch);
                } catch {
                    return;
                }
                const currentCharacter = DBState.db.characters[get(selectedCharID)];
                if(currentCharacter !== appendedCharacter){
                    return;
                }
                const currentChat = currentCharacter.chats[currentCharacter.chatPage];
                if(currentChat !== appendedChat){
                    return;
                }
                const messageIndex = currentChat.message.findIndex(
                    (candidate) => candidate.chatId === appendedMessageId,
                );
                if(messageIndex < 0) return;
                const currentSession = getActiveConversationSession();
                if(currentSession?.matchesConversation(currentCharacter.chaId, currentChat)){
                    currentSession.delete(currentSession.locate(messageIndex));
                }
                else if(!currentSession){
                    currentChat.message.splice(messageIndex, 1);
                }
            };
            try {
                const target = captureSelectedConversationTarget();
                if(target){
                    completeLease = await acquireCompleteConversation('plugin-v3-send-chat', target);
                }
                assertPersistentMutationAllowed(authorityEpoch);
                if(!isCurrentTarget()) return false;
                const charId = get(selectedCharID);
                const char = DBState.db.characters[charId];
                if(!char){
                    throw new Error("No character selected");
                }

                const chat = char.chats[char.chatPage];
                if(!chat){
                    throw new Error("No active chat found");
                }
                const activeSession = completeLease?.session ?? getActiveConversationSession();
                if(completeLease && !activeSession.matchesConversation(char.chaId, chat)){
                    return false;
                }
                if(message){
                    appendedMessageId = v4();
                    appendedCharacter = char;
                    appendedChat = chat;
                    appendCurrentConversationMessage(char, chat, activeSession, {
                        role: 'user',
                        data: message,
                        time: Date.now(),
                        chatId: appendedMessageId,
                    });
                }

                endRun = target ? beginGenerationEndRun(target) : null;
                const generate = () => processSendChat({}, reservation);
                const sent = await (endRun ? endRun.capture(generate) : generate());
                completed = sent;
                assertPersistentMutationAllowed(authorityEpoch);
                if(!sent){
                    rollbackAppendedMessage();
                    return false;
                }
            } catch(error) {
                rollbackAppendedMessage();
                throw error;
            } finally {
                // Plugin API path does not pass through the UI unlock logic,
                // so release doingChat here on both success and failure.
                reservation.release();
                completeLease?.release();
                endRun?.finish(completed ? 'completed' : isCurrentTarget() ? 'failed' : 'aborted');
            }

            return true;
        },
        addPluginChannelListener: (channelName: string, callback: Function) => {
            let channels = pluginChannel.get(plugin.name);
            if(!channels){
                channels = new Map();
                pluginChannel.set(plugin.name, channels);
            }
            channels.set(channelName, callback);
            addPluginUnloadCallback(plugin.name, () => {
                const current = pluginChannel.get(plugin.name);
                current?.delete(channelName);
                if(current?.size === 0) pluginChannel.delete(plugin.name);
            })
        },
        postPluginChannelMessage: (pluginName: string, channelName: string, message: any) => {

            const currentPluginName = plugin.name;
            const receiverPlugin = DBState.db.plugins.find(p => p.name === pluginName);

            if(!receiverPlugin){
                console.warn(`[RisuAI Plugin: ${currentPluginName}] Attempted to send message to non-existent plugin '${pluginName}' on channel '${channelName}'.`);
                return;
            }

            if(!allowsIPC(receiverPlugin.allowedIPC, currentPluginName)){
                console.warn(`[RisuAI Plugin: ${currentPluginName}] Attempted to send message to plugin '${pluginName}' but receiver plugin does not allow IPC communication from this plugin. declare //@allowed-ipc ${currentPluginName} in the reciver plugin script to allow IPC communication.`);
                return;
            }

            if(!allowsIPC(plugin.allowedIPC, receiverPlugin.name)){
                console.warn(`[RisuAI Plugin: ${currentPluginName}] Attempted to send message to plugin '${pluginName}' but the sender plugin does not allow IPC communication to this plugin. declare //@allowed-ipc ${receiverPlugin.name} in the sender plugin script to allow IPC communication.`);
                return;
            }


            const callback = pluginChannel.get(pluginName)?.get(channelName);
            if(callback){
                callback(message, {
                    sender: currentPluginName,
                    channel: channelName
                });
            }
        },
        similaritySearchScored: async (query: string, documents: string[]): Promise<[string, number][]> => {
            if(!await getPluginPermission(permissionContext, 'embedding')){
                return [];
            }
            if(typeof query !== 'string'){
                throw new Error("query must be a string");
            }
            if(!Array.isArray(documents) || !documents.every((text) => typeof text === 'string')){
                throw new Error("documents must be an array of strings");
            }
            const processer = createPluginEmbeddingProcesser(pluginLifetime.signal);
            await processer.addText([...new Set(documents)]);
            return await processer.similaritySearchScored(query);
        },
        createEmbeddingIndex: async () => {
            if(!await getPluginPermission(permissionContext, 'embedding')){
                return null;
            }
            return new EmbeddingIndex(
                createPluginEmbeddingProcesser(pluginLifetime.signal),
                () => getPluginPermission(permissionContext, 'embedding'),
            );
        },
        saveSecretHeader: async (key: string, value: string|string[]) => {
            //TODO: Implement server-side secret storage with write-only access for plugins, to enhance security when handling sensitive information like API keys.
            //This will have rate-limit, to prevent saving it publicly and writing as secret every time before using it.
            console.warn(`[RisuAI Plugin: ${plugin.name}] saveServerSecret is not implemented yet. This API is intended for securely storing sensitive information like API keys with write-only access for plugins. Please avoid using this API until it is implemented.`);
        }
    }
}

type V3PluginInstance = {
    name: string;
    host: SandboxHost;
}

const v3PluginInstances: V3PluginInstance[] = [];
const pluginActivityListeners = new Set<() => void>();
const pluginLoadMutex = new Mutex();
let authorityReplacementFenced = false;
let authorityReplacementFenceGeneration = 0;

function notifyPluginActivity(): void {
    for (const listener of pluginActivityListeners) listener();
}

export function subscribeV3PluginActivity(listener: () => void): () => void {
    pluginActivityListeners.add(listener);
    const unsubscribe = doingChat.subscribe(listener);
    return () => { pluginActivityListeners.delete(listener); unsubscribe(); };
}

/** A reload may stop plugin work, but never a chat generation or an authority replacement. */
export function canInterruptV3Plugins(): boolean {
    return !authorityReplacementFenced && !get(doingChat);
}

export function areV3PluginsIdle(): boolean {
    return canInterruptV3Plugins()
        && v3PluginInstances.every(({ host }) => host.isIdle?.() ?? true);
}

/** Resolves once every running plugin's top level script has settled, so its providers and hooks are registered. */
export async function waitForV3PluginStartup(): Promise<void> {
    await Promise.all(v3PluginInstances.map(({ host }) => host.whenScriptSettled?.()));
}

export function prepareV3PluginsForReload(interrupt = false): boolean {
    if (!(interrupt ? canInterruptV3Plugins() : areV3PluginsIdle())) return false;
    for (const { host } of v3PluginInstances) host.beginUnload?.();
    return true;
}

export async function fencePluginExecutionForAuthorityReplacement(signal?: AbortSignal): Promise<void> {
    const generation = ++authorityReplacementFenceGeneration;
    const isCurrent = () => generation === authorityReplacementFenceGeneration && !signal?.aborted;
    const cancel = () => { if (generation === authorityReplacementFenceGeneration) authorityReplacementFenced = false; };
    authorityReplacementFenced = true;
    pluginStartupGate.invalidate();
    signal?.addEventListener('abort', cancel, {once:true});
    try {
        const { cancelPluginReloadAfterSync } = await import('../plugins.svelte');
        if (!isCurrent()) throw new DOMException('Plugin preparation cancelled', 'AbortError');
        cancelPluginReloadAfterSync();
        for (const access of pluginDatabaseAccessByOwner.values()) access.expireReadBaselines?.()
        await loadV3Plugins([], isCurrent)
        if (!isCurrent()) throw new DOMException('Plugin preparation cancelled', 'AbortError');
        for (const access of pluginDatabaseAccessByOwner.values()) access.closeReadBaselines?.()
        pluginDatabaseAccessByOwner.clear()
    } catch (error) {
        cancel();
        throw error;
    } finally { signal?.removeEventListener('abort', cancel); }
}

export async function invalidatePluginCachesAfterAuthorityReplacement(): Promise<void> {
    for (const access of pluginDatabaseAccessByOwner.values()) access.expireReadBaselines?.()
    pluginStorageStore.invalidate()
    invalidatePluginDeviceKeyspaces()
}

export async function restartPluginsAfterAuthorityReplacement(): Promise<void> {
    authorityReplacementFenceGeneration++;
    authorityReplacementFenced = false;
    const {loadPluginsAfterAuthoritativeRestore} = await import('../plugins.svelte')
    await loadPluginsAfterAuthoritativeRestore()
}

export async function loadV3Plugins(plugins:RisuPlugin[], isCurrent: () => boolean = () => true): Promise<boolean> {
    return await pluginLoadMutex.runExclusive(async () => {
        if (!isCurrent()) return false;
        const instancesToUnload = [...v3PluginInstances];
        await Promise.all(instancesToUnload.map(async (instance) => {
            await unloadV3Plugin(instance.name);
        }));

        for(const entry of documentEventListeners){
            entry.target.removeEventListener(entry.type, entry.listener, entry.options);
        }
        documentEventListeners.length = 0;

        if (!isCurrent() || authorityReplacementFenced) return false;
        const current = () => isCurrent() && !authorityReplacementFenced;
        // The frames are prepared together, but the scripts start in list order.
        let previous: Promise<void> = Promise.resolve();
        const loadPromises = plugins.map(plugin => {
            const started = executePluginV3(plugin, current, previous);
            previous = started.catch(() => undefined);
            return started;
        });
        await Promise.all(loadPromises);
        return current();
    });
}

export async function executePluginV3(plugin:RisuPlugin, isCurrent: () => boolean = () => true, previous?: Promise<void>){
    if (!isCurrent() || authorityReplacementFenced) return;

    const alreadyRunning = v3PluginInstances.find(p => p.name === plugin.name);
    if(alreadyRunning){
        console.log(`[RisuAI Plugin: ${plugin.name}] Plugin is already running. Skipping load.`);
        return;
    }

    const iframe = document.createElement('iframe');
    iframe.style.display = "none";
    document.body.appendChild(iframe);
    const claimSession: { current: PluginClaimSession | null } = { current: null };
    const api = makeRisuaiAPIV3(iframe, plugin, claimSession);
    const host = new SandboxHost(api, isTauri ? createPluginDownloadHandler({
        fetch: api.nativeFetch,
        save: (name, bytes) => downloadFile(name, bytes),
        reportError: error => alertError(String(error)),
    }) : undefined);
    host.onActivityChanged?.(notifyPluginActivity);
    host.onUserInput?.(recordUserInput);
    v3PluginInstances.push({
        name: plugin.name,
        host
    });
    const closeClaimSession = () => {
        const session = claimSession.current;
        claimSession.current = null;
        void session?.close().catch(() => undefined);
    };
    try {
        claimSession.current = await beginPluginClaimSession(plugin);
    } catch (error) {
        console.error(`[RisuAI Plugin: ${plugin.name}] Could not open the value assignment window.`, error);
    }
    if (claimSession.current) {
        host.onScriptSettled(closeClaimSession);
        addPluginUnloadCallback(plugin.name, closeClaimSession);
    }
    await previous;
    if (!isCurrent() || authorityReplacementFenced) { await unloadV3Plugin(plugin.name); return; }
    host.run(iframe, plugin.script, plugin.name);
    console.log(`[RisuAI Plugin: ${plugin.name}] Loaded API V3 plugin.`);
}

export function getV3PluginInstance(name: string) {
    return v3PluginInstances.find(p => p.name === name);
}

globalThis.__debugV3Plugin = (code: string|Function, pluginName: string = '') => {
    if(code instanceof Function){
        code = `(${code.toString()})()`;
    }
    if(pluginName === ''){
        return v3PluginInstances[0].host.executeInIframe(code);
    }
    const instance = v3PluginInstances.find(p => p.name === pluginName);
    if(!instance){
        throw new Error(`Plugin ${pluginName} not found.`);
    }
    return instance.host.executeInIframe(code);
};
