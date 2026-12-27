import type { Chat, Database, Message, botPreset, character } from './database.svelte'

export type DataRevision = number

export interface Versioned<T> {
    revision: DataRevision
    value: T
}

export type CharacterDetail = Omit<character, 'chats'>

export interface PersistentConversationMetadata {
    characterId: string
    conversationId: string
    conversation: Omit<Chat, 'message'>
    totalMessages: number
}

export type PersistentRoot = Omit<
    Database,
    | 'characters'
    | 'botPresets'
    | 'pluginCustomStorage'
    | 'pluginStorageMeta'
    | 'botPresetsId'
    | 'selectedPersona'
    | 'appearancePresetId'
> & {
    botPresetsId: string | number
    selectedPersona: string | number
    appearancePresetId: string | number
}

/** Root fields whose members a read can name: a collection by each member's identity, a map by key. */
export const ROOT_MEMBER_IDENTITIES = {
    modules: 'id',
    plugins: 'name',
    loadouts: 'id',
    customModels: 'id',
    personas: 'id',
    appearancePresets: 'id',
    explicitGlobalChatVariables: null,
    protectedPresetValues: null,
} as const satisfies Partial<Record<keyof PersistentRoot, string | null>>

export type RootMemberField = keyof typeof ROOT_MEMBER_IDENTITIES
type RootMemberContainer<F extends RootMemberField> = NonNullable<PersistentRoot[F]>
export type RootMember<F extends RootMemberField> = RootMemberContainer<F> extends readonly (infer T)[]
    ? T : RootMemberContainer<F>[keyof RootMemberContainer<F>]

/** Named parts of the root, read together from one revision. */
export interface RootSelection<
    F extends keyof PersistentRoot = never,
    O extends RootMemberField = never,
    M extends RootMemberField = never,
> {
    /** Whole fields. */
    readonly fields?: readonly F[]
    /** The member names of each field, in stored order. */
    readonly orders?: readonly O[]
    /** Ordered fields whose member sizes to return with the order. */
    readonly sizes?: readonly O[]
    /** Members of each field by name. */
    readonly members?: { readonly [K in M]: readonly string[] }
}

/**
 * A field, order or member the root lacks is not an own key, and an unrequested part is never one;
 * read members with `Object.hasOwn`. An order holds `null` for a member without a string identity.
 */
export interface RootSelectionResult<
    F extends keyof PersistentRoot = never,
    O extends RootMemberField = never,
    M extends RootMemberField = never,
> {
    revision: DataRevision
    fields: { [K in F]?: PersistentRoot[K] }
    orders: { [K in O]?: (string | null)[] }
    /** Ordered fields kept as one value, whose changes need not name individual members. */
    wholeFields?: readonly O[]
    /**
     * The stored byte size of each member, aligned with the field's order, for a sized field whose
     * members are kept apart. A store that keeps the root as one value returns none.
     */
    sizes?: { [K in O]?: number[] }
    members: { [K in M]: Record<string, RootMember<K>> }
}

export function validateRootSelection(selection: {
    readonly fields?: readonly string[]
    readonly orders?: readonly string[]
    readonly sizes?: readonly string[]
    readonly members?: { readonly [field: string]: readonly string[] }
}): void {
    const distinct = (names: readonly unknown[] | undefined) =>
        names === undefined || (Array.isArray(names) && names.every((name) => typeof name === 'string') && new Set(names).size === names.length)
    const memberFields = Object.keys(selection.members ?? {})
    if (!distinct(selection.fields) || !distinct(selection.orders) || !distinct(selection.sizes)
        || !Object.values(selection.members ?? {}).every((names) => distinct(names))) {
        throw new TypeError('A root selection names an entry twice')
    }
    if (selection.sizes?.some((field) => !selection.orders?.includes(field))) {
        throw new TypeError('A root selection sizes a field it does not order')
    }
    for (const field of [...selection.orders ?? [], ...memberFields]) {
        if (!Object.hasOwn(ROOT_MEMBER_IDENTITIES, field)) {
            throw new TypeError('A root selection names members of a field that has none')
        }
    }
}

export interface PluginStorageSummary {
    owner: string
    key: string
    byteSize: number
}

export interface PluginStorageValueCursor {
    owner: string
    key: string
    ordinal: number
}

export interface PluginStorageValueQuery {
    owner?: string
    afterKey?: PluginStorageValueCursor
    limit?: number
}

export interface PluginStorageValuePage {
    items: PluginStorageValue[]
    nextCursor: PluginStorageValueCursor | null
    revision: DataRevision
}

export function validatePluginStorageValueQuery(query: PluginStorageValueQuery): void {
    if (query.limit !== undefined && (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 256)) {
        throw new Error('Plugin value page limit must be between 1 and 256')
    }
    if (query.afterKey && (!Number.isSafeInteger(query.afterKey.ordinal) || query.afterKey.ordinal < 0
        || (query.owner !== undefined && query.afterKey.owner !== query.owner))) {
        throw new Error('Invalid plugin value page cursor')
    }
}

export interface PluginStorageValue {
    owner: string
    key: string
    value: unknown
}

/** What the plugin data screen lists without loading value bodies. */
export interface PluginStorageListItem {
    owner: string
    key: string
    space?: 'string' | 'json'
    valueType: 'string' | 'json'
    byteSize: number
    claimedFrom?: string
    importBatchId?: string
    assignedAt?: number
}

export interface PluginStorageCatalog {
    revision: DataRevision
    items: PluginStorageSummary[]
}

export type AssetAliasKind = 'asset' | 'inlay'
export type AssetAliasInlayType = 'image' | 'video' | 'audio' | 'signature'

export interface AssetAliasIdentity {
    kind: AssetAliasKind
    key: string
}

export interface AssetAliasListQuery {
    kind?: AssetAliasKind
    limit: number
    cursor?: string
}

export interface AssetAliasPage {
    revision: DataRevision
    items: AssetAlias[]
    nextCursor?: string
}

interface AssetAliasBase {
    metadata?: Record<string, unknown>
    key: string
    objectHash: string | null
    size: number
    mime: string
    name: string
    ext: string
}

export type AssetAlias = AssetAliasBase & (
    | {
        kind: 'asset'
        inlayType?: never
        width?: never
        height?: never
    }
    | {
        kind: 'inlay'
        inlayType: AssetAliasInlayType
        width?: number
        height?: number
    }
)

export type AssetOwnerLocator =
    | { kind: 'character-additional-assets'; characterId: string }
    | { kind: 'root-module-assets'; moduleId: string }
    | { kind: 'persona-embedded-module-assets'; personaId: string; moduleId: string }

export type AssetOwnerHead = { owner: AssetOwnerLocator } & (
    | {
        present: false
        manifestHash: null
        entryCount: 0
    }
    | {
        present: true
        manifestHash: string
        entryCount: number
    }
)

export function assetOwnerLocatorKey(owner: AssetOwnerLocator): string {
    validateAssetOwnerLocator(owner)
    return owner.kind === 'character-additional-assets'
        ? `${owner.kind}:${owner.characterId}`
        : owner.kind === 'root-module-assets' ? `${owner.kind}:${owner.moduleId}`
        : `${owner.kind}:${JSON.stringify([owner.personaId, owner.moduleId])}`
}

export function validateAssetOwnerLocator(owner: AssetOwnerLocator): void {
    if (owner.kind === 'character-additional-assets') {
        if (typeof owner.characterId !== 'string' || owner.characterId.length === 0) {
            throw new TypeError('Character asset owner requires a nonempty characterId')
        }
        return
    }
    if (
        owner.kind !== 'root-module-assets'
        && owner.kind !== 'persona-embedded-module-assets'
    ) {
        throw new TypeError('Asset owner kind is invalid')
    }
    if (typeof owner.moduleId !== 'string' || !owner.moduleId || (owner.kind === 'persona-embedded-module-assets' && (typeof owner.personaId !== 'string' || !owner.personaId))) throw new TypeError('Asset owner requires stable record IDs')
}

export function validateAssetOwnerHead(head: AssetOwnerHead): void {
    validateAssetOwnerLocator(head.owner)
    if (typeof head.present !== 'boolean') {
        throw new TypeError('Asset owner head present must be a boolean')
    }
    if (!Number.isSafeInteger(head.entryCount) || head.entryCount < 0) {
        throw new TypeError('Asset owner head entryCount must be a nonnegative safe integer')
    }
    if (!head.present) {
        if (head.manifestHash !== null || head.entryCount !== 0) {
            throw new TypeError('Absent asset owner property cannot reference a manifest')
        }
        return
    }
    if (!/^[0-9a-f]{64}$/.test(head.manifestHash)) {
        throw new TypeError('Present asset owner property requires a lowercase SHA-256 manifestHash')
    }
}

export function validateAssetAlias(alias: AssetAlias): void {
    const inlayMetadata = alias as unknown as {
        inlayType?: unknown
        width?: unknown
        height?: unknown
    }
    if (typeof alias.key !== 'string') throw new TypeError('Asset alias key must be a string')
    if (alias.objectHash !== null && !/^[0-9a-f]{64}$/.test(alias.objectHash)) {
        throw new TypeError('Asset alias objectHash must be null or 64 lowercase hexadecimal characters')
    }
    if (alias.kind !== 'asset' && alias.kind !== 'inlay') {
        throw new TypeError('Asset alias kind must be asset or inlay')
    }
    if (!Number.isSafeInteger(alias.size) || alias.size < 0) {
        throw new TypeError('Asset alias size must be a nonnegative safe integer')
    }
    for (const [field, value] of [
        ['mime', alias.mime],
        ['name', alias.name],
        ['ext', alias.ext],
    ] as const) {
        if (typeof value !== 'string') throw new TypeError(`Asset alias ${field} must be a string`)
    }
    if (alias.kind === 'inlay') {
        if (
            typeof inlayMetadata.inlayType !== 'string'
            || !['image', 'video', 'audio', 'signature'].includes(inlayMetadata.inlayType)
        ) {
            throw new TypeError('Asset alias inlayType is required and must be valid')
        }
    } else if (
        inlayMetadata.inlayType !== undefined
        || inlayMetadata.width !== undefined
        || inlayMetadata.height !== undefined
    ) {
        throw new TypeError('Asset alias Inlay metadata is forbidden for ordinary assets')
    }
    for (const [field, value] of [
        ['width', inlayMetadata.width],
        ['height', inlayMetadata.height],
    ] as const) {
        if (
            value !== undefined
            && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
        ) {
            throw new TypeError(`Asset alias ${field} must be a nonnegative safe integer`)
        }
    }
}

export function validateAssetAliasIdentity(identity: AssetAliasIdentity): void {
    if (identity.kind !== 'asset' && identity.kind !== 'inlay') {
        throw new TypeError('Asset alias identity kind must be asset or inlay')
    }
    if (typeof identity.key !== 'string') {
        throw new TypeError('Asset alias identity key must be a string')
    }
}

export function validateAssetAliasKeyBatch(kind: AssetAliasKind, keys: string[]): void {
    if (kind !== 'asset' && kind !== 'inlay') {
        throw new TypeError('Asset alias identity kind must be asset or inlay')
    }
    if (!Array.isArray(keys) || keys.length < 1 || keys.length > 512) {
        throw new TypeError('Asset alias key batch size must be between 1 and 512')
    }
    const uniqueKeys = new Set<string>()
    for (const key of keys) {
        if (typeof key !== 'string') {
            throw new TypeError('Asset alias identity key must be a string')
        }
        if (uniqueKeys.has(key)) {
            throw new TypeError('Asset alias key batch must contain unique keys')
        }
        uniqueKeys.add(key)
    }
}

export type PluginStorageMutation =
    | { type: 'set'; owner: string; key: string; value: unknown }
    | { type: 'delete'; owner: string; key: string }
    | { type: 'clear'; owner: string }

/// What the list needs about an archived character. The stored object and the
/// asset hashes it holds stay inside the store.
export interface ArchivedCharacterSummary {
    archivedAt: number
    conversationCount: number
    messageCount: number
}

export interface CharacterSummary {
    id: string
    name: string
    image?: string
    configuredIndex: number
    recentAt: number
    trashed: boolean
    conversationCount: number
    type: CharacterDetail['type']
    creatorNotes?: string
    trashTime?: number
    trashStampMs?: string
    archived?: ArchivedCharacterSummary
}

export interface ArchivePreview {
    characterId: string
    name: string
    conversationCount: number
    messageCount: number
    archived: boolean
}

export class ArchivedCharacterError extends Error {
    constructor(readonly characterId: string) {
        super(`Character ${characterId} is archived`)
        this.name = 'ArchivedCharacterError'
    }
}

/// One coalesced change locator. `messages` and `conversations` share a
/// locator, so a message edit arrives as a change to its conversation.
export interface ContentChangeKey {
    kind: string
    key1: string
    key2: string
}

export interface ContentChangeWindow {
    revision: DataRevision
    /// Null asks for a full reprojection; the cursor is unusable for this window.
    afterRevision: DataRevision | null
}

/** A root change in a window: the root as one value, one field, or one member of a field. */
export type RootChangeSelector = readonly ['root'] | readonly ['field', string] | readonly ['member', string, string]

export const CONTENT_CHANGE_PAGE_LIMIT = 1_024

export interface PresetSummary {
    id: string
    name: string
    image?: string
    configuredIndex: number
}

export interface PresetCatalog {
    revision: DataRevision
    items: PresetSummary[]
}

export interface ConversationSummary {
    id: string
    characterId: string
    name: string
    folderId?: string
    bindedPersona?: string
    configuredIndex: number
    recentAt: number
    messageCount: number
    fmIndex?: number
}

export interface ConversationWindow {
    characterId: string
    conversationId: string
    messages: Message[]
    startIndex: number
    endIndex: number
    totalMessages: number
    hasMoreBefore: boolean
    hasMoreAfter: boolean
}

export interface ConversationMessageMetadata {
    chatId?: string
    role?: Message['role']
    disabled?: Message['disabled']
    parserInert: boolean
}

export interface ConversationMessageMetadataWindow {
    characterId: string
    conversationId: string
    messages: ConversationMessageMetadata[]
    startIndex: number
    endIndex: number
    totalMessages: number
    hasMoreBefore: boolean
    hasMoreAfter: boolean
}

export interface CharacterQuery {
    search?: string
    order: 'configured' | 'recent'
    trash: boolean
    limit: number
    cursor?: string
}

export interface CharacterPage {
    revision: DataRevision
    items: CharacterSummary[]
    nextCursor?: string
}

export interface ConversationQuery {
    characterId: string
    order: 'configured' | 'recent'
    limit: number
    cursor?: string
}

export interface ConversationPage {
    revision: DataRevision
    items: ConversationSummary[]
    nextCursor?: string
}

/** A stored conversation that currently reads its author's note from a preset. */
export interface AuthorNotePresetUsage {
    characterId: string
    characterName: string
    conversationId: string
    conversationName: string
}

export interface ConversationWindowQuery {
    characterId: string
    conversationId: string
    startIndex?: number
    limit?: number
    anchorMessageId?: string
    anchorOccurrence?: 'first' | 'last'
    before?: number
    after?: number
    /** A metadata window read may then report every message as not parser-inert instead of scanning bodies. */
    skipParserWork?: boolean
}

export const CONVERSATION_RANGE_MAX_LIMIT = 4_096

export function validateConversationWindowQuery(input: ConversationWindowQuery): void {
    if (
        input.anchorOccurrence !== undefined &&
        input.anchorOccurrence !== 'first' &&
        input.anchorOccurrence !== 'last'
    ) {
        throw new RangeError('Conversation anchor occurrence must be first or last')
    }
    if (input.anchorOccurrence !== undefined && input.anchorMessageId === undefined) {
        throw new RangeError('Conversation anchor occurrence requires anchorMessageId')
    }
    if (input.startIndex === undefined) return
    if (!Number.isSafeInteger(input.startIndex) || input.startIndex < 0) {
        throw new RangeError('Conversation range startIndex must be a nonnegative safe integer')
    }
    if (!Number.isSafeInteger(input.limit) || input.limit === undefined || input.limit <= 0) {
        throw new RangeError('Conversation range limit must be a positive safe integer')
    }
    if (input.limit > CONVERSATION_RANGE_MAX_LIMIT) {
        throw new RangeError(
            `Conversation range limit cannot exceed ${CONVERSATION_RANGE_MAX_LIMIT}`,
        )
    }
    if (
        input.anchorMessageId !== undefined ||
        input.anchorOccurrence !== undefined ||
        input.before !== undefined ||
        input.after !== undefined
    ) {
        throw new RangeError('Conversation absolute range cannot include anchor options')
    }
}

export interface ConversationEdits {
    set: [string, unknown][]
    delete: string[]
}

export interface ConversationMetadataPatch extends ConversationEdits {
    scriptstate?: ConversationEdits
}

export interface ConversationSelection {
    revision: DataRevision
    totalMessages: number
    fields: Record<string, unknown>
    scriptstate: Record<string, unknown>
    scriptstateIsMap: boolean
    scriptstatePresent: boolean
}

export type ConversationMutation =
    | {
          type: 'replace-range'
          characterId: string
          conversationId: string
          start: number
          deleteCount: number
          messages: Message[]
          conversation?: Omit<Chat, 'message'>
          patch?: ConversationMetadataPatch
          configuredIndex?: number
      }
    | {
          type: 'delete'
          characterId: string
          conversationId: string
      }
    | {
          /** Lists every conversation of the character in its new order. */
          type: 'reorder'
          characterId: string
          conversationIds: string[]
      }

export type RootMutation =
    { type: 'set'; key: string; value: unknown } | { type: 'delete'; key: string }

export type PersistentUnitMutation =
    { key: string; type: 'set'; value: unknown } | { key: string; type: 'delete' }

export interface GeneratingConversation {
    characterId: string
    conversationId: string
}

export interface LwwReceiveHeader {
    bindingAuthority: string
    requestId: string
}

export interface LwwApplyResult {
    hasBodyReferences?: boolean
    pluginStorageChangedKeys?: string[]
    revision: DataRevision
    affectedKeys: string[]
    heldKeys: string[]
    deferredKeys: string[]
}

export interface LwwStamp {
    physicalMs: string
    logical: string
    writerId: string
}

export type LwwUnitValue = { kind: 'inline'; bytes: string }
    | { kind: 'object'; descriptorHash: string; descriptor: unknown }
    | { kind: 'deleted' }

export interface LwwRemoteChange {
    key: string
    stamp: LwwStamp
    value: LwwUnitValue
}

export interface LwwStageReceive extends LwwReceiveHeader {
    changes: LwwRemoteChange[]
    progress: { kind: 'server' | 'external'; cursor: string; writerId?: string }
    admittedTimeUpperMs: string
}

export interface LwwApplyReceive extends LwwReceiveHeader {
    generating: GeneratingConversation[]
}

export interface LwwOutboxEntry extends LwwRemoteChange { version: string; targetAuthority: string }
export interface LwwOutboxPage { revision: DataRevision; entries: LwwOutboxEntry[] }
export interface LwwOutboxRequest extends LwwReceiveHeader { limit: string }
export interface LwwReplacementRequest extends LwwReceiveHeader { stagingId: string }

export interface WholeMessageIntent extends GeneratingConversation {
    messages: Message[]
}

export interface WorkingSetCommit {
    expectedRevision: DataRevision
    unitMutations?: PersistentUnitMutation[]
    bindingAuthority?: string
    requestId?: string
    root?: PersistentRoot
    /** Mutually exclusive with a complete root replacement. */
    rootMutations?: RootMutation[]
    replacePresets?: botPreset[]
    character?: CharacterDetail
    characterDetails?: CharacterDetail[]
    replaceCharacter?: character
    addCharacter?: character
    conversations?: ConversationMutation[]
    deleteCharacterIds?: string[]
    pluginStorage?: PluginStorageMutation[]
    assetAliases?: AssetAlias[]
    assetOwnerHeads?: AssetOwnerHead[]
}

export class PersistentStorageQuotaError extends Error {
    constructor() {
        super('There is not enough storage space to save changes')
        this.name = 'QuotaExceededError'
    }
}

export class RevisionConflictError extends Error {
    readonly expectedRevision: DataRevision
    readonly actualRevision: DataRevision

    constructor(expectedRevision: DataRevision, actualRevision: DataRevision) {
        super(`Expected data revision ${expectedRevision}, but current revision is ${actualRevision}`)
        this.name = 'RevisionConflictError'
        this.expectedRevision = expectedRevision
        this.actualRevision = actualRevision
    }
}

export class SnapshotReleasedError extends Error {
    constructor() {
        super('Persistent revision snapshot has been released')
        this.name = 'SnapshotReleasedError'
    }
}

export interface PersistentRevisionReader {
    /** Whether metadata reads avoid materializing message bodies in the caller. */
    readonly messageMetadataReadMode?: 'projected' | 'materialized'
    readonly revision: DataRevision
    readRoot(): Promise<Versioned<PersistentRoot>>
    readRootSelection<F extends keyof PersistentRoot = never, O extends RootMemberField = never, M extends RootMemberField = never>(
        selection: RootSelection<F, O, M>,
    ): Promise<RootSelectionResult<F, O, M>>
    queryPresets(): Promise<PresetCatalog>
    readPreset(id: string): Promise<Versioned<botPreset> | null>
    queryCharacters(input: CharacterQuery): Promise<CharacterPage>
    readCharacterSummary(id: string): Promise<CharacterSummary | null>
    readCharacter(id: string): Promise<Versioned<CharacterDetail> | null>
    queryConversations(input: ConversationQuery): Promise<ConversationPage>
    readConversation(characterId: string, conversationId: string): Promise<Versioned<Chat> | null>
    readConversationSelection(
        characterId: string, conversationId: string, fields: string[], scriptstateKeys: string[],
    ): Promise<ConversationSelection | null>
    readConversationMetadata(
        characterId: string,
        conversationId: string,
    ): Promise<Versioned<PersistentConversationMetadata> | null>
    readConversationWindow(
        input: ConversationWindowQuery,
    ): Promise<Versioned<ConversationWindow> | null>
    readConversationMessageMetadataWindow?(
        input: ConversationWindowQuery,
    ): Promise<Versioned<ConversationMessageMetadataWindow> | null>
    readPluginStorageValues(query: PluginStorageValueQuery): Promise<PluginStorageValuePage>
    queryPluginStorage(owner?: string): Promise<PluginStorageCatalog>
    readPluginStorage(owner: string, key: string): Promise<Versioned<unknown> | null>
    readAssetAlias(identity: AssetAliasIdentity): Promise<Versioned<AssetAlias> | null>
    readAssetAliasesByKeys(kind: AssetAliasKind, keys: string[]): Promise<Versioned<AssetAlias[]>>
    listAssetAliases(query: AssetAliasListQuery): Promise<AssetAliasPage>
    readAssetOwnerHead(owner: AssetOwnerLocator): Promise<Versioned<AssetOwnerHead> | null>
    /// Present only where the store tracks changes. The window and every record
    /// reprojected for it must be read through this one lease.
    readWorkingSetChangeWindow?(): Promise<ContentChangeWindow>
    readWorkingSetChangePage?(
        afterRevision: DataRevision,
        afterKey: ContentChangeKey | null,
        limit: number,
    ): Promise<ContentChangeKey[]>
    /** The root changes of the same window, or null when more than `limit` changed. */
    readWorkingSetRootChanges?(afterRevision: DataRevision, limit: number): Promise<RootChangeSelector[] | null>
}

export interface PersistentRevisionLease extends PersistentRevisionReader {
    release(): Promise<void>
}

export interface PersistentDatabaseReplacementStage {
    activate(): Promise<{revision: DataRevision}>
    abort(): Promise<void>
}

export interface PersistentDataStore {
    readonly messageMetadataReadMode?: 'projected' | 'materialized'
    lwwBindingState?(): Promise<{ targetAuthority: string }>
    lwwReadOutbox?(request: LwwOutboxRequest): Promise<LwwOutboxPage>
    lwwCommitReplacement?(request: LwwReplacementRequest): Promise<{ revision: DataRevision }>
    lwwStageReceive?(request: LwwStageReceive): Promise<void>
    lwwApplyReceive?(request: LwwApplyReceive): Promise<LwwApplyResult>
    lwwFinishReceive?(request: LwwReceiveHeader): Promise<void>
    lwwDrainDeferred?(request: LwwApplyReceive): Promise<LwwApplyResult>
    open(): Promise<void>
    readRoot(): Promise<Versioned<PersistentRoot>>
    readRootSelection<F extends keyof PersistentRoot = never, O extends RootMemberField = never, M extends RootMemberField = never>(
        selection: RootSelection<F, O, M>,
    ): Promise<RootSelectionResult<F, O, M>>
    /** The current revision alone. */
    readRevision(): Promise<DataRevision>
    /** Stable across ordinary writes, changed by a full library replacement. */
    readLibraryIdentity?(): Promise<string>
    queryPresets(): Promise<PresetCatalog>
    readPreset(id: string): Promise<Versioned<botPreset> | null>
    queryCharacters(input: CharacterQuery): Promise<CharacterPage>
    readCharacterSummary(id: string): Promise<CharacterSummary | null>
    readCharacter(id: string): Promise<Versioned<CharacterDetail> | null>
    queryConversations(input: ConversationQuery): Promise<ConversationPage>
    /** Conversations of non-archived characters linked to the preset with a matching fingerprint. */
    queryAuthorNotePresetUsage?(presetId: string): Promise<AuthorNotePresetUsage[]>
    readConversation(characterId: string, conversationId: string): Promise<Versioned<Chat> | null>
    readConversationMetadata(
        characterId: string,
        conversationId: string,
    ): Promise<Versioned<PersistentConversationMetadata> | null>
    readConversationWindow(
        input: ConversationWindowQuery,
    ): Promise<Versioned<ConversationWindow> | null>
    readConversationMessageMetadataWindow?(
        input: ConversationWindowQuery,
    ): Promise<Versioned<ConversationMessageMetadataWindow> | null>
    readPluginStorageValues(query: PluginStorageValueQuery): Promise<PluginStorageValuePage>
    queryPluginStorage(owner?: string): Promise<PluginStorageCatalog>
    readPluginStorage(owner: string, key: string): Promise<Versioned<unknown> | null>
    /** Sizes and ownership only. Values stay in the store until one is opened. */
    listPluginStorage(): Promise<PluginStorageListItem[]>
    /// Advances only once the working set for `revision` has been installed.
    commitWorkingSetChangeCursor?(revision: DataRevision): Promise<void>
    readAssetAlias(identity: AssetAliasIdentity): Promise<Versioned<AssetAlias> | null>
    readAssetAliasesByKeys(kind: AssetAliasKind, keys: string[]): Promise<Versioned<AssetAlias[]>>
    listAssetAliases(query: AssetAliasListQuery): Promise<AssetAliasPage>
    readAssetOwnerHead(owner: AssetOwnerLocator): Promise<Versioned<AssetOwnerHead> | null>
    commitAssetAlias(alias: AssetAlias, expectedRevision: DataRevision, expectedLibrary?: string): Promise<{ revision: DataRevision }>
    deleteAssetAlias(
        identity: AssetAliasIdentity,
        expectedRevision: DataRevision,
    ): Promise<{ revision: DataRevision }>
    commit(input: WorkingSetCommit): Promise<{ revision: DataRevision }>
    archivePreview(characterId: string): Promise<ArchivePreview>
    archiveCharacter(
        characterId: string,
        expectedRevision: DataRevision,
        signal?: AbortSignal,
    ): Promise<{ revision: DataRevision }>
    restoreCharacter(
        characterId: string,
        expectedRevision: DataRevision,
        signal?: AbortSignal,
    ): Promise<{ revision: DataRevision }>
    stageDatabaseReplacement?(
        database: Database,
        expectedRevision?: DataRevision,
        assetAliases?: AssetAlias[],
        pluginStorageValues?: PluginStorageValue[],
        replacementHeader?: LwwReceiveHeader,
    ): Promise<PersistentDatabaseReplacementStage>
    replaceFromDatabase(
        database: Database,
        expectedRevision?: DataRevision,
        assetAliases?: AssetAlias[],
        pluginStorageValues?: PluginStorageValue[],
        replacementHeader?: LwwReceiveHeader,
    ): Promise<{ revision: DataRevision }>
    materializeDatabase(revision?: DataRevision): Promise<Database>
    acquireRevision(revision: DataRevision): Promise<PersistentRevisionLease>
}

/** The store's current revision. */
export function readCurrentRevision(store: Pick<PersistentDataStore, 'readRevision'>): Promise<DataRevision> {
    return store.readRevision()
}
