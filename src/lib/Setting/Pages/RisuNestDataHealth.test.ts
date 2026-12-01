// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount, tick, unmount } from 'svelte'

const maintenance = vi.hoisted(() => ({
    scanNativeDataHealth: vi.fn(),
    deepScanNativeDataHealth: vi.fn(),
    getNativeDataHealthResult: vi.fn(),
    cancelNativeDataHealthScan: vi.fn(),
    holdNativeDataHealthScan: vi.fn(<T,>(operation: (signal?: AbortSignal) => Promise<T>) => operation()),
    planNativeDataHealthRepair: vi.fn(),
    previewNativeDataHealthRepair: vi.fn(),
    applyNativeDataHealthRepair: vi.fn(),
    listNativeDataHealthJournals: vi.fn(),
    undoNativeDataHealthRepair: vi.fn(),
    discardNativeDataHealthIntent: vi.fn(),
    completeNativeDataHealthIntent: vi.fn(),
}))
const alerts = vi.hoisted(() => ({
    alertError: vi.fn(),
    alertNormal: vi.fn(),
    alertCheckboxConfirm: vi.fn(),
}))
const files = vi.hoisted(() => ({ downloadFile: vi.fn() }))
const repairRuntime = vi.hoisted(() => ({
    flushPendingDataLocally: vi.fn(async () => {}),
    capturePersistentMutationToken: vi.fn(async () => ({ revision: 12, mutationGeneration: 0 })),
    acquireDestructiveReplacementFence: vi.fn(async () => ({
        revision: 12,
        refreshCommittedWorkingSet: vi.fn(async (revision: number) => ({ kind: 'committed', revision, projection: 'applied' })),
        release: vi.fn(),
    })),
}))

vi.mock('src/ts/storage/nativePersistentMaintenance', () => maintenance)
vi.mock('src/ts/alert', () => alerts)
vi.mock('src/ts/globalApi.svelte', () => files)
vi.mock('src/ts/storage/persistentDataRuntime.svelte', () => ({ getPersistentDataRuntime: () => repairRuntime }))

import RisuNestDataHealth from './RisuNestDataHealth.svelte'
import { dataHealthOwnerKey } from 'src/ts/storage/dataHealthPresentation'
import { languageEnglish } from 'src/lang/en'
import type { DataHealthResult } from 'src/ts/storage/dataHealth'

const strings = languageEnglish.risuNest.dataHealth

const damaged: DataHealthResult = {
    revision: 12,
    scannedAt: Date.UTC(2026, 8, 15, 4, 0, 0),
    depth: 'quick',
    counts: { blocking: 1, degraded: 1, informational: 0 },
    omitted: 4,
    items: [
        {
            code: 'record-invalid',
            severity: 'blocking',
            owner: { kind: 'character', id: 'char-1' },
            locator: null,
            target: null,
            detail: 'record JSON is invalid',
        },
        {
            code: 'reference-missing',
            severity: 'degraded',
            owner: { kind: 'character', id: 'char-2' },
            locator: { sourcePath: '$.image', occurrence: 0 },
            target: { kind: 'asset', key: 'assets/portrait.png' },
            detail: 'reference has no target in this library',
        },
    ],
}

const candidates = [
    {
        id: '1:drop-reference',
        action: {
            action: 'drop-reference' as const,
            owner: { kind: 'character', id: 'char-2' },
            sourcePath: '$.image',
            occurrence: 0,
        },
        finding: 1,
        preferred: true,
        discards: true,
    },
]

const journals = [
    {
        id: 'repair-1',
        createdAt: Date.UTC(2026, 8, 15, 5, 0, 0),
        fromRevision: 11,
        toRevision: 12,
        changes: 2,
        heldObjects: 1,
        current: true,
    },
]

async function settle(): Promise<void> {
    for (let index = 0; index < 12; index += 1) await tick()
}

describe('RisuNestDataHealth', () => {
    let mounted: ReturnType<typeof mount> | undefined

    afterEach(async () => {
        if (mounted) await unmount(mounted)
        mounted = undefined
        document.body.replaceChildren()
        vi.clearAllMocks()
    })

    async function setup(
        stored: DataHealthResult | null = null,
        props: Record<string, unknown> = {},
        plan = candidates,
    ): Promise<HTMLElement> {
        maintenance.getNativeDataHealthResult.mockResolvedValue(stored)
        maintenance.planNativeDataHealthRepair.mockResolvedValue(plan)
        maintenance.previewNativeDataHealthRepair.mockImplementation(
            async (selection: string[]) => ({
                selected: candidates.filter((candidate) => selection.includes(candidate.id)),
                answered: selection.length,
                remaining: 2 - selection.length,
                droppedReferences: 1,
                droppedAliases: 0,
                discarding: selection,
                tables: ['characters'],
                proposesSnapshot: true,
            }),
        )
        maintenance.listNativeDataHealthJournals.mockResolvedValue(journals)
        maintenance.applyNativeDataHealthRepair.mockResolvedValue({
            revision: 13,
            journalId: 'repair-1',
            snapshot: null,
            result: { ...damaged, items: [], counts: { blocking: 0, degraded: 0, informational: 0 } },
        })
        maintenance.undoNativeDataHealthRepair.mockResolvedValue({
            revision: 14,
            skipped: ['characters:char-9'],
            result: damaged,
        })
        const target = document.createElement('div')
        document.body.append(target)
        mounted = mount(RisuNestDataHealth, {
            target,
            props: {
                resolveNames: async () => new Map(),
                ...props,
            },
        })
        await settle()
        return target
    }

    it.each([
        { confirmed: false, checked: false },
        { confirmed: true, checked: false },
        { confirmed: true, checked: true },
    ])('discards only the selected recovery record after one required checkbox confirmation: %o', async (confirmation) => {
        const stored: DataHealthResult = { ...damaged, items: [{
            code: 'intent-quarantined', severity: 'degraded', owner: { kind: 'intent', id: 'intent-a' },
            locator: { sourcePath: 'immutable-token', occurrence: 0 }, target: { kind: 'intent', key: 'target' }, detail: 'synthetic failure', intentAction: 'discard',
        }] }
        const cleared = { ...stored, items: [], counts: { blocking: 0, degraded: 0, informational: 0 } }
        alerts.alertCheckboxConfirm.mockResolvedValue(confirmation)
        maintenance.discardNativeDataHealthIntent.mockResolvedValue({ discarded: true, result: cleared })
        const target = await setup(stored, {}, [])
        ;[...target.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.trim() === strings.discardIntent)!.click()
        await settle()
        expect(alerts.alertCheckboxConfirm).toHaveBeenCalledExactlyOnceWith({
            title: strings.discardIntentTitle, description: strings.discardIntentDescription,
            checkboxLabel: strings.discardIntentAcknowledge, actionLabel: strings.discardIntent,
            cancelLabel: languageEnglish.cancel, requireChecked: true,
        })
        if (confirmation.confirmed && confirmation.checked) {
            expect(maintenance.discardNativeDataHealthIntent).toHaveBeenCalledExactlyOnceWith(0, stored.revision, stored.scannedAt)
            expect(target.querySelectorAll('[data-data-health-item]')).toHaveLength(0)
        } else expect(maintenance.discardNativeDataHealthIntent).not.toHaveBeenCalled()
        expect(maintenance.applyNativeDataHealthRepair).not.toHaveBeenCalled()
        expect(repairRuntime.acquireDestructiveReplacementFence).not.toHaveBeenCalled()
    })

    it('offers completion only for native eligibility and refreshes through the mutation fence', async () => {
        const stored: DataHealthResult = { ...damaged, items: [{
            code: 'intent-quarantined', severity: 'degraded', owner: { kind: 'intent', id: 'partial' },
            locator: { sourcePath: 'immutable-token', occurrence: 0 }, target: { kind: 'intent', key: 'target' }, detail: 'synthetic failure', intentAction: 'complete',
        }] }
        const cleared = { ...stored, items: [], counts: { blocking: 0, degraded: 0, informational: 0 } }
        alerts.alertCheckboxConfirm.mockResolvedValue({ confirmed: true, checked: true })
        maintenance.completeNativeDataHealthIntent.mockResolvedValue({ completed: true, revision: stored.revision, result: cleared })
        const target = await setup(stored, {}, [])
        const buttons = [...target.querySelectorAll<HTMLButtonElement>('button')]
        expect(buttons.some(button => button.textContent?.trim() === strings.discardIntent)).toBe(false)
        buttons.find(button => button.textContent?.trim() === strings.completeIntent)!.click()
        await vi.waitFor(() => expect(maintenance.completeNativeDataHealthIntent).toHaveBeenCalled())
        await settle()
        expect(maintenance.completeNativeDataHealthIntent).toHaveBeenCalledExactlyOnceWith(0, stored.revision, stored.scannedAt)
        expect(repairRuntime.acquireDestructiveReplacementFence).toHaveBeenCalledOnce()
        expect(target.querySelectorAll('[data-data-health-item]')).toHaveLength(0)
        expect(maintenance.discardNativeDataHealthIntent).not.toHaveBeenCalled()
    })

    it('retries failed store preparation and keeps scans disabled until it succeeds', async () => {
        const prepare = vi.fn().mockRejectedValueOnce(new Error('synthetic open')).mockResolvedValueOnce(undefined)
        const target = await setup(null, { prepare })
        const buttons = () => [...target.querySelectorAll<HTMLButtonElement>('button')]
        expect(target.textContent).toContain(strings.openFailed)
        expect(buttons().find(button => button.textContent?.trim() === strings.quickScan)?.disabled).toBe(true)
        expect(maintenance.getNativeDataHealthResult).not.toHaveBeenCalled()
        buttons().find(button => button.textContent?.trim() === languageEnglish.retry)!.click()
        await settle()
        expect(prepare).toHaveBeenCalledTimes(2)
        expect(maintenance.getNativeDataHealthResult).toHaveBeenCalledOnce()
        expect(buttons().find(button => button.textContent?.trim() === strings.quickScan)?.disabled).toBe(false)
    })

    it('shows the last diagnosis on open without scanning again', async () => {
        const target = await setup(damaged)
        expect(maintenance.scanNativeDataHealth).not.toHaveBeenCalled()
        const summary = target.querySelector('[data-data-health-summary]')
        expect(summary?.textContent).toContain(strings.severityBlocking)
        expect(summary?.textContent).toContain(
            strings.omitted.replace('{0}', '4'),
        )
        expect(target.querySelectorAll('[data-data-health-group]')).toHaveLength(2)
        expect(target.querySelectorAll('[data-data-health-item]')).toHaveLength(2)
        const groups = [...target.querySelectorAll('[data-data-health-group]')].map(
            (group) => group.textContent ?? '',
        )
        expect(groups[0]).toContain(strings.severityBlockingHelp)
        expect(groups[1]).toContain(strings.severityDegradedHelp)
    })

    it('shows module, chat and message names instead of storage locators', async () => {
        const named: DataHealthResult = {
            ...damaged,
            counts: { blocking: 0, degraded: 3, informational: 0 },
            omitted: 0,
            items: [
                {
                    code: 'reference-invalid',
                    severity: 'degraded',
                    owner: { kind: 'module', id: 'module-1' },
                    locator: { sourcePath: '$.assets[0][1]', occurrence: 0 },
                    target: { kind: 'asset', key: '' },
                    detail: 'reference value cannot be resolved',
                },
                {
                    code: 'reference-missing',
                    severity: 'degraded',
                    owner: { kind: 'conversation', id: 'character-1/chat-1' },
                    locator: { sourcePath: '$.modules[0]', occurrence: 0 },
                    target: { kind: 'module', key: 'missing-module' },
                    detail: 'reference has no target in this library',
                },
                {
                    code: 'reference-missing',
                    severity: 'degraded',
                    owner: { kind: 'conversation', id: 'character-1/chat-1' },
                    locator: { sourcePath: '$.message[7].data', occurrence: 1 },
                    target: { kind: 'inlay', key: 'missing-inlay' },
                    detail: 'reference has no target in this library',
                },
            ],
        }
        const target = await setup(named, {
            resolveNames: async () => new Map([
                [dataHealthOwnerKey('module', 'module-1'), { ownerName: 'Weather' }],
                [dataHealthOwnerKey('conversation', 'character-1/chat-1'), {
                    ownerName: 'Mari / First chat',
                    characterName: 'Mari',
                    conversationName: 'First chat',
                }],
            ]),
        })
        await settle()
        const text = [...target.querySelectorAll('[data-data-health-item]')]
            .map((item) => item.textContent ?? '')
            .join('\n')
        expect(text).toContain(
            strings.moduleAssetMissing.replace('{0}', 'Weather').replace('{1}', '1'),
        )
        expect(text).toContain(
            strings.conversationModuleMissing.replace('{0}', 'Mari').replace('{1}', 'First chat'),
        )
        expect(text).toContain(
            strings.conversationMessageInlayMissing
                .replace('{0}', 'Mari')
                .replace('{1}', 'First chat')
                .replace('{2}', '8'),
        )
        expect(text).not.toContain('character-1/chat-1')
    })

    it('says nothing has been checked before the first scan', async () => {
        const target = await setup(null)
        expect(
            target.querySelector('[data-data-health-summary]')?.textContent,
        ).toContain(strings.never)
        expect(target.querySelectorAll('[data-data-health-group]')).toHaveLength(0)
    })

    it('runs a quick check on request and shows what it found', async () => {
        maintenance.scanNativeDataHealth.mockResolvedValue(damaged)
        const target = await setup(null)
        const button = [...target.querySelectorAll('button')].find(
            (candidate) => candidate.textContent?.trim() === strings.quickScan,
        )
        button?.click()
        await settle()
        expect(maintenance.scanNativeDataHealth).toHaveBeenCalledOnce()
        expect(target.querySelectorAll('[data-data-health-group]')).toHaveLength(2)
        // The repair choices follow the new diagnosis without leaving the screen.
        expect(maintenance.planNativeDataHealthRepair).toHaveBeenCalled()
        expect(target.querySelectorAll('[data-data-health-choice]')).toHaveLength(1)
    })

    it('shows the running check beside the summary instead of only on the button', async () => {
        let release: (result: DataHealthResult) => void = () => {}
        maintenance.scanNativeDataHealth.mockImplementation(
            () => new Promise<DataHealthResult>((resolve) => { release = resolve }),
        )
        const target = await setup(null)
        const button = [...target.querySelectorAll('button')].find(
            (candidate) => candidate.textContent?.trim() === strings.quickScan,
        )
        button?.click()
        await settle()
        const progress = target.querySelector('[data-data-health-progress]')
        expect(progress?.textContent).toContain(strings.quickScanRunning)
        expect(progress?.querySelector('[role="progressbar"]')).not.toBeNull()
        release(damaged)
        await settle()
        expect(target.querySelector('[data-data-health-progress]')).toBeNull()
    })

    it('offers to continue a full check that stopped before it finished', async () => {
        const target = await setup({
            ...damaged,
            depth: 'deep',
            deep: {
                cursor: 'hash-1',
                completedObjects: 1,
                totalObjects: 4,
                completedBytes: 1024,
                totalBytes: 4096,
                complete: false,
            },
        })
        const labels = [...target.querySelectorAll('button')].map((button) =>
            button.textContent?.trim(),
        )
        expect(labels).toContain(strings.resume)
        expect(labels).toContain(strings.restart)
        expect(
            target.querySelector('[data-data-health-summary]')?.textContent,
        ).toContain(strings.deepStopped)
        // Continuing runs every page under the one background hold the scan keeps.
        let holding = false
        const pagesHeld: boolean[] = []
        maintenance.holdNativeDataHealthScan.mockImplementationOnce(async operation => {
            holding = true
            try { return await operation() } finally { holding = false }
        })
        maintenance.deepScanNativeDataHealth.mockImplementationOnce(async () => {
            pagesHeld.push(holding)
            return { ...damaged, depth: 'deep', deep: { cursor: null, completedObjects: 4, totalObjects: 4, completedBytes: 4096, totalBytes: 4096, complete: true } }
        })
        ;[...target.querySelectorAll('button')].find(button => button.textContent?.trim() === strings.resume)!.click()
        await vi.waitFor(() => expect(pagesHeld).toEqual([true]))
    })

    it('links the cleanup group to the unused image screen instead of deleting here', async () => {
        const onOpenUnusedImages = vi.fn()
        const target = await setup(
            {
                ...damaged,
                counts: { blocking: 0, degraded: 0, informational: 1 },
                items: [
                    {
                        code: 'object-unreferenced',
                        severity: 'informational',
                        owner: { kind: 'asset', id: 'abcd' },
                        locator: null,
                        target: null,
                        detail: 'no alias points at this object',
                    },
                ],
            },
            { onOpenUnusedImages },
        )
        const link = [...target.querySelectorAll('button')].find(
            (button) => button.textContent?.trim() === strings.gcLink,
        )
        expect(link).toBeTruthy()
        link?.click()
        expect(onOpenUnusedImages).toHaveBeenCalledOnce()
    })

    it.each([
        {
            name: 'an incomplete recovery record with the error it stopped on',
            item: {
                code: 'intent-quarantined',
                severity: 'degraded',
                owner: { kind: 'intent', id: 'synthetic-request' },
                locator: null,
                target: { kind: 'intent', key: 'commit' },
                detail: 'synthetic store failure',
            },
            counts: { blocking: 0, degraded: 1, informational: 0 },
            label: strings.codeIntentQuarantined,
            help: strings.codeIntentQuarantinedHelp,
            severityHelp: strings.severityDegradedHelp,
            shown: 'synthetic store failure',
        },
        {
            name: 'an oversized asset list with its owner',
            item: {
                code: 'owner-manifest-too-large',
                severity: 'blocking',
                owner: { kind: 'character-additional-assets', id: 'synthetic-character' },
                locator: null,
                target: null,
                detail: 'owner manifest exceeds the portable backup size limit',
            },
            counts: { blocking: 1, degraded: 0, informational: 0 },
            label: strings.codeOwnerManifestTooLarge,
            help: strings.codeOwnerManifestTooLargeHelp,
            severityHelp: strings.severityBlockingHelp,
            shown: 'synthetic-character',
        },
    ] satisfies {
        name: string
        item: DataHealthResult['items'][number]
        counts: DataHealthResult['counts']
        label: string
        help: string
        severityHelp: string
        shown: string
    }[])('lists $name under its own label and help', async ({ item, counts, label, help, severityHelp, shown }) => {
        const target = await setup({ ...damaged, counts, omitted: 0, items: [item] })
        const group = target.querySelector('[data-data-health-group]')
        expect(group?.querySelector('summary')?.textContent).toContain(label)
        expect(group?.textContent).toContain(help)
        expect(group?.textContent).not.toContain(severityHelp)
        expect(group?.querySelector('[data-data-health-item]')?.textContent?.trim()).toBe(shown)
    })

    it.each([true, false, 'failure'])('waits for report save settlement (%s) before reporting the outcome', async (result) => {
        let resolve!: (value: boolean) => void
        let reject!: (error: unknown) => void
        files.downloadFile.mockImplementationOnce(() => new Promise<boolean>((yes, no) => { resolve = yes; reject = no }))
        const target = await setup(damaged)
        const save = [...target.querySelectorAll('button')].find(button => button.textContent?.trim() === strings.saveReport)
        save?.click()
        await settle()
        expect(alerts.alertNormal).not.toHaveBeenCalled()
        if (result === 'failure') reject(new Error('write failed'))
        else resolve(result as boolean)
        await settle()
        if (result === true) expect(alerts.alertNormal).toHaveBeenCalledExactlyOnceWith(strings.saved)
        else expect(alerts.alertNormal).not.toHaveBeenCalled()
        if (result === 'failure') expect(alerts.alertError).toHaveBeenCalledExactlyOnceWith(strings.saveFailed)
        else expect(alerts.alertError).not.toHaveBeenCalled()
    })

    it('saves a report that carries no name unless the reader asks', async () => {
        const target = await setup(damaged)
        const save = [...target.querySelectorAll('button')].find(
            (button) => button.textContent?.trim() === strings.saveReport,
        )
        save?.click()
        await settle()
        const [, report] = files.downloadFile.mock.calls[0] as [string, string]
        expect(report).toContain('names\tmasked')
        // Identities and locators stay; a display name never appears under this profile.
        expect(report).toContain('character:char-1')
        expect(report).toContain('target=asset:assets/portrait.png')
        expect(report).not.toContain('name=')
    })


    it('offers one answer per problem and counts what is selected', async () => {
        const target = await setup(damaged)
        const choices = target.querySelectorAll('[data-data-health-choice]')
        expect(choices).toHaveLength(1)
        expect(choices[0].textContent).toContain(strings.actionDropReference)
        expect(target.querySelector('[data-data-health-preview]')).toBeNull()
        expect(
            target.querySelector('[data-data-health-apply]')?.textContent,
        ).toContain(strings.repairSelected.replace('{0}', '1'))
        expect(
            target.querySelector('[data-data-health-apply]')?.textContent,
        ).toContain(strings.repairSnapshotHelp.replace('{0}', '1'))
    })

    it('clears and restores every answer from the select-all box', async () => {
        const target = await setup(damaged)
        const selectAll = target.querySelector<HTMLInputElement>(
            '[data-data-health-select-all] input[type="checkbox"]',
        )
        expect(selectAll?.checked).toBe(true)
        selectAll?.click()
        await settle()
        expect(
            target.querySelector('[data-data-health-select-all]')?.textContent,
        ).toContain(strings.repairSelected.replace('{0}', '0'))
        const apply = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
            (button) => button.textContent?.trim() === strings.repairApply,
        )
        expect(apply?.disabled).toBe(true)
        selectAll?.click()
        await settle()
        expect(
            target.querySelector('[data-data-health-select-all]')?.textContent,
        ).toContain(strings.repairSelected.replace('{0}', '1'))
        expect(apply?.disabled).toBe(false)
    })

    it('applies the selection and shows the diagnosis of the repaired library', async () => {
        const target = await setup(damaged)
        const apply = [...target.querySelectorAll('button')].find(
            (button) => button.textContent?.trim() === strings.repairApply,
        )
        apply?.click()
        await vi.waitFor(() => expect(maintenance.applyNativeDataHealthRepair).toHaveBeenCalled())
        await settle()
        expect(maintenance.applyNativeDataHealthRepair).toHaveBeenCalledWith(
            ['1:drop-reference'],
            true,
            damaged.revision,
            damaged.scannedAt,
        )
        expect(target.querySelectorAll('[data-data-health-group]')).toHaveLength(0)
    })

    it('lists the repairs that can still be undone and reports what an undo left', async () => {
        const target = await setup(damaged)
        const entries = target.querySelector('[data-data-health-journals]')
        expect(entries?.textContent).toContain('2')
        const undo = [...target.querySelectorAll('button')].find(
            (button) => button.textContent?.trim() === strings.undoAction,
        )
        undo?.click()
        await vi.waitFor(() => expect(maintenance.undoNativeDataHealthRepair).toHaveBeenCalled())
        await settle()
        expect(maintenance.undoNativeDataHealthRepair).toHaveBeenCalledWith('repair-1', damaged.revision)
        expect(
            target.querySelector('[data-data-health-skipped]')?.textContent,
        ).toContain('characters:char-9')
    })

    it('locks every repair choice while the repair runs', async () => {
        let release: (result: unknown) => void = () => {}
        maintenance.applyNativeDataHealthRepair.mockImplementation(
            () => new Promise((resolve) => { release = resolve }),
        )
        const target = await setup(damaged)
        const boxes = () => [
            ...target.querySelectorAll<HTMLInputElement>(
                '[data-data-health-select-all] input[type="checkbox"], [data-data-health-choice] input[type="checkbox"], [data-data-health-apply] input[type="checkbox"]',
            ),
        ]
        expect(boxes().length).toBeGreaterThan(2)
        expect(boxes().some((box) => box.disabled)).toBe(false)

        const apply = [...target.querySelectorAll('button')].find(
            (button) => button.textContent?.trim() === strings.repairApply,
        )
        apply?.click()
        await settle()

        expect(boxes().every((box) => box.disabled)).toBe(true)
        release({
            revision: 13,
            journalId: 'repair-1',
            snapshot: null,
            result: { ...damaged, items: [], counts: { blocking: 0, degraded: 0, informational: 0 } },
        })
        await settle()
    })

    it('says so when nothing can be fixed automatically', async () => {
        const target = await setup(damaged, {}, [])
        expect(
            target.querySelector('[data-data-health-repair]')?.textContent,
        ).toContain(strings.repairNone)
    })

    it('asks for a new check instead of a load failure when the data changed after the shown result', async () => {
        maintenance.planNativeDataHealthRepair.mockRejectedValueOnce({ code: 'revision-conflict', expected: 12, actual: 13 })
        const target = await setup(damaged)
        const summary = () => target.querySelector('[data-data-health-summary]')?.textContent ?? ''
        expect(summary()).toContain(strings.outdated)
        expect(summary()).not.toContain(strings.loadFailed)
        expect(target.querySelector('[data-data-health-repair]')).toBeNull()
        expect(target.textContent).not.toContain(strings.repairNone)
        expect(target.querySelectorAll('[data-data-health-group]')).toHaveLength(2)

        maintenance.scanNativeDataHealth.mockResolvedValue({ ...damaged, revision: 13 })
        const quickScan = [...target.querySelectorAll<HTMLButtonElement>('button')].find(
            (button) => button.textContent?.trim() === strings.quickScan,
        )
        expect(quickScan?.disabled).toBe(false)
        quickScan?.click()
        await settle()
        expect(summary()).not.toContain(strings.outdated)
        expect(target.querySelectorAll('[data-data-health-choice]')).toHaveLength(1)
    })
})
