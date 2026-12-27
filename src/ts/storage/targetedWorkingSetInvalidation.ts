import { patchWorkingSetRoot } from './workingSetCatalog'
import type { Chat, Database, character } from './database.svelte'
import type { ReplacementChangeSet } from './persistentDataRuntime'
import {
    CONTENT_CHANGE_PAGE_LIMIT,
    ROOT_MEMBER_IDENTITIES,
    type CharacterDetail,
    type CharacterSummary,
    type ContentChangeKey,
    type PersistentRoot,
    type PersistentRevisionReader,
    type RootChangeSelector,
    type RootMemberField,
} from './persistentDataStore'
import { assertPinnedRevision } from './persistentRecordIterator'
import {
    createRootReadPlan,
    isRootMemberField,
    planRootMember,
    readRootPlan,
    type RootPlanResult,
    type RootReadPlan,
} from './storeSelectors'
import { defineOwnEnumerableProperty } from './ownEnumerableProperty'
import { crossFieldRootGroup } from './persistentRootFields'
import {
    createCatalogCharacterStub,
    advanceCatalogPresetWorkingSetRevision,
    createCatalogPresetWorkingSet,
    createPinnedDetailOnlyCharacter,
    createPinnedResidentCharacter,
    getCatalogCharacterMetadata,
    getCatalogPresetMetadata,
    isCatalogPresetWorkingSet,
    readPinnedActivePreset,
    type PinnedScalableWorkingSetOptions,
} from './workingSetCatalog'

type CompleteCharacter = character

/// Past this many locators a reprojection reads less than the targeted pass.
export const TARGETED_INVALIDATION_KEY_LIMIT = 256

export interface DeferredConversationTarget {
    characterId: string
    conversationId: string
}

export interface TargetedWorkingSetInvalidationOptions
    extends PinnedScalableWorkingSetOptions {
    /** The conversation a reply is being generated into, if any. */
    deferredConversation?: DeferredConversationTarget | null
    changeSet?: ReplacementChangeSet
    /** The root changes of the window; without them a root change reads the whole root. */
    rootChanges?: readonly RootChangeSelector[] | null
    onPluginStorageChanged?(owner: string, key: string): void
}

export interface TargetedWorkingSetInvalidationResult {
    database: Database
    /** A change was held back from a generating conversation. */
    deferred: boolean
}

/**
 * Plans the root parts a window's root changes name, or the whole root when they name none. A
 * collection or map change can move, add or remove members, so it reads the new order
 * into `lists`. A field with cross-field defaults reads its group, each other collection in it as
 * its order alone.
 */
function planRootChanges(
    plan: RootReadPlan,
    lists: Set<RootMemberField>,
    changes: readonly RootChangeSelector[] | null | undefined,
): void {
    if (!changes || changes.length === 0) {
        plan.complete = true
        return
    }
    for (const change of changes) {
        if (change[0] === 'member' && isRootMemberField(change[1])) {
            planRootMember(plan, change[1], change[2])
        } else if (change[0] === 'field' && change[1] !== 'account') {
            const field = change[1]
            if (isRootMemberField(field)) lists.add(field)
            for (const part of crossFieldRootGroup.get(field) ?? [field]) {
                if (isRootMemberField(part)) plan.orders.add(part)
                else plan.fields.add(part as keyof PersistentRoot)
            }
        } else {
            plan.complete = true
        }
    }
    // The selection names its persona by ID, so a persona list change reads it to find its place.
    if (plan.orders.has('personas')) plan.fields.add('selectedPersona')
    if (plan.orders.has('appearancePresets')) plan.fields.add('appearancePresetId')
}

/** The persona an embedded module asset owner names, from its `[personaId, moduleId]` locator. */
function embeddingPersonaId(locator: string): string | null {
    try {
        const parsed: unknown = JSON.parse(locator)
        return Array.isArray(parsed) && typeof parsed[0] === 'string' ? parsed[0] : null
    } catch {
        return null
    }
}

interface ChangePlan {
    root: RootReadPlan
    /** Collections and maps whose order the window changed. */
    rootLists: Set<RootMemberField>
    presets: boolean
    characterIds: Set<string>
    deferredConversation: boolean
}

/// The indirect effect of every locator kind. Anything absent from this
/// dispatch gives up and lets the caller reproject the whole working set.
function planChanges(
    keys: readonly ContentChangeKey[],
    options: TargetedWorkingSetInvalidationOptions,
): ChangePlan | null {
    const changes = options.changeSet
    if (changes?.wholeLibrary) return null
    if (changes && changes.characterIds.length + changes.conversations.length > TARGETED_INVALIDATION_KEY_LIMIT) {
        return null
    }
    const plan: ChangePlan = {
        root: createRootReadPlan(),
        rootLists: new Set(),
        presets: changes?.presets ?? false,
        characterIds: new Set(changes?.characterIds),
        deferredConversation: false,
    }
    plan.root.complete = changes?.root ?? false
    let rootChanged = false
    const deferral = options.deferredConversation ?? null
    for (const conversation of changes?.conversations ?? []) {
        plan.characterIds.add(conversation.characterId)
        if (deferral?.characterId === conversation.characterId &&
            deferral.conversationId === conversation.conversationId) {
            plan.deferredConversation = true
        }
    }
    for (const key of keys) {
        switch (key.kind) {
            case 'root':
                rootChanged = true
                break
            case 'preset':
                plan.presets = true
                break
            case 'character':
                plan.characterIds.add(key.key1)
                break
            case 'conversation':
                plan.characterIds.add(key.key1)
                if (
                    deferral !== null &&
                    deferral.characterId === key.key1 &&
                    deferral.conversationId === key.key2
                ) {
                    plan.deferredConversation = true
                }
                break
            case 'plugin':
                // The scalable working set carries no plugin values, so only the
                // host cache outside it has to be dropped.
                options.onPluginStorageChanged?.(key.key1, key.key2)
                break
            case 'asset':
            case 'inlay':
                // Alias reads reach the store on every call, so there is no
                // WebView cache for a reference change to drop.
                break
            case 'owner':
                if (key.key1 === 'character-additional-assets') {
                    plan.characterIds.add(key.key2)
                    break
                }
                // A module's assets are in its record, so the owner's record is read again.
                if (key.key1 === 'root-module-assets') {
                    planRootMember(plan.root, 'modules', key.key2)
                    break
                }
                if (key.key1 === 'persona-embedded-module-assets') {
                    const personaId = embeddingPersonaId(key.key2)
                    if (personaId === null) plan.root.complete = true
                    else planRootMember(plan.root, 'personas', personaId)
                    break
                }
                return null
            default:
                return null
        }
    }
    if (rootChanged) planRootChanges(plan.root, plan.rootLists, options.rootChanges)
    return plan
}

/** Whether a planned order was answered by its order alone, not by the field read whole or by no field. */
function readAsOrder(read: RootPlanResult, field: RootMemberField): boolean {
    return read.orders[field] !== undefined && !Object.hasOwn(read.fields, field)
}

/**
 * The members of changed collections and maps the new order names and neither the read nor the
 * working set holds once.
 */
function unreadListMembers(previous: Database, lists: ReadonlySet<RootMemberField>, read: RootPlanResult): RootReadPlan {
    const plan = createRootReadPlan()
    for (const field of lists) {
        if (!readAsOrder(read, field)) continue
        const identity = ROOT_MEMBER_IDENTITIES[field]
        const live = previous[field]
        const counts = new Map<unknown, number>()
        if (identity !== null && Array.isArray(live)) {
            for (const value of live as Record<string, unknown>[]) {
                counts.set(value?.[identity], (counts.get(value?.[identity]) ?? 0) + 1)
            }
        }
        const members: Record<string, unknown> = read.members[field] ?? {}
        for (const name of read.orders[field] as string[]) {
            if (Object.hasOwn(members, name)) continue
            const held = identity === null ? live && Object.hasOwn(live, name) : counts.get(name) === 1
            if (!held) planRootMember(plan, field, name)
        }
    }
    return plan
}

/**
 * The parts read as the root preparation leaves them. A map or a collection read by its members
 * holds only those members; a collection read by its order holds a stand-in with only the name for
 * each member not read.
 */
async function prepareRootParts(
    read: RootPlanResult,
    prepareRoot: TargetedWorkingSetInvalidationOptions['prepareRoot'],
): Promise<Record<string, unknown>> {
    const parts: Record<string, unknown> = { ...read.fields }
    for (const [field, members] of Object.entries(read.members) as [RootMemberField, Record<string, unknown>][]) {
        if (Object.hasOwn(parts, field)) continue
        parts[field] = ROOT_MEMBER_IDENTITIES[field] === null ? { ...members } : Object.values(members)
    }
    for (const field of Object.keys(read.orders) as RootMemberField[]) {
        if (!readAsOrder(read, field)) continue
        const identity = ROOT_MEMBER_IDENTITIES[field]
        if (identity === null) continue
        const members: Record<string, unknown> = read.members[field] ?? {}
        parts[field] = (read.orders[field] as string[]).map((name) => Object.hasOwn(members, name) ? members[name] : { [identity]: name })
    }
    return prepareRoot ? await prepareRoot(parts as PersistentRoot) as unknown as Record<string, unknown> : parts
}

/**
 * The previous root with the parts read in their place, or null when a member read alone is held
 * on only one side. Adding or removing a member changes its field's list, so a window that names
 * the member without the list does not explain it. A changed collection or map takes its new order, each
 * member read in its prepared form and every other one as the working set holds it.
 */
function overlayRootParts(
    previous: Database,
    plan: RootReadPlan,
    lists: ReadonlySet<RootMemberField>,
    read: RootPlanResult,
    prepared: Record<string, unknown>,
): PersistentRoot | null {
    const {
        characters: _characters,
        botPresets: _botPresets,
        pluginCustomStorage: _pluginCustomStorage,
        ...carried
    } = previous
    const overlay = carried as Record<string, unknown>
    // A collection or map read whole, or absent, takes its prepared value as a field does.
    const fields = new Set<string>(plan.fields)
    for (const field of plan.orders) if (!readAsOrder(read, field)) fields.add(field)
    for (const field of fields) {
        if (Object.hasOwn(prepared, field)) overlay[field] = prepared[field]
        else delete overlay[field]
    }
    for (const field of lists) {
        if (fields.has(field)) continue
        const identity = ROOT_MEMBER_IDENTITIES[field]
        const members: Record<string, unknown> = read.members[field] ?? {}
        if (identity === null) {
            const next: Record<string, unknown> = {}
            for (const name of read.orders[field] as string[]) {
                const source = (Object.hasOwn(members, name) ? prepared[field] : overlay[field]) as Record<string, unknown>
                if (!source || !Object.hasOwn(source, name)) return null
                defineOwnEnumerableProperty(next, name, source[name])
            }
            overlay[field] = next
            continue
        }
        // Each member by name, or null for a name more than one member holds.
        const byName = (values: unknown) => {
            const found = new Map<unknown, Record<string, unknown> | null>()
            for (const value of (values ?? []) as Record<string, unknown>[]) found.set(value?.[identity], found.has(value?.[identity]) ? null : value)
            return found
        }
        const live = byName(overlay[field]), preparedMembers = byName(prepared[field])
        const next: Record<string, unknown>[] = []
        for (const name of read.orders[field] as string[]) {
            const value = (Object.hasOwn(members, name) ? preparedMembers : live).get(name)
            if (!value) return null
            next.push(value)
        }
        overlay[field] = next
    }
    if (typeof overlay.selectedPersona === 'string') {
        const selected = overlay.selectedPersona
        overlay.selectedPersona = Math.max(0, (overlay.personas as Record<string, unknown>[] | undefined)?.findIndex((persona) => persona?.id === selected) ?? 0)
    }
    if (typeof overlay.appearancePresetId === 'string') {
        const selected = overlay.appearancePresetId
        overlay.appearancePresetId = Math.max(0, (overlay.appearancePresets as Record<string, unknown>[] | undefined)?.findIndex((preset) => preset?.id === selected) ?? 0)
    }
    for (const [field, names] of plan.members) {
        if (fields.has(field) || lists.has(field)) continue
        const identity = ROOT_MEMBER_IDENTITIES[field]
        const stored: Record<string, unknown> = read.members[field] ?? {}
        if (identity === null) {
            const live = (overlay[field] ?? {}) as Record<string, unknown>
            const preparedMembers = (prepared[field] ?? {}) as Record<string, unknown>
            const next = { ...live }
            for (const name of names) {
                if (Object.hasOwn(stored, name) !== Object.hasOwn(live, name)) return null
                if (Object.hasOwn(stored, name)) next[name] = preparedMembers[name]
            }
            if (overlay[field] !== undefined) overlay[field] = next
        } else {
            const live = (overlay[field] ?? []) as Record<string, unknown>[]
            const preparedMembers = (prepared[field] ?? []) as Record<string, unknown>[]
            const next = [...live]
            for (const name of names) {
                const at = live.flatMap((value, index) => value?.[identity] === name ? [index] : [])
                if (at.length > 1 || Object.hasOwn(stored, name) !== (at.length === 1)) return null
                if (at.length === 0) continue
                const value = preparedMembers.find((member) => member?.[identity] === name)
                if (!value) return null
                next[at[0]] = value
            }
            if (overlay[field] !== undefined) overlay[field] = next
        }
    }
    return overlay as unknown as PersistentRoot
}

function characterIsTrashed(value: CompleteCharacter): boolean {
    return value.trashTime !== undefined
}

/// The catalog order a full projection walks: configured position first, and an
/// active character ahead of a trashed one that shares it.
function compareCatalogPosition(left: CompleteCharacter, right: CompleteCharacter): number {
    const leftIndex = getCatalogCharacterMetadata(left)?.configuredIndex ?? 0
    const rightIndex = getCatalogCharacterMetadata(right)?.configuredIndex ?? 0
    if (leftIndex !== rightIndex) return leftIndex - rightIndex
    return Number(characterIsTrashed(left)) - Number(characterIsTrashed(right))
}

export function isProjectedWorkingSet(previous: Database): boolean {
    if (!isCatalogPresetWorkingSet(previous.botPresets)) return false
    return previous.characters.every((value) => getCatalogCharacterMetadata(value) !== undefined)
}

/// Applies one bounded change window to the working set. Returns null when the
/// window cannot be applied in full and the caller must reproject instead.
export async function applyTargetedWorkingSetInvalidation(
    previous: Database,
    keys: readonly ContentChangeKey[],
    reader: PersistentRevisionReader,
    options: TargetedWorkingSetInvalidationOptions,
): Promise<TargetedWorkingSetInvalidationResult | null> {
    if (keys.length > TARGETED_INVALIDATION_KEY_LIMIT) return null
    if (!isProjectedWorkingSet(previous)) return null
    const plan = planChanges(keys, options)
    if (!plan) return null

    const positions = new Map<string, number>()
    previous.characters.forEach((value, position) => positions.set(value.chaId, position))

    // The root names the selected preset by ID, so a preset change that moves it reads the selection too.
    if (plan.presets) plan.root.fields.add('botPresetsId')
    let rootValue: Record<string, unknown> | null = null
    let rootPatch: PersistentRoot | null = null
    if (plan.root.complete) {
        const root = await reader.readRoot()
        assertPinnedRevision(reader.revision, root.revision, 'Root')
        rootPatch = options.prepareRoot ? await options.prepareRoot(root.value) : root.value
        rootValue = rootPatch as unknown as Record<string, unknown>
    } else {
        // A member of a field read whole comes with it.
        for (const field of plan.root.fields) plan.root.members.delete(field as RootMemberField)
        const read = await readRootPlan(reader, plan.root)
        if (read) {
            const unread = await readRootPlan(reader, unreadListMembers(previous, plan.rootLists, read))
            for (const [field, members] of Object.entries(unread?.members ?? {}) as [RootMemberField, Record<string, unknown>][]) {
                const target = read.members[field] ??= {}
                for (const [name, value] of Object.entries(members)) defineOwnEnumerableProperty(target, name, value)
            }
            rootValue = await prepareRootParts(read, options.prepareRoot)
            rootPatch = overlayRootParts(previous, plan.root, plan.rootLists, read, rootValue)
            if (!rootPatch) return null
        }
    }

    const selectedCharacterId = options.selectedCharacterId
    const residentIds = new Set(options.activeCharacterIds)
    let selectedSummary: CharacterSummary | null = null
    let selectedDetail: CharacterDetail | null = null
    const previousSelected = selectedCharacterId
        ? previous.characters[positions.get(selectedCharacterId) ?? -1]
        : null
    const refreshSelected = !!selectedCharacterId && (
        !previousSelected ||
        getCatalogCharacterMetadata(previousSelected)?.residency !== 'detail' ||
        plan.characterIds.has(selectedCharacterId)
    )
    if (selectedCharacterId) {
        residentIds.add(selectedCharacterId)

    }
    if (selectedCharacterId && refreshSelected) {
        plan.characterIds.add(selectedCharacterId)
        selectedSummary = await reader.readCharacterSummary(selectedCharacterId)
        if (selectedSummary && !selectedSummary.archived) {
            const value = await reader.readCharacter(selectedCharacterId)
            if (value) {
                assertPinnedRevision(
                    reader.revision,
                    value.revision,
                    `Character ${selectedCharacterId}`,
                )
                selectedDetail = value.value

            }
        }
    }

    // A residency change carries no locator of its own, so the members whose
    // residency no longer matches the request join the same pass.
    const pending = new Set(plan.characterIds)
    for (const value of previous.characters) {
        const metadata = getCatalogCharacterMetadata(value)
        const resident = metadata?.residency === 'detail'
        const wanted = residentIds.has(value.chaId) && metadata?.residency !== 'archived'
        if (resident !== wanted) pending.add(value.chaId)
    }

    let deferred = false
    const replacements = new Map<string, CompleteCharacter>()
    const removed = new Set<string>()
    for (const id of pending) {
        const summary =
            id === selectedCharacterId
                ? selectedSummary
                : await reader.readCharacterSummary(id)
        if (!summary) {
            removed.add(id)
            continue
        }
        if (summary.archived || !residentIds.has(id)) {
            replacements.set(id, createCatalogCharacterStub(summary))
            continue
        }
        if (id === selectedCharacterId) {
            if (!selectedDetail) throw new Error(`Missing character detail for ${id}`)
            replacements.set(
                id,
                await createPinnedResidentCharacter(
                    reader,
                    summary,
                    selectedDetail,
                    options.selectedConversationId,
                    plan.deferredConversation
                        ? (conversationId) => {
                            const target = options.deferredConversation
                            if (!target || target.conversationId !== conversationId) return null
                            const existing = previous.characters[
                                positions.get(id) ?? -1
                            ]?.chats.find((candidate) => candidate.id === conversationId)
                            if (!existing) return null
                            deferred = true
                            return existing as Chat
                        }
                        : options.keepConversation,
                ),
            )
            continue
        }
        const value = await reader.readCharacter(id)
        if (!value) throw new Error(`Missing character detail for ${id}`)
        assertPinnedRevision(reader.revision, value.revision, `Character ${id}`)
        replacements.set(id, createPinnedDetailOnlyCharacter(summary, value.value))
    }

    const characters: Database['characters'] = []
    for (const value of previous.characters) {
        if (removed.has(value.chaId)) continue
        characters.push(replacements.get(value.chaId) ?? value)
    }
    for (const [id, value] of replacements) {
        if (!positions.has(id)) characters.push(value)
    }
    characters.sort(compareCatalogPosition)

    const botPresetsId = (plan.root.complete || plan.root.fields.has('botPresetsId')
        ? rootValue?.botPresetsId as Database['botPresetsId'] | undefined
        : undefined) ?? previous.botPresetsId
    const selectedPresetIndex = typeof botPresetsId === 'string'
        ? previous.botPresets.findIndex((preset) => preset?.['id'] === botPresetsId)
        : botPresetsId
    let botPresets: Database['botPresets']
    // Read last, so a preset applied while the characters were read stays loaded.
    if (plan.presets || selectedPresetIndex !== previous.botPresetsId ||
        (getCatalogPresetMetadata(previous.botPresets)?.activeConfiguredIndex ?? null) !==
            (previous.botPresets[selectedPresetIndex] ? selectedPresetIndex : null)) {
        const presets = await readPinnedActivePreset(reader, botPresetsId)
        botPresets = createCatalogPresetWorkingSet(presets.catalog, presets.active, presets.resident)
    } else {
        botPresets = advanceCatalogPresetWorkingSetRevision(previous.botPresets, reader.revision)
    }

    const {
        characters: _characters,
        botPresets: _botPresets,
        pluginCustomStorage: _pluginCustomStorage,
        ...carriedRoot
    } = previous
    const projectedRoot = { ...carriedRoot, botPresets } as Database
    if (rootPatch) patchWorkingSetRoot(projectedRoot, rootPatch)
    return {
        database: {
            ...projectedRoot,
            pluginCustomStorage: {},
            botPresets,
            characters,
        } as Database,
        deferred,
    }
}

export interface WorkingSetChangeWindow {
    keys: ContentChangeKey[]
    /** The root changes when the keys change the root and the store names them, otherwise null. */
    rootChanges: RootChangeSelector[] | null
}

/// Reads one bounded window through the lease that projects it. Returns null
/// when the consumer needs a rebuild or the window is larger than the limit.
export async function readWorkingSetChangeWindow(
    reader: PersistentRevisionReader,
    limit = TARGETED_INVALIDATION_KEY_LIMIT,
): Promise<WorkingSetChangeWindow | null> {
    if (!reader.readWorkingSetChangeWindow || !reader.readWorkingSetChangePage) return null
    const window = await reader.readWorkingSetChangeWindow()
    if (window.afterRevision === null) return null
    assertPinnedRevision(reader.revision, window.revision, 'Content change window')
    const keys: ContentChangeKey[] = []
    let after: ContentChangeKey | null = null
    for (;;) {
        const page: ContentChangeKey[] = await reader.readWorkingSetChangePage(
            window.afterRevision,
            after,
            Math.min(CONTENT_CHANGE_PAGE_LIMIT, limit + 1),
        )
        keys.push(...page)
        if (keys.length > limit) return null
        if (page.length === 0) break
        after = page[page.length - 1]
    }
    const rootChanges = keys.some((key) => key.kind === 'root') && reader.readWorkingSetRootChanges
        ? await reader.readWorkingSetRootChanges(window.afterRevision, limit)
        : null
    return { keys, rootChanges }
}
