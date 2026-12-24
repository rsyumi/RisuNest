<script lang="ts">
    import { diagnosticInfo, formatErrorDetails } from 'src/ts/diagnostics'
    import { onMount, untrack } from 'svelte'
    import {
        ArrowRight,
        Check,
        ChevronLeft,
        ChevronRight,
        Cloud,
        Copy,
        FileDown,
        FolderOpen,
        Globe,
        HardDrive,
        Info,
        LoaderCircle,
        MonitorSmartphone,
        Pause,
        Server,
        Smartphone,
        TriangleAlert,
        User,
        X as XIcon,
    } from '@lucide/svelte'

    import { changeLanguage, currentLocale, displayedLocale, language } from 'src/lang'
    import { UI_LANGUAGES, storedLanguage, uiLanguageFor } from 'src/lang/uiLanguages'
    import { alertConfirm, alertError, alertNormal, openRisuAccountLogin } from 'src/ts/alert'
    import { restoreNativeOfficialAccountBackup } from 'src/ts/storage/sync/nativeOfficialAccountOperations'
    import { NativeAccountLoginError } from 'src/ts/storage/sync/nativeOfficialAccountFlow'
    import { fileOperationErrorWasPresented, presentFileOperationError } from 'src/ts/storage/fileOperationErrorPresentation'
    import { hubURL } from 'src/ts/characterCards'
    import { getVersionString } from 'src/ts/globalApi.svelte'
    import { updateTextThemeAndCSS } from 'src/ts/gui/colorscheme'
    import {
        buildNativeFileJobDialogModel,
        type NativeFileJobDialogStageState,
    } from 'src/ts/gui/nativeFileJobDialogModel'
    import { isTauri, isTauriAndroid } from 'src/ts/platform'
    import { prebuiltPresets } from 'src/ts/process/templates/templates'
    import { setPreset } from 'src/ts/storage/database.svelte'
    import {
        cancelActiveNativeFileOperation,
        dismissNativeFileOperationOutcome,
        retryPortableRestoreBodiesFromOutcome,
        nativeFileJobHost,
        nativeFileOperation,
        nativeFileOperationOutcome,
    } from 'src/ts/storage/nativeFileJobManager'
    import {
        isExpectedHubMessage,
        resolveExpectedOfficialAccountMessageUrl,
    } from 'src/ts/storage/officialAccountMessage'
    import { persistentWorkingSetRefreshRevision } from 'src/ts/storage/persistentDataRuntime.svelte'
    import { restoreBackupFromSystemPicker } from 'src/ts/storage/portableBackupFileRouteProduction.svelte'
    import { importRisuSaveFromSystemPicker } from 'src/ts/storage/risuSaveFileRouteProduction.svelte'
    import { getExternalStorageBridge } from 'src/ts/storage/sync/external/bridge'
    import {
        externalJobIsActive,
        mergeExternalHistoryItems,
    } from 'src/ts/storage/sync/external/connection'
    import {
        refreshExternalStorageProductionState,
        requestExternalStorageRestore,
    } from 'src/ts/storage/sync/external/production'
    import type {
        ExternalConnectionResult,
        ExternalConnectionSummary,
        ExternalHistoryItem,
        ExternalJobSummary,
    } from 'src/ts/storage/sync/external/types'
    import { getNativeOfficialAccountFlow } from 'src/ts/storage/sync/nativeOfficialAccountFlow'
    import ServerSyncSettings from 'src/lib/Setting/Pages/ServerSyncSettings.svelte'
    import type { ServerConfig } from 'src/ts/storage/sync/serverSync'
    import type { AssetResidencyPolicy } from 'src/ts/storage/sync/serverAssetResidency'
    import { connectServerSync, dismissServerSyncConnectionFailure, getServerSyncController } from 'src/ts/storage/sync/serverSyncProduction'
    import { canScanServerRegistration } from 'src/ts/storage/sync/serverSyncQr'
    import { createNativeSyncBindingBridge } from 'src/ts/storage/sync/bindingNative'
    import ConnectionForm from 'src/lib/Setting/ExternalStorage/ConnectionForm.svelte'
    import ExternalTransferProgress from 'src/lib/Setting/ExternalStorage/ExternalTransferProgress.svelte'
    import {
        externalConnectionFolder,
        externalConnectionTitle,
        externalErrorMessage,
        externalStorageStrings,
    } from 'src/lib/Setting/ExternalStorage/strings'
    import { DBState } from 'src/ts/stores.svelte'

    import {
        INITIAL_ONBOARDING_FLOW,
        accountRestoreApplied,
        goToOnboardingState,
        onboardingStep,
        onboardingSummary,
        type OnboardingState,
    } from './onboardingFlow'
    import {
        bindExternalOnboardingTarget,
        externalOnboardingRestorable,
        externalOnboardingRestoreAreas,
        externalOnboardingRestoreRestarts,
    } from './externalStorageOnboardingFlow'
    import { onboardingHold } from './onboardingGate'
    import { observeOnboardingWeave } from './onboardingWeave'

    const strings = language
    const t = $derived(strings.risuNest.onboarding)

    {
        const initialLanguage = uiLanguageFor(navigator.language)
        changeLanguage(initialLanguage)
        DBState.db.language = storedLanguage(initialLanguage)
    }

    let flow = $state(INITIAL_ONBOARDING_FLOW)
    const step = $derived(onboardingStep(flow.state))

    let weaveCanvas = $state<HTMLCanvasElement | undefined>()
    let importBusy = $state(false)
    let accountBusy = $state(false)
    let loginOpen = $state(false)
    let loginUrl = $state('')
    let loginFrame = $state<HTMLIFrameElement | undefined>()

    // The shared import dialog's view model, drawn in this panel instead of
    // the popup while the onboarding is up. `now` only feeds the elapsed time.
    let now = $state(Date.now())
    const job = $derived(
        buildNativeFileJobDialogModel(
            $nativeFileOperation,
            $nativeFileOperationOutcome,
            now,
        ),
    )
    const jobShown = $derived(job.open && !job.compact)
    const jobDetails = $derived(formatErrorDetails($diagnosticInfo, job.terminal?.details || job.terminal?.reason || job.terminal?.summary || ''))
    const jobRecoveryRequired = $derived($nativeFileOperationOutcome?.error?.recoveryRequired === true)
    const accountRetryAvailable = $derived(!!$nativeFileOperationOutcome?.status?.officialAssets?.operationId
        && ['failed', 'cancelled'].includes($nativeFileOperationOutcome.status.officialAssets.state)
        && !['account-changed', 'library-changed'].includes($nativeFileOperationOutcome.status.officialAssets.reason ?? ''))
    const bodyRetryAvailable = $derived($nativeFileOperationOutcome?.status?.kind === 'restore-portable-backup'
        && $nativeFileOperationOutcome.status.restoreAdoptionConfirmed === true
        && $nativeFileOperationOutcome.status.portableBodyRetry?.pending === true
        && $nativeFileOperationOutcome.status.portableBodyRetry.available === true
        && !$nativeFileOperationOutcome.status.portableBodyRetry.sourceRequired)
    const stoppedAccountRestore = $derived($nativeFileOperationOutcome?.state === 'cancelled'
        && $nativeFileOperationOutcome.status?.officialAssets?.state === 'cancelled'
        && $nativeFileOperationOutcome.status.activationRevision !== undefined)
    // The restored data is in place, so the reader can move on unless the screen still waits for a refresh or the result is unknown.
    const committedRecovery = $derived((jobRecoveryRequired || stoppedAccountRestore)
        && $nativeFileOperationOutcome?.error?.code !== 'activation-outcome-unresolved'
        && $persistentWorkingSetRefreshRevision === null)
    const jobTicking = $derived(jobShown && job.terminal === null)
    let jobDetailsOpen = $state(false)
    let jobDetailsCopied = $state(false)

    type StageRow = {
        stage: string
        label: string
        state: NativeFileJobDialogStageState
        detail: string
    }

    // The external storage screen. The shared connection form collects the
    // recovery key; this component runs what the repository is opened for.
    const externalBridge = isTauri ? getExternalStorageBridge() : undefined
    /** How many empty history pages one request reads past before stopping. */
    const EXTERNAL_HISTORY_STEPS = 4
    const ex = $derived(t.external)
    const externalStrings = $derived(externalStorageStrings(DBState.db.language))
    let externalConnection = $state<ExternalConnectionSummary | undefined>()
    let externalStage = $state<'connect' | 'choose' | 'working' | 'error'>('connect')
    let externalWorking = $state(false)
    let externalError = $state('')
    let externalHistory = $state<ExternalHistoryItem[]>([])
    let externalCursor = $state<string | undefined>()
    let externalSelected = $state('')
    let externalJob = $state<ExternalJobSummary | undefined>()
    let externalKey = $state(0)
    const externalRestorable = $derived(externalOnboardingRestorable(externalHistory))
    // The native side owns the job; this reads its progress while it runs.
    $effect(() => {
        if (externalStage !== 'working' || !externalBridge || externalConnection?.purpose === 'sync') return
        let stopped = false
        let reading = false
        const read = async () => {
            if (reading) return
            reading = true
            try {
                const state = await externalBridge.getState()
                if (stopped) return
                externalJob = state.jobs.find(
                    (job) => job.connectionId === externalConnection?.id && externalJobIsActive(job),
                )
            } catch {
                // The screen keeps its own error; a progress read may fail.
            } finally { reading = false }
        }
        void read()
        const timer = setInterval(() => void read(), 1200)
        return () => {
            stopped = true
            clearInterval(timer)
            externalJob = undefined
        }
    })

    $effect(() => {
        if (!jobTicking) return
        now = Date.now()
        const timer = setInterval(() => {
            now = Date.now()
        }, 1000)
        return () => clearInterval(timer)
    })

    $effect(() => {
        if (jobTicking) {
            jobDetailsOpen = false
            jobDetailsCopied = false
        }
    })

    onMount(() => {
        // A restored database carries its own `didFirstSetup`; the hold keeps
        // this screen up until the reader presses start.
        onboardingHold.set(true)
        // Backup restores report through the shared operation stores; this
        // panel draws them while it is up, so the popup stays closed.
        nativeFileJobHost.set('onboarding')
        const stopWeave = weaveCanvas
            ? observeOnboardingWeave(weaveCanvas)
            : () => {}
        return () => {
            stopWeave()
            nativeFileJobHost.set('dialog')
            onboardingHold.set(false)
        }
    })

    async function goTo(state: OnboardingState): Promise<void> {
        flow = goToOnboardingState(flow, state)
    }

    function setLanguage(value: string): void {
        DBState.db.language = storedLanguage(uiLanguageFor(value))
        void changeLanguage(value, () => {
            DBState.db.language = storedLanguage(currentLocale())
            void alertError(language.dialogs.languageUnavailable)
        })
    }

    /** Where the library on this device is synced, or `undefined` when that cannot be read. */
    async function libraryBinding(): Promise<'none' | 'server' | 'external' | undefined> {
        if (!isTauri) return 'none'
        try {
            return (await createNativeSyncBindingBridge().state()).target.kind
        } catch {
            return undefined
        }
    }

    /** The defaults a reader who skips setup would otherwise have to choose. */
    async function startFresh(): Promise<void> {
        // Data that arrived outside this screen, such as a backup opened from
        // a file manager, already carries its own settings.
        if (DBState.db.didFirstSetup) {
            flow = goToOnboardingState(flow, 'done', 'import')
            return
        }
        // A library with data keeps its settings too. A synced library shares
        // them with every other device.
        const binding = await libraryBinding()
        if (binding !== 'none' || DBState.db.characters.length > 0) {
            flow = goToOnboardingState(flow, 'done', binding === 'server' || binding === 'external' ? binding : 'existing')
            return
        }
        DBState.db = setPreset(DBState.db, prebuiltPresets.OAI2)
        DBState.db.textTheme = 'highcontrast'
        updateTextThemeAndCSS()
        DBState.db.maxContext = 16000
        DBState.db.maxResponse = 1000
        DBState.db.claudeCachingExperimental = true
        flow = goToOnboardingState(flow, 'done', 'fresh')
    }

    function finish(): void {
        DBState.db.didFirstSetup = true
        dismissNativeFileOperationOutcome()
        onboardingHold.set(false)
    }

    /**
     * Both import routes report through the shared operation stores. The job
     * panel draws the progress and outcome, and the reader moves on from it.
     * A first run has nothing to lose, so the native route skips the
     * replacement confirmation it shows in the settings.
     */
    async function runImport(): Promise<void> {
        if (importBusy) return
        importBusy = true
        const callStartedAt = Date.now()
        try {
            if (isTauri) await restoreBackupFromSystemPicker({ firstRun: true,
                afterCommittedRecovery: async () => { continueAfterImport() },
            })
            else await importRisuSaveFromSystemPicker()
        } catch (error) {
            presentFileOperationError('import', error, callStartedAt)
        } finally {
            importBusy = false
        }
    }

    function continueAfterImport(): void {
        dismissNativeFileOperationOutcome()
        flow = goToOnboardingState(flow, 'done', 'import')
        onboardingHold.set(false)
    }

    async function copyJobDetails(): Promise<void> {
        const details = job.terminal ? jobDetails : ''
        if (!details) return
        try {
            await navigator.clipboard.writeText(details)
            jobDetailsCopied = true
            setTimeout(() => {
                jobDetailsCopied = false
            }, 1500)
        } catch {
            jobDetailsCopied = false
        }
    }

    function externalWhen(value: string): string {
        const time = Number(value)
        return Number.isFinite(time) ? new Date(time).toLocaleString() : '—'
    }


    function resetExternal(): void {
        externalConnection = undefined
        externalStage = 'connect'
        externalWorking = false
        externalError = ''
        externalHistory = []
        externalCursor = undefined
        externalSelected = ''
        externalJob = undefined
        externalKey += 1
    }

    let serverConnecting = false
    let serverConnectFailed = false

    async function onServerConnected(config: ServerConfig, newDevice: boolean, policy?: AssetResidencyPolicy): Promise<void> {
        serverConnecting = true
        try {
            const outcome = await connectServerSync(config, newDevice, policy)
            if (outcome.kind === 'bound' && flow.state === 'sync-server') {
                flow = goToOnboardingState(flow, 'done', 'server')
            }
        } catch (error) {
            serverConnectFailed = true
            throw error
        } finally {
            serverConnecting = false
        }
    }

    // A device already connected to the server has nothing left to set up
    // here. After a connection on this screen fails, its error stays up until
    // sync runs. Leaving the screen without connecting drops that error, so
    // the sync settings do not show it later.
    $effect(() => {
        if (flow.state !== 'sync-server' || !isTauri) return
        serverConnectFailed = false
        const unsubscribe = getServerSyncController().subscribe((view) => {
            if (flow.state !== 'sync-server' || serverConnecting) return
            if (!view.status.bound || view.bindingIncomplete) return
            if (serverConnectFailed && (view.paused || view.error)) return
            flow = goToOnboardingState(flow, 'done', 'server')
        })
        return () => {
            unsubscribe()
            dismissServerSyncConnectionFailure()
        }
    })

    async function onExternalConnected(result: ExternalConnectionResult): Promise<void> {
        externalConnection = result.connection
        externalError = ''
        externalStage = 'choose'
        try {
            await refreshExternalStorageProductionState()
        } catch (cause) {
            externalFailure(cause)
            return
        }
        if (result.connection.purpose === 'sync') {
            await connectExternalSync()
            return
        }
        await loadExternalHistory(false)
    }

    async function connectExternalSync(): Promise<void> {
        if (!externalConnection || externalWorking) return
        externalWorking = true
        externalStage = 'working'
        externalError = ''
        try {
            const outcome = await bindExternalOnboardingTarget(externalConnection.id)
            if (outcome.kind === 'bound') flow = goToOnboardingState(flow, 'done', 'external')
            else externalStage = 'connect'
        } catch (cause) { externalFailure(cause) }
        finally { externalWorking = false }
    }

    async function loadExternalHistory(append: boolean): Promise<void> {
        const connection = externalConnection
        if (!externalBridge || !connection || externalWorking) return
        externalWorking = true
        try {
            let items = append ? externalHistory : []
            let cursor = append ? externalCursor : undefined
            // The first page holds kept and conflict copies only, so a
            // repository that just holds backups answers it with nothing.
            for (let step = 0; step < EXTERNAL_HISTORY_STEPS; step += 1) {
                const page = await externalBridge.listHistory(connection.id, cursor)
                items = mergeExternalHistoryItems(items, page.items)
                cursor = page.nextCursor
                if (page.items.length > 0 || !cursor) break
            }
            externalHistory = items
            externalCursor = cursor
            const restorable = externalOnboardingRestorable(items)
            if (!restorable.some((item) => item.id === externalSelected)) {
                externalSelected = restorable[0]?.id ?? ''
            }
            externalError = ''
        } catch (cause) {
            externalFailure(cause)
        } finally {
            externalWorking = false
        }
    }

    function externalFailure(cause: unknown): void {
        externalError = externalErrorMessage(externalStrings, cause)
        externalStage = 'error'
    }

    async function restoreExternalBackup(): Promise<void> {
        const connection = externalConnection
        const item = externalRestorable.find((entry) => entry.id === externalSelected)
        if (!connection || !item || externalWorking) return
        externalWorking = true
        externalError = ''
        externalStage = 'working'
        try {
            await requestExternalStorageRestore(
                connection.id,
                item.snapshotId,
                externalOnboardingRestoreAreas(item),
            )
            flow = goToOnboardingState(flow, 'done', 'external')
        } catch (cause) {
            externalFailure(cause)
        } finally {
            externalWorking = false
        }
    }

    async function openAccountLogin(): Promise<void> {
        await openRisuAccountLogin(() => {
            loginUrl = hubURL + '/hub/login'
            loginOpen = true
        })
    }

    function closeAccountLogin(): void {
        loginOpen = false
    }

    async function restoreAccountBackup(): Promise<void> {
        if (accountBusy) return
        accountBusy = true
        let restarting = false
        const startedAt = Date.now()
        try {
            // The account snapshot, the same one the backup settings restore.
            // The versioned /hub/backup list is a rollback tool for readers
            // already running on account storage, not a way onto a new device.
            const result = await restoreNativeOfficialAccountBackup()
            if (result?.kind === 'missing') {
                alertNormal(strings.risuNest.backup.officialMissing)
                return
            }
            if (!result || !accountRestoreApplied(result.kind)) {
                alertNormal(t.accountFound.notRestored)
                return
            }
            // An activated snapshot restarts the app, so the button stays busy
            // until the process goes.
            restarting = true
        } catch (error) {
            presentFileOperationError('import', error, startedAt, {
                fallbackMessage: strings.risuNest.backup.accountRestoreFailed,
                committedMessage: strings.risuNest.backup.accountRestoreCommittedRestartFailed,
            })
        } finally {
            if (!restarting) accountBusy = false
        }
    }
</script>

<svelte:window
    onkeydown={(event) => {
        if (loginOpen && event.key === 'Escape') closeAccountLogin()
    }}
    onmessage={async (event) => {
        if (!loginOpen) return
        const message = event.data?.msg
        const expectedUrl = resolveExpectedOfficialAccountMessageUrl(
            message?.type,
            hubURL,
            loginUrl,
        )
        if (
            !isExpectedHubMessage(event, expectedUrl, loginFrame?.contentWindow)
        )
            return
        if (!message?.data?.vaild) return
        loginOpen = false
        const credential = {
            id: message.id,
            token: message.token,
            data: message.data,
        }
        try {
            DBState.db.account =
                await getNativeOfficialAccountFlow().login(credential)
        } catch (error) {
            alertError(error instanceof NativeAccountLoginError && !error.rolledBack
                ? strings.risuNest.account.loginRollbackFailed
                : strings.risuNest.account.loginFailed)
            return
        }
        flow = goToOnboardingState(flow, 'sync-account-found', 'account')
    }}
/>

{#snippet steps(place: 'top' | 'bottom')}
    <ol class="steps {place}">
        {#each [t.stepStart, t.stepData, t.stepDone] as label, index}
            <li
                class:on={step === index + 1}
                class:past={step > index + 1}
                aria-current={step === index + 1 ? 'step' : undefined}
            >
                <i aria-hidden="true"></i><span>{label}</span>
            </li>
        {/each}
    </ol>
{/snippet}

{#snippet back(target: OnboardingState, label: string)}
    <button class="back" type="button" onclick={() => goTo(target)}>
        <ChevronLeft />{label}
    </button>
{/snippet}

{#snippet externalRepositoryChip()}
    {#if externalConnection}
        {@const folder = externalConnectionFolder(externalStrings, externalConnection)}
        <div class="file">
            <HardDrive />
            <span class="name"
                >{externalConnectionTitle(externalStrings, externalConnection)}</span
            >
            {#if folder}<span class="dim">{folder}</span>{/if}
        </div>
    {/if}
{/snippet}

{#snippet bar(percent: number | null, label: string)}
    <div
        class="track"
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
    >
        <div
            class="fill"
            class:pulse={percent === null}
            style:width={percent === null ? '100%' : `${percent}%`}
        ></div>
    </div>
{/snippet}

{#snippet stageList(rows: StageRow[])}
    {#if rows.length > 0}
        <ol class="stages">
            {#each rows as row (row.stage)}
                <li data-state={row.state}>
                    <span class="mark">
                        {#if row.state === 'done'}<Check />
                        {:else if row.state === 'active'}<LoaderCircle />
                        {:else if row.state === 'stopped'}<XIcon />{/if}
                    </span>
                    <span class="label">{row.label}</span>
                    {#if row.detail}<span class="detail">{row.detail}</span
                        >{/if}
                </li>
            {/each}
        </ol>
    {/if}
{/snippet}

<div class="onb-root" class:keep-all={DBState.db.language === 'ko'}>
    <div class="onb">
        <aside class="brand">
            <canvas bind:this={weaveCanvas} aria-hidden="true"></canvas>
            <div class="brand-top">
                <img
                    class="wm"
                    src="/wordmark-transparent.svg"
                    alt="RisuNest"
                />
                {@render steps('top')}
            </div>
            <div class="brand-copy">
                <p class="eyebrow">{t.eyebrow}</p>
                <p class="brand-title">{t.brandTitle}</p>
                <p class="desc">{t.brandDesc}</p>
            </div>
            {@render steps('bottom')}
        </aside>

        <section class="panel">
            {#if jobShown}
                <div class="panel-in">
                    <h1>{job.title}</h1>
                    {#if job.terminal === null}
                        <p class="lead">{t.import.warning}</p>
                    {/if}
                    {#if job.sourceName || job.subtitle}
                        <div class="file">
                            <FileDown />
                            <span class="name">{job.sourceName}</span>
                            {#if job.sourceSize}<span class="dim"
                                    >{job.sourceSize}</span
                                >{/if}
                            {#if job.subtitle}<span class="tag"
                                    >{job.subtitle}</span
                                >{/if}
                        </div>
                    {/if}
                    {@render bar(
                        job.indeterminate ? null : (job.overallPercent ?? 0),
                        job.title,
                    )}
                    <p class="meta">
                        <span
                            >{job.overallPercent !== null
                                ? `${job.overallPercent}%`
                                : job.terminal
                                  ? ''
                                  : strings.risuNest.importDialog
                                        .preparing}</span
                        >
                        <span>{job.overallText}</span>
                        <span class="dim">{job.elapsed}</span>
                    </p>
                    {#if job.terminal}
                        <p
                            class="result"
                            class:succeeded={job.terminal.state === 'succeeded'}
                            class:failed={job.terminal.state === 'failed'}
                            class:cancelled={job.terminal.state === 'cancelled'}
                            role="status"
                        >
                            {job.terminal.summary}
                        </p>
                        {#if job.terminal.reason}<p class="reason">
                                {job.terminal.reason}
                            </p>{/if}
                    {/if}
                    {@render stageList(job.stages)}
                    {#if job.currentItem}<p class="item">
                            {job.currentItem}
                        </p>{/if}
                    {#if job.counters.length > 0}
                        <dl class="counts" style:--cards={job.counters.length}>
                            {#each job.counters as counter (counter.key)}
                                <div>
                                    <dt>{counter.label}</dt>
                                    <dd>{counter.value}</dd>
                                </div>
                            {/each}
                        </dl>
                    {/if}
                    {#if job.warnings.length > 0}
                        <ul class="warnings">
                            {#each job.warnings as warning}<li>
                                    {warning}
                                </li>{/each}
                        </ul>
                    {/if}
                    {#if job.terminal && (job.terminal.details || job.terminal.state === 'failed')}
                        <div class="details">
                            <button
                                class="btn ghost"
                                type="button"
                                onclick={() => {
                                    jobDetailsOpen = !jobDetailsOpen
                                }}
                            >
                                {jobDetailsOpen
                                    ? strings.risuNest.importDialog
                                          .errorDetailsHide
                                    : strings.risuNest.importDialog.errorDetails}
                            </button>
                            {#if jobDetailsOpen}
                                <div class="details-body">
                                    <button
                                        class="copy"
                                        type="button"
                                        title={jobDetailsCopied
                                            ? strings.risuNest.importDialog
                                                  .copied
                                            : strings.risuNest.importDialog
                                                  .copyDetails}
                                        aria-label={strings.risuNest
                                            .importDialog.copyDetails}
                                        onclick={copyJobDetails}
                                    >
                                        {#if jobDetailsCopied}<Check
                                            />{:else}<Copy />{/if}
                                    </button>
                                    <pre>{jobDetails}</pre>
                                </div>
                            {/if}
                        </div>
                    {/if}
                    <div class="actions">
                        {#if job.cancelVisible}
                            <button
                                class="btn ghost"
                                type="button"
                                disabled={!job.cancelEnabled}
                                onclick={cancelActiveNativeFileOperation}
                            >
                                {job.cancelLabel}
                            </button>
                            {#if job.cancelNote}<span class="dim"
                                    >{job.cancelNote}</span
                                >{/if}
                        {/if}
                        {#if job.closeVisible}
                            {#if job.terminal?.state === 'succeeded'}
                                <button
                                    class="btn primary"
                                    type="button"
                                    onclick={continueAfterImport}
                                >
                                    {t.import.next}<ArrowRight />
                                </button>
                            {:else}
                                {#if accountRetryAvailable}
                                    <button class="btn" type="button" onclick={() => {
                                        const startedAt = Date.now()
                                        void import('src/ts/storage/sync/nativeOfficialAccountOperations').then(module => module.retryNativeOfficialAccountAssetsFromOutcome()).then(continueAfterImport).catch(async error => {
                                            if (fileOperationErrorWasPresented('import', startedAt)) return
                                            const { failureReason } = await import('src/ts/gui/nativeFileJobDialogModel')
                                            alertError(failureReason(error?.code ?? ''))
                                        })
                                    }}>{strings.retry}</button>
                                {/if}
                                {#if bodyRetryAvailable}
                                    <button class="btn" type="button" onclick={() => {
                                        void retryPortableRestoreBodiesFromOutcome().then(continueAfterImport).catch(() => {})
                                    }}>{strings.retry}</button>
                                {/if}
                                {#if committedRecovery}
                                    <button
                                        class="btn primary"
                                        type="button"
                                        onclick={continueAfterImport}
                                    >
                                        {t.import.next}<ArrowRight />
                                    </button>
                                {:else if !jobRecoveryRequired}
                                    <button
                                        class="btn"
                                        type="button"
                                        onclick={dismissNativeFileOperationOutcome}
                                    >
                                        {strings.risuNest.importDialog.close}
                                    </button>
                                {/if}
                            {/if}
                        {/if}
                    </div>
                </div>
            {:else}
                {#key flow.state}
                    <div class="panel-in">
                        {#if flow.state === 'home'}
                            <h1>{t.home.title}</h1>
                            <p class="lead">{t.home.lead}</p>
                            <div class="rows">
                                <button
                                    class="row primary"
                                    type="button"
                                    onclick={startFresh}
                                >
                                    <span class="ic"><ArrowRight /></span>
                                    <span class="tx"
                                        ><b>{t.home.freshTitle}</b><small
                                            >{t.home.freshDesc}</small
                                        ></span
                                    >
                                    <span class="chev"><ChevronRight /></span>
                                </button>
                                <button
                                    class="row"
                                    type="button"
                                    onclick={() => goTo('import')}
                                >
                                    <span class="ic"><FileDown /></span>
                                    <span class="tx"
                                        ><b>{t.home.importTitle}</b><small
                                            >{t.home.importDesc}</small
                                        ></span
                                    >
                                    <span class="chev"><ChevronRight /></span>
                                </button>
                                <!-- Every sync route needs the native transports, so the web
                                 build would open this on an empty screen. -->
                                {#if isTauri}
                                    <button
                                        class="row"
                                        type="button"
                                        onclick={() => goTo('sync')}
                                    >
                                        <span class="ic"
                                            ><MonitorSmartphone /></span
                                        >
                                        <span class="tx"
                                            ><b>{t.home.syncTitle}</b><small
                                                >{t.home.syncDesc}</small
                                            ></span
                                        >
                                        <span class="chev"
                                            ><ChevronRight /></span
                                        >
                                    </button>
                                {/if}
                            </div>
                            <footer class="panel-foot">
                                <label class="pill">
                                    <Globe />
                                    <span class="sr-only">{t.language}</span>
                                    <select
                                        class="risu-select"
                                        value={displayedLocale(DBState.db.language)}
                                        onchange={(event) =>
                                            setLanguage(
                                                event.currentTarget.value,
                                            )}
                                    >
                                        {#each UI_LANGUAGES as option}
                                            <option value={option.value}
                                                >{option.label}</option
                                            >
                                        {/each}
                                    </select>
                                </label>
                                <span>RisuNest {getVersionString()}</span>
                            </footer>
                        {:else if flow.state === 'import'}
                            {@render back('home', t.backHome)}
                            <h1>{t.import.title}</h1>
                            <p class="lead">{t.import.lead}</p>
                            <div class="drop">
                                <span class="ic"><FileDown /></span>
                                <b>{t.import.dropTitle}</b>
                                <button
                                    class="btn primary"
                                    type="button"
                                    disabled={importBusy}
                                    onclick={runImport}
                                >
                                    <FolderOpen />{t.import.choose}
                                </button>
                            </div>
                            {#if isTauriAndroid}
                                <p class="hint">
                                    <Smartphone /><span
                                        >{t.import.hintAndroid}</span
                                    >
                                </p>
                            {/if}
                            <div class="detect">
                                <span class="ic"><Info /></span>
                                <div>
                                    <b>{t.import.supportTitle}</b><small
                                        >{t.import.supportDesc}</small
                                    >
                                </div>
                            </div>
                            <p class="note warn">
                                <TriangleAlert /><span>{t.import.warning}</span>
                            </p>
                        {:else if flow.state === 'sync'}
                            {@render back('home', t.backHome)}
                            <h1>{t.sync.title}</h1>
                            <p class="lead">{t.sync.lead}</p>
                            <div class="rows">
                                {#if isTauri}
                                    <button class="row" type="button" onclick={() => goTo('sync-server')}>
                                        <span class="ic"><Server /></span>
                                        <span class="tx"><b>{t.sync.hubTitle}</b><small>{t.sync.hubDesc}</small></span>
                                        <span class="chev"><ChevronRight /></span>
                                    </button>
                                {/if}
                                <button
                                    class="row"
                                    type="button"
                                    onclick={() => goTo('sync-external')}
                                >
                                    <span class="ic"><HardDrive /></span>
                                    <span class="tx"
                                        ><b>{t.sync.externalTitle}</b><small
                                            >{t.sync.externalDesc}</small
                                        ></span
                                    >
                                    <span class="chev"><ChevronRight /></span>
                                </button>
                                <button
                                    class="row"
                                    type="button"
                                    onclick={() => goTo('sync-account')}
                                >
                                    <span class="ic"><Cloud /></span>
                                    <span class="tx"
                                        ><b>{t.sync.accountTitle}</b><small
                                            >{t.sync.accountDesc}</small
                                        ></span
                                    >
                                    <span class="chev"><ChevronRight /></span>
                                </button>
                            </div>
                        {:else if flow.state === 'sync-server' && isTauri}
                            {@render back('sync', t.back)}
                            <h1>{t.hub.title}</h1>
                            <p class="lead">{canScanServerRegistration ? t.hub.leadScan : t.hub.lead}</p>
                            <ServerSyncSettings connectTarget={onServerConnected} tone="onboarding" />
                        {:else if flow.state === 'sync-external'}
                            {#if !isTauri}
                                {@render back('sync', t.back)}
                                <h1>{ex.title}</h1>
                                <p class="lead">{ex.unsupported}</p>
                            {:else if externalStage === 'working'}
                                <h1>{externalConnection?.purpose === 'sync' ? externalStrings.transfer.syncing : ex.restoring}</h1>
                                <p class="lead">{ex.syncingLead}</p>
                                <div class="external-transfer">
                                    {@render externalRepositoryChip()}
                                    {#if externalConnection}
                                        <ExternalTransferProgress connectionId={externalConnection.id} strings={externalStrings} job={externalJob} onboarding syncing={externalConnection.purpose === 'sync'} />
                                    {/if}
                                </div>
                            {:else if externalStage === 'error'}
                                <h1>{ex.title}</h1>
                                {@render externalRepositoryChip()}
                                <p class="result failed" role="status">{ex.errorSummary}</p>
                                <p class="reason">{externalError || ex.errorReason}</p>
                                <div class="actions">
                                    <button
                                        class="btn primary"
                                        type="button"
                                        disabled={externalWorking}
                                        onclick={() => {
                                            if (externalConnection?.purpose === 'sync') { void connectExternalSync(); return }
                                            externalError = ''
                                            externalStage = externalConnection ? 'choose' : 'connect'
                                            if (
                                                externalConnection
                                                && externalHistory.length === 0
                                            ) {
                                                void loadExternalHistory(false)
                                            }
                                        }}
                                    >
                                        {ex.retry}
                                    </button>
                                    <button
                                        class="btn ghost"
                                        type="button"
                                        onclick={async () => {
                                            await goTo('home')
                                            if (flow.state === 'home') resetExternal()
                                        }}
                                    >
                                        {t.backHome}
                                    </button>
                                </div>
                            {:else if externalStage === 'choose' && externalConnection}
                                {@const connection = externalConnection}
                                <h1>
                                    {ex.restoreTitle}
                                </h1>
                                {@render externalRepositoryChip()}
                                {#if externalRestorable.length === 0}
                                    <p class="lead">{ex.restoreEmpty}</p>
                                    <div class="actions">
                                        <button class="btn primary" type="button" onclick={startFresh}>
                                            {t.home.freshTitle}
                                        </button>
                                    </div>
                                {:else}
                                    <p class="lead">{ex.restoreLead}</p>
                                    <div class="picks" role="radiogroup" aria-label={ex.restoreTitle}>
                                        {#each externalRestorable as item (item.id)}
                                            <label class="pick" class:on={externalSelected === item.id}>
                                                <input
                                                    type="radio"
                                                    name="external-backup"
                                                    value={item.id}
                                                    bind:group={externalSelected}
                                                />
                                                <span class="pick-main">
                                                    <span class="when">{externalWhen(item.createdAtMs)}</span>
                                                </span>
                                            </label>
                                        {/each}
                                    </div>
                                    {#if externalCursor}
                                        <div class="actions">
                                            <button
                                                class="btn ghost"
                                                type="button"
                                                disabled={externalWorking}
                                                onclick={() => void loadExternalHistory(true)}
                                            >
                                                {ex.restoreMore}
                                            </button>
                                        </div>
                                    {/if}
                                    <p class="note warn">
                                        <TriangleAlert /><span
                                            >{externalOnboardingRestoreRestarts()
                                                ? ex.restoreRestartNote
                                                : ex.restoreNote}</span
                                        >
                                    </p>
                                    <div class="actions">
                                        <button
                                            class="btn primary"
                                            type="button"
                                            disabled={externalWorking || !externalSelected}
                                            onclick={() => void restoreExternalBackup()}
                                        >
                                            {ex.restore}
                                        </button>
                                        <button
                                            class="btn ghost"
                                            type="button"
                                            disabled={externalWorking}
                                            onclick={async () => {
                                            await goTo('home')
                                            if (flow.state === 'home') resetExternal()
                                        }}
                                        >
                                            {ex.other}
                                        </button>
                                    </div>
                                {/if}
                                {#if externalError}
                                    <p class="reason" role="alert">{externalError}</p>
                                {/if}
                            {:else}
                                {@render back('sync', t.back)}
                                <h1>{ex.title}</h1>
                                <p class="lead">{ex.lead}</p>
                                <ol class="howto">
                                    <li>{ex.stepKey}</li>
                                    <li>{ex.stepCode}</li>
                                    <li>{ex.stepPick}</li>
                                </ol>
                                {#key externalKey}
                                    <ConnectionForm
                                        strings={externalStrings}
                                        restoreOnly
                                        tone="onboarding"
                                        onconnected={onExternalConnected}
                                        oncancel={() => goTo('sync')}
                                    />
                                {/key}
                            {/if}
                        {:else if flow.state === 'sync-account'}
                            {@render back('sync', t.back)}
                            <h1>{t.account.title}</h1>
                            <p class="lead">{t.account.lead}</p>
                            <div class="actions">
                                {#if DBState.db.account}
                                    <button
                                        class="btn primary big"
                                        type="button"
                                        onclick={() =>
                                            goTo('sync-account-found')}
                                    >
                                        <User />{t.account.cont}
                                    </button>
                                {:else}
                                    <button
                                        class="btn primary big"
                                        type="button"
                                        onclick={openAccountLogin}
                                    >
                                        <User />{t.account.login}
                                    </button>
                                {/if}
                            </div>
                            <p class="hint spaced">
                                <Info /><span>{t.account.hint}</span>
                            </p>
                        {:else if flow.state === 'sync-account-found'}
                            {@render back('sync', t.back)}
                            <h1>{t.accountFound.title}</h1>
                            <div class="account">
                                <span class="av"><User /></span>
                                <span
                                    >{t.account.signedIn.replace(
                                        '{0}',
                                        DBState.db.account?.id ?? '',
                                    )}</span
                                >
                            </div>
                            <div class="found">
                                <span class="ic"><Cloud /></span>
                                <div>
                                    <b>{t.accountFound.cardTitle}</b><small
                                        >{t.accountFound.cardDesc}</small
                                    >
                                </div>
                            </div>
                            <p class="note">
                                <Info /><span>{t.accountFound.note}</span>
                            </p>
                            <div class="actions">
                                <button
                                    class="btn primary"
                                    type="button"
                                    disabled={accountBusy}
                                    onclick={restoreAccountBackup}
                                >
                                    {t.accountFound.restore}
                                </button>
                                <button
                                    class="btn ghost"
                                    type="button"
                                    disabled={accountBusy}
                                    onclick={() => goTo('home')}
                                >
                                    {t.accountFound.other}
                                </button>
                            </div>
                        {:else}
                            <div class="done">
                                <span class="check-ring"><Check /></span>
                                <h1>{t.done.title}</h1>
                                <p class="lead flush">
                                    {t.done[onboardingSummary(flow.path)]}
                                </p>
                                <button
                                    class="btn primary big"
                                    type="button"
                                    onclick={finish}
                                >
                                    {t.done.start}<ArrowRight />
                                </button>
                            </div>
                        {/if}
                    </div>
                {/key}
            {/if}
        </section>
    </div>
</div>

{#if loginOpen}
    <div class="login-scrim" role="dialog" aria-modal="true" aria-label={t.account.login}>
        <div class="login-bar">
            <span class="login-title">{t.account.login}</span>
            <button
                class="login-close"
                type="button"
                title={t.account.closeLogin}
                aria-label={t.account.closeLogin}
                onclick={closeAccountLogin}
            >
                <XIcon />
            </button>
        </div>
        <iframe bind:this={loginFrame} src={loginUrl} title={t.account.login}
        ></iframe>
    </div>
{/if}

<style>
    /* A container query never styles its own container, so the query context is
       one level above the grid it resizes. */
    .onb-root {
        container-type: inline-size;
        width: 100%;
        height: 100%;
    }
    /* Korean has no spaces inside a word, so the default break rule splits words
       mid-syllable. Chinese keeps the default, where breaking anywhere is right. */
    .onb-root.keep-all {
        word-break: keep-all;
    }
    .onb {
        --o-ink: var(--color-textcolor);
        --o-soft: color-mix(in srgb, var(--color-textcolor) 64%, transparent);
        --o-faint: color-mix(in srgb, var(--color-textcolor) 40%, transparent);
        --o-line: var(--color-darkborderc);
        --o-hover: var(--color-selected);
        --o-panel: var(--color-darkbg);
        --o-btn: var(--color-darkbutton);
        --o-blue: var(--color-primary-500);
        --o-ok: var(--color-success-500);
        --o-warn: var(--color-danger-400);
        /* The logo gradient. Onboarding-only, not part of the theme, so what is
           drawn on top of it stays white whatever the theme does. */
        --o-teal: #22c8c6;
        --o-indigo: #6e7cf8;
        --o-safe-top: env(safe-area-inset-top, 0px);

        display: grid;
        grid-template-rows: 262px 1fr;
        width: 100%;
        height: 100%;
        overflow: hidden;
        background: var(--color-bgcolor);
        color: var(--o-ink);
        font-size: 14px;
        line-height: 1.5;
    }
    .onb :is(button, select) {
        font: inherit;
        color: inherit;
        cursor: pointer;
    }
    .onb button:disabled {
        opacity: 0.5;
        cursor: default;
    }
    .onb :is(button, select):focus-visible {
        outline: 2px solid var(--o-blue);
        outline-offset: 2px;
    }

    /* ── brand panel ── */
    /* The weave is painted in fixed dark colors, so the text on it stays light in every theme. */
    .brand {
        --o-ink: #fff;
        --o-soft: rgba(255, 255, 255, 0.72);
        --o-faint: rgba(255, 255, 255, 0.5);

        position: relative;
        overflow: hidden;
        color: var(--o-ink);
        padding: calc(18px + var(--o-safe-top)) 22px 30px;
        display: flex;
        flex-direction: column;
        justify-content: space-between;
    }
    .brand canvas {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
    }
    .brand > *:not(canvas) {
        position: relative;
    }
    .brand-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
    }
    .brand .wm {
        width: 132px;
        height: auto;
    }
    .brand .eyebrow {
        margin: 0 0 8px;
        font-size: 11px;
        font-weight: 600;
        letter-spacing: 0.14em;
        color: var(--o-teal);
    }
    .brand .brand-title {
        margin: 0;
        font-size: 22px;
        font-weight: 700;
        line-height: 1.28;
        letter-spacing: -0.01em;
        text-wrap: balance;
    }
    /* No width cap: `ch` is narrow next to CJK glyphs, so a cap broke every
       description in two well before the panel edge. */
    .brand .desc {
        display: none;
        margin: 10px 0 0;
        font-size: 13.5px;
        color: var(--o-soft);
    }

    /* ── step indicator ── */
    .steps {
        display: flex;
        gap: 6px;
        margin: 0;
        padding: 0;
        list-style: none;
    }
    .steps.bottom {
        display: none;
    }
    .steps li {
        display: flex;
        align-items: center;
        gap: 8px;
        font-size: 12.5px;
        color: var(--o-faint);
    }
    .steps li i {
        display: block;
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: color-mix(in srgb, var(--o-ink) 22%, transparent);
    }
    /* Only the dots fit beside the wordmark, so the labels stay for assistive
       technology until the wide layout shows them. */
    .steps li span {
        position: absolute;
        width: 1px;
        height: 1px;
        overflow: hidden;
        clip-path: inset(50%);
        white-space: nowrap;
    }
    .steps li.on {
        color: var(--o-ink);
    }
    .steps li.on i {
        background: var(--o-teal);
        box-shadow: 0 0 0 3px color-mix(in srgb, var(--o-teal) 22%, transparent);
    }
    .steps li.past i {
        background: color-mix(in srgb, var(--o-teal) 55%, transparent);
    }

    /* ── content panel ── */
    .panel {
        position: relative;
        min-height: 0;
        margin-top: -18px;
        padding: 24px 20px 22px;
        border-radius: calc(22px * var(--risu-radius-scale, 1)) calc(22px * var(--risu-radius-scale, 1)) 0 0;
        background: var(--o-panel);
        overflow-y: auto;
    }
    .panel-in {
        display: flex;
        flex-direction: column;
        min-height: 100%;
        animation: onboarding-rise 0.35s ease-out;
    }
    @keyframes onboarding-rise {
        from {
            opacity: 0;
            transform: translateY(8px);
        }
        to {
            opacity: 1;
            transform: none;
        }
    }
    .panel h1 {
        margin: 0 0 6px;
        font-size: 22px;
        font-weight: 700;
        line-height: 1.28;
        letter-spacing: -0.01em;
        text-wrap: balance;
    }
    .lead {
        margin: 0 0 20px;
        font-size: 13.5px;
        color: var(--o-soft);
    }
    .lead.flush {
        margin: 0;
    }
    .back {
        display: inline-flex;
        align-self: flex-start;
        align-items: center;
        gap: 3px;
        margin-bottom: 14px;
        font-size: 13px;
        color: var(--o-soft);
    }
    .back :global(svg) {
        width: 16px;
        height: 16px;
    }
    .panel-foot {
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 12px;
        margin-top: auto;
        padding-top: 22px;
        font-size: 12px;
        color: var(--o-faint);
    }

    /* ── option rows ── */
    .rows {
        display: flex;
        flex-direction: column;
        gap: 10px;
    }
    .row {
        display: grid;
        grid-template-columns: 40px 1fr 16px;
        align-items: center;
        gap: 14px;
        padding: 13px 14px;
        border: 1px solid var(--o-line);
        border-radius: calc(14px * var(--risu-radius-scale, 1));
        background: color-mix(in srgb, var(--o-ink) 2%, transparent);
        text-align: start;
        transition:
            background 0.15s,
            border-color 0.15s;
    }
    .row:hover {
        background: var(--o-hover);
        border-color: var(--color-borderc);
    }
    .row .ic {
        display: grid;
        place-items: center;
        width: 40px;
        height: 40px;
        border-radius: calc(11px * var(--risu-radius-scale, 1));
        background: color-mix(in srgb, var(--o-ink) 6%, transparent);
    }
    .row b {
        display: block;
        font-size: 15px;
        font-weight: 600;
        line-height: 1.3;
    }
    .row small {
        display: block;
        margin-top: 3px;
        font-size: 12.5px;
        line-height: 1.45;
        color: var(--o-soft);
    }
    .row .chev {
        display: grid;
        color: var(--o-faint);
    }
    .row .chev :global(svg) {
        width: 16px;
        height: 16px;
    }
    .row.primary {
        border-color: transparent;
        background:
            linear-gradient(var(--o-panel), var(--o-panel)) padding-box,
            linear-gradient(
                    120deg,
                    var(--o-teal),
                    var(--o-blue),
                    var(--o-indigo)
                )
                border-box;
    }
    .row.primary:hover {
        background:
            linear-gradient(
                    color-mix(in srgb, var(--o-panel) 82%, var(--o-hover)),
                    color-mix(in srgb, var(--o-panel) 82%, var(--o-hover))
                )
                padding-box,
            linear-gradient(
                    120deg,
                    var(--o-teal),
                    var(--o-blue),
                    var(--o-indigo)
                )
                border-box;
    }
    .row.primary .ic {
        background: linear-gradient(135deg, var(--o-teal), var(--o-indigo));
        color: #fff;
    }
    .row .ic :global(svg),
    .ic :global(svg) {
        width: 20px;
        height: 20px;
    }

    /* ── controls ── */
    .pill {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 6px 11px;
        border: 1px solid var(--o-line);
        border-radius: 999px;
        font-size: 12.5px;
        color: var(--o-soft);
    }
    .pill :global(svg) {
        width: 14px;
        height: 14px;
    }
    .pill select {
        border: 0;
        background-color: transparent;
        font-size: 12.5px;
        outline: none;
    }
    .btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
        padding: 10px 16px;
        border: 1px solid var(--o-line);
        border-radius: calc(10px * var(--risu-radius-scale, 1));
        background: var(--o-btn);
        font-size: 13.5px;
        font-weight: 600;
        transition: background 0.15s;
    }
    .btn:hover:not(:disabled) {
        background: var(--o-hover);
    }
    .btn :global(svg) {
        width: 16px;
        height: 16px;
    }
    .btn.primary {
        border-color: transparent;
        background: var(--o-blue);
        color: var(--risu-theme-textcolor);
    }
    .btn.primary:hover:not(:disabled) {
        background: var(--color-primary-600);
    }
    .btn.ghost {
        background: transparent;
    }
    .btn.big {
        padding: 13px 22px;
        font-size: 15px;
    }
    .actions {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 10px;
    }

    /* ── import ── */
    .drop {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 6px;
        padding: 26px 18px;
        border: 1px solid var(--o-line);
        border-radius: var(--radius-2xl);
        background: color-mix(in srgb, var(--o-blue) 5%, transparent);
        text-align: center;
    }
    .drop .ic {
        display: grid;
        place-items: center;
        width: 44px;
        height: 44px;
        margin-bottom: 4px;
        border-radius: var(--radius-xl);
        background: color-mix(in srgb, var(--o-ink) 6%, transparent);
    }
    .drop b {
        font-size: 14.5px;
        font-weight: 600;
    }
    .drop .btn {
        margin-top: 4px;
    }
    .hint {
        display: flex;
        align-items: flex-start;
        gap: 8px;
        margin: 12px 0 0;
        font-size: 12.5px;
        color: var(--o-soft);
    }
    .hint.spaced {
        margin-top: 16px;
    }
    .hint :global(svg) {
        flex: none;
        width: 15px;
        height: 15px;
        margin-top: 2px;
    }
    .detect {
        display: grid;
        grid-template-columns: 36px 1fr;
        align-items: center;
        gap: 12px;
        margin-top: 16px;
        padding: 12px 14px;
        border-width: 1px;
        border-style: solid;
        border-color: color-mix(in srgb, var(--o-teal) 35%, transparent);
        border-radius: calc(14px * var(--risu-radius-scale, 1));
        background: color-mix(in srgb, var(--o-teal) 8%, transparent);
    }
    .detect .ic {
        display: grid;
        place-items: center;
        width: 36px;
        height: 36px;
        border-radius: calc(10px * var(--risu-radius-scale, 1));
        background: color-mix(in srgb, var(--o-teal) 18%, transparent);
        color: var(--o-teal);
    }
    .detect .ic :global(svg) {
        width: 18px;
        height: 18px;
    }
    .detect b {
        display: block;
        font-size: 13.5px;
        font-weight: 600;
    }
    .detect small {
        display: block;
        font-size: 12px;
        color: var(--o-soft);
    }

    /* ── connect ── */
    .howto {
        display: flex;
        flex-direction: column;
        gap: 10px;
        margin: 0 0 18px;
        padding: 0;
        list-style: none;
        counter-reset: onboarding-step;
    }
    .howto li {
        display: grid;
        grid-template-columns: 24px 1fr;
        align-items: start;
        gap: 10px;
        font-size: 13.5px;
        color: var(--o-soft);
    }
    .howto li::before {
        counter-increment: onboarding-step;
        content: counter(onboarding-step);
        display: grid;
        place-items: center;
        width: 24px;
        height: 24px;
        border-radius: 50%;
        background: color-mix(in srgb, var(--o-ink) 8%, transparent);
        font-size: 12px;
        font-weight: 600;
        color: var(--o-ink);
    }

    /* ── progress: native file imports ── */
    .file {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px 10px;
        padding: 10px 12px;
        border: 1px solid var(--o-line);
        border-radius: var(--radius-xl);
        font-size: 13.5px;
    }
    .file > :global(svg) {
        flex: none;
        width: 18px;
        height: 18px;
        color: var(--o-soft);
    }
    .file .name {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-weight: 600;
    }
    .file .tag {
        padding: 2px 8px;
        border-radius: 999px;
        background: color-mix(in srgb, var(--o-teal) 14%, transparent);
        font-size: 12px;
        color: var(--o-teal);
    }
    /* The chip names the source of the line right under it. */
    .file + .result,
    .file + .lead {
        margin-top: 14px;
    }
    .dim {
        font-size: 12.5px;
        color: var(--o-faint);
    }
    .file .dim {
        min-width: 0;
        overflow-wrap: anywhere;
    }
    .track {
        width: 100%;
        height: 8px;
        margin: 18px 0 8px;
        border-radius: 999px;
        background: color-mix(in srgb, var(--o-ink) 8%, transparent);
        overflow: hidden;
    }
    .fill {
        height: 100%;
        border-radius: 999px;
        background: linear-gradient(90deg, var(--o-teal), var(--o-blue));
        transition: width 0.3s;
    }
    .fill.pulse {
        animation: onboarding-pulse 1.4s ease-in-out infinite;
    }
    @keyframes onboarding-pulse {
        0%,
        100% {
            opacity: 0.55;
        }
        50% {
            opacity: 0.2;
        }
    }
    .meta {
        display: flex;
        flex-wrap: wrap;
        gap: 4px 12px;
        margin: 0 0 16px;
        font-size: 13px;
        font-variant-numeric: tabular-nums;
        color: var(--o-soft);
    }
    .meta > :last-child {
        margin-inline-start: auto;
    }
    .result {
        margin: 0 0 6px;
        font-size: 14px;
        font-weight: 600;
    }
    .result.succeeded {
        color: var(--o-ok);
    }
    .result.failed {
        color: var(--color-draculared);
    }
    .result.cancelled {
        color: var(--o-soft);
    }
    .reason {
        margin: 0 0 14px;
        font-size: 13px;
        color: var(--o-soft);
    }
    .actions + .reason {
        margin-top: 14px;
    }
    .stages {
        display: flex;
        flex-direction: column;
        gap: 6px;
        margin: 0 0 8px;
        padding: 0;
        list-style: none;
        font-size: 13.5px;
    }
    .stages li {
        display: grid;
        grid-template-columns: 18px 1fr auto;
        align-items: center;
        gap: 10px;
    }
    .stages li[data-state='pending'] {
        color: var(--o-faint);
    }
    .stages .mark {
        display: grid;
        place-items: center;
        width: 18px;
        height: 18px;
        color: var(--o-teal);
    }
    .stages li[data-state='pending'] .mark::before {
        content: '';
        width: 12px;
        height: 12px;
        border: 1px solid var(--o-line);
        border-radius: 50%;
    }
    .stages li[data-state='stopped'] .mark {
        color: var(--color-draculared);
    }
    .stages .mark :global(svg) {
        width: 16px;
        height: 16px;
    }
    .stages li[data-state='active'] .mark :global(svg) {
        animation: onboarding-spin 1s linear infinite;
    }
    @keyframes onboarding-spin {
        to {
            transform: rotate(360deg);
        }
    }
    .stages .label {
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    .stages .detail {
        font-size: 12.5px;
        font-variant-numeric: tabular-nums;
        color: var(--o-soft);
    }
    .item {
        margin: 0 0 16px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-family: ui-monospace, Consolas, monospace;
        font-size: 12px;
        color: var(--o-faint);
    }
    /* As many columns as fit, so a wide panel lays every card out in one row
       and a phone keeps three or four per row. The row stops growing at 160px
       per card, which keeps a two-card set card-sized. */
    .counts {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(84px, 1fr));
        gap: 8px;
        max-width: calc(var(--cards) * 160px + (var(--cards) - 1) * 8px);
        margin: 0 0 16px;
    }
    .counts div {
        min-width: 0;
        padding: 8px;
        border: 1px solid var(--o-line);
        border-radius: calc(10px * var(--risu-radius-scale, 1));
        overflow-wrap: anywhere;
    }
    .counts dt {
        font-size: 12px;
        color: var(--o-soft);
    }
    .counts dd {
        margin: 2px 0 0;
        font-size: 14px;
        font-weight: 600;
        font-variant-numeric: tabular-nums;
    }
    .warnings {
        margin: 0 0 16px;
        padding: 10px 12px 10px 28px;
        border-width: 1px;
        border-style: solid;
        border-color: color-mix(in srgb, var(--o-warn) 35%, transparent);
        border-radius: calc(10px * var(--risu-radius-scale, 1));
        font-size: 12.5px;
        color: var(--o-warn);
    }
    .details {
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        gap: 8px;
        margin: 0 0 16px;
    }
    .details-body {
        position: relative;
        width: 100%;
    }
    .details-body pre {
        max-height: 180px;
        margin: 0;
        padding: 10px 40px 10px 12px;
        overflow: auto;
        border: 1px solid var(--o-line);
        border-radius: calc(10px * var(--risu-radius-scale, 1));
        background: color-mix(in srgb, var(--o-ink) 3%, transparent);
        font-size: 12px;
        white-space: pre-wrap;
        word-break: break-all;
        color: var(--o-soft);
    }
    .details-body .copy {
        position: absolute;
        top: 6px;
        right: 6px;
        display: grid;
        place-items: center;
        width: 26px;
        height: 26px;
        border: 0;
        border-radius: var(--radius-md);
        background: none;
        color: var(--o-soft);
    }
    .details-body .copy :global(svg) {
        width: 14px;
        height: 14px;
    }

    /* ── account ── */
    .account {
        display: flex;
        align-items: center;
        gap: 10px;
        margin-bottom: 14px;
        font-size: 13px;
        color: var(--o-soft);
    }
    .account .av {
        display: grid;
        place-items: center;
        width: 28px;
        height: 28px;
        border-radius: 50%;
        background: linear-gradient(135deg, var(--o-teal), var(--o-indigo));
        color: #fff;
    }
    .account .av :global(svg) {
        width: 15px;
        height: 15px;
    }
    /* ── external storage: the backups a repository holds ── */
    .external-transfer {
        display: grid;
        gap: 14px;
        min-width: 0;
    }
    .picks {
        display: grid;
        gap: 8px;
        margin: 14px 0 4px;
        max-height: 244px;
        overflow-y: auto;
    }
    .pick {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 4px 10px;
        padding: 10px 12px;
        border: 1px solid var(--o-line);
        border-radius: var(--radius-xl);
        font-size: 13.5px;
        cursor: pointer;
    }
    .pick.on {
        border-color: color-mix(in srgb, var(--o-teal) 55%, transparent);
        background: color-mix(in srgb, var(--o-teal) 8%, transparent);
    }
    .pick input {
        flex: none;
        accent-color: var(--o-teal);
    }
    .pick-main {
        display: grid;
        flex: 1 1 0;
        gap: 2px;
        min-width: 0;
    }
    .pick .when {
        font-variant-numeric: tabular-nums;
    }
    .found {
        display: grid;
        grid-template-columns: 40px 1fr;
        align-items: center;
        gap: 12px;
        margin-bottom: 14px;
        padding: 14px;
        border-width: 1px;
        border-style: solid;
        border-color: color-mix(in srgb, var(--o-teal) 35%, transparent);
        border-radius: calc(14px * var(--risu-radius-scale, 1));
        background: color-mix(in srgb, var(--o-teal) 8%, transparent);
    }
    .found .ic {
        display: grid;
        place-items: center;
        width: 40px;
        height: 40px;
        border-radius: calc(11px * var(--risu-radius-scale, 1));
        background: color-mix(in srgb, var(--o-teal) 18%, transparent);
        color: var(--o-teal);
    }
    .found b {
        display: block;
        font-size: 14.5px;
        font-weight: 600;
    }
    .found small {
        display: block;
        font-size: 12.5px;
        color: var(--o-soft);
    }
    .note {
        display: flex;
        gap: 8px;
        margin: 0 0 16px;
        padding: 10px 12px;
        border-radius: calc(10px * var(--risu-radius-scale, 1));
        background: color-mix(in srgb, var(--o-ink) 4%, transparent);
        font-size: 12.5px;
        line-height: 1.5;
        color: var(--o-soft);
    }
    .note :global(svg) {
        flex: none;
        width: 15px;
        height: 15px;
        margin-top: 2px;
    }
    .note.warn {
        margin-top: 16px;
        background: color-mix(in srgb, var(--o-warn) 8%, transparent);
        color: var(--o-warn);
    }

    /* ── done ── */
    .done {
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        gap: 4px;
        margin: auto 0;
    }
    .check-ring {
        display: grid;
        place-items: center;
        width: 58px;
        height: 58px;
        margin-bottom: 14px;
        border-radius: 50%;
        background: linear-gradient(135deg, var(--o-teal), var(--o-indigo));
        color: #fff;
        box-shadow: 0 12px 30px color-mix(in srgb, var(--o-blue) 35%, transparent);
    }
    .check-ring :global(svg) {
        width: 28px;
        height: 28px;
    }
    .done .btn {
        margin-top: 8px;
    }

    /* ── account login frame ── */
    .login-scrim {
        position: fixed;
        inset: 0;
        z-index: 50;
        display: flex;
        flex-direction: column;
        padding: calc(12px + var(--o-safe-top)) 12px
            calc(12px + env(safe-area-inset-bottom, 0px));
        background: color-mix(in srgb, black 60%, transparent);
        color: var(--color-textcolor);
    }
    .login-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 8px 8px 8px 14px;
        border: 1px solid var(--color-darkborderc);
        border-bottom: 0;
        border-radius: var(--radius-xl) var(--radius-xl) 0 0;
        background: var(--color-darkbg);
    }
    .login-title {
        font-size: 13.5px;
        font-weight: 600;
    }
    .login-close {
        display: grid;
        place-items: center;
        width: 32px;
        height: 32px;
        border: 1px solid var(--color-darkborderc);
        border-radius: var(--radius-lg);
        background: var(--color-darkbutton);
        color: inherit;
        cursor: pointer;
    }
    .login-close:hover {
        background: var(--color-selected);
    }
    .login-close:focus-visible {
        outline: 2px solid var(--color-primary-500);
        outline-offset: 2px;
    }
    .login-close :global(svg) {
        width: 16px;
        height: 16px;
    }
    .login-scrim iframe {
        flex: 1;
        width: 100%;
        border: 0;
        border-radius: 0 0 var(--radius-xl) var(--radius-xl);
        background: #fff;
    }

    /* A short window has no room for the band and the panel at once, so the band
       keeps the wordmark and the steps and gives the rest to the panel. */
    @media (max-height: 640px) {
        .onb {
            grid-template-rows: 180px 1fr;
        }
        .brand-copy {
            display: none;
        }
    }

    @container (min-width: 720px) {
        .onb {
            grid-template-rows: none;
            grid-template-columns: 42% 1fr;
        }
        .brand {
            padding: 34px 36px 30px;
        }
        .brand .wm {
            width: 150px;
        }
        .brand .brand-title {
            font-size: 27px;
        }
        .brand .desc {
            display: block;
        }
        .brand-top .steps {
            display: none;
        }
        .steps.bottom {
            display: flex;
            gap: 18px;
        }
        .steps li span {
            position: static;
            width: auto;
            height: auto;
            overflow: visible;
            clip-path: none;
        }
        .panel {
            margin: 0;
            padding: 44px 48px 36px;
            border-radius: 0;
            display: flex;
            flex-direction: column;
        }
        .panel-in {
            min-height: 0;
            margin: auto 0;
        }
        .panel h1 {
            font-size: 25px;
        }
        .panel-foot {
            margin-top: 28px;
        }
    }

    @media (prefers-reduced-motion: reduce) {
        .panel-in,
        .fill.pulse,
        .stages li[data-state='active'] .mark :global(svg) {
            animation: none;
        }
    }
</style>
