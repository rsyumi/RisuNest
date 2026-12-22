<script lang="ts">
  import { untrack } from "svelte";
  import { Archive, FolderOpen, X } from "@lucide/svelte";
  import { formatBytes, message, type Backend, type BackupSettings, type BackupStatus, type BackupSummary, type Snapshot } from "./api";

  let {
    backend, connected, summary, busy = $bindable(), dirty = $bindable(), running = $bindable(),
    notice, refresh,
  }: {
    backend: Backend;
    connected: boolean;
    summary?: BackupSummary;
    busy: boolean;
    dirty: boolean;
    running: boolean;
    notice: (text: string) => void;
    refresh: () => Promise<void>;
  } = $props();

  let data = $state<BackupStatus>();
  let folder = $state("");
  let hours = $state<number | undefined>();
  let count = $state<number | undefined>();
  let gib = $state<number | undefined>();
  let error = $state("");
  let dialog: HTMLDialogElement;
  let consent = $state(false);
  type Source = Awaited<ReturnType<Backend["inspectBackup"]>>;
  type Confirmation =
    | { kind: "restore"; source: Source }
    | { kind: "delete"; row: Snapshot }
    | { kind: "save"; settings: BackupSettings; count: number };
  let confirmation = $state<Confirmation>();
  let generation = 0;
  const unit = 1024 ** 3;
  const format = new Intl.DateTimeFormat("ko-KR", { year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" });
  const date = (time: number) => format.format(time * 1000);
  const size = (value: number | null) => value == null ? "측정할 수 없음" : formatBytes(value);
  const last = $derived(data?.last);
  const progress = $derived(connected && summary?.state === "running" ? summary.progress : data?.progress);
  const percent = $derived(progress?.total ? Math.min(100, Math.round(100 * progress.copied / progress.total)) : 0);
  const changed = $derived(!!data && (folder !== data.folder || hours !== data.settings.intervalHours ||
    (count ?? null) !== data.settings.maxCount || (gib == null ? null : Math.round(gib * unit)) !== data.settings.maxBytes));
  $effect(() => { dirty = changed; });
  $effect(() => { running = connected && (summary?.state === "running" || data?.state === "running"); });

  function reset(value: BackupStatus) {
    folder = value.folder;
    hours = value.settings.intervalHours;
    count = value.settings.maxCount ?? undefined;
    gib = value.settings.maxBytes == null ? undefined : value.settings.maxBytes / unit;
  }
  export async function reload(discard = false) {
    const id = ++generation;
    try {
      const next = await backend.backups();
      if (id !== generation) return;
      if (discard || !changed) reset(next);
      data = next;
      error = "";
    } catch (e) {
      if (id === generation) error = message(e);
    }
  }
  const revision = $derived(JSON.stringify([connected, summary?.state, summary?.last, summary?.nextDue]));
  $effect(() => {
    void revision;
    untrack(() => { if (!busy) void reload(); });
  });

  function show(value: Confirmation) {
    consent = false;
    confirmation = value;
    error = "";
    if (!dialog.open) dialog.showModal();
  }
  function close() {
    dialog.close();
    confirmation = undefined;
  }
  async function perform(operation: () => Promise<void>) {
    if (busy) return;
    busy = true;
    error = "";
    try { await operation(); }
    catch (e) { error = message(e); }
    finally { busy = false; }
  }
  export async function run() {
    await perform(async () => {
      await backend.backup("run");
      await refresh();
      await reload();
    });
  }
  function draft(): BackupSettings {
    return {
      ...data!.settings,
      folder: folder === data!.defaultFolder ? null : folder,
      intervalHours: hours!,
      maxCount: count ?? null,
      maxBytes: gib == null ? null : Math.round(gib * unit),
    };
  }
  async function save(settings: BackupSettings, confirmed?: number, toggle = false) {
    if (settings.maxCount == null && settings.maxBytes == null) {
      error = message("backup-limit-required");
      return;
    }
    await perform(async () => {
      const result = await backend.backup("change", { action: "settings", settings, confirmed });
      if (result?.deleteCount) {
        show({ kind: "save", settings, count: result.deleteCount });
        return;
      }
      close();
      await reload(!toggle);
      notice("자동 백업 설정을 저장했습니다.");
    });
  }
  async function pick(restore: boolean) {
    await perform(async () => {
      const path = await backend.pickFolder();
      if (!path) return;
      if (restore) show({ kind: "restore", source: await backend.inspectBackup(path) });
      else folder = path;
    });
  }
  async function confirm(value: Confirmation) {
    if (value.kind === "save") return save(value.settings, value.count);
    await perform(async () => {
      if (value.kind === "restore") {
        if (!consent) return;
        await backend.backup("restore", { path: value.source.path, confirmed: true });
        notice("복원했습니다. 각 기기를 다시 등록하세요.");
      } else {
        await backend.backup("change", { action: "delete", set: value.row.set, snapshot: value.row.id });
        notice("백업을 삭제했습니다.");
      }
      close();
      await refresh();
      await reload();
    });
  }
</script>

{#if error && !confirmation}<p role="alert" class="warning">{error}</p>{/if}
{#if data}
  <section class="card settings-group" aria-label="백업 상태">
    {#if running && progress}
      <div class="backup-progress">
        <div class="setting-heading"><h2>백업 중</h2>
          <small>{progress.phase === "files" ? `파일 복사 중 · ${size(progress.copied)} / ${size(progress.total)}` : "데이터베이스 복사 중"}</small>
        </div>
        <div class="progress" role="progressbar" aria-label="백업 중" aria-valuenow={percent} aria-valuemin="0" aria-valuemax="100"><span style:width={percent + "%"}></span></div>
      </div>
    {/if}
    <div class="storage-metrics">
      <div><span>백업 용량</span><strong>{size(data.sizeBytes)}</strong></div>
      <div><span>드라이브 남은 공간</span><strong>{size(data.freeBytes)}</strong></div>
    </div>
    <div class="backup-status">
      <dl>
        <div><dt>마지막 백업</dt><dd>
          {#if last}{date(last.time)} · {{ ok: "완료", unchanged: "변경 없음", failed: "실패" }[last.result]}
          {:else if data.snapshots[0]?.createdAt}{date(data.snapshots[0].createdAt)} · 완료
          {:else}없음{/if}
        </dd></div>
        {#if connected}
          <div><dt>다음 백업</dt><dd>{!data.settings.enabled ? "사용 안 함" : data.nextDue ? date(data.nextDue) : "확인 중"}</dd></div>
        {/if}
      </dl>
      {#if last?.error}<p class="warning">{message(last.error)}</p>{/if}
      {#if data.warning && data.warning !== last?.error}<p class="warning">{message(data.warning)}</p>{/if}
    </div>
  </section>
  <form onsubmit={(event) => { event.preventDefault(); void save(draft()); }}>
    <fieldset class="card settings-group" disabled={busy || running}>
      <div class="setting">
        <div class="setting-heading">
          <h2>자동 백업</h2>
          <label class="switch"><input type="checkbox" aria-label="자동 백업" checked={data.settings.enabled}
            onchange={(event) => {
              const enabled = event.currentTarget.checked;
              event.currentTarget.checked = !enabled;
              void save({ ...data!.settings, enabled }, undefined, true);
            }} /><span></span></label>
        </div>
        <p>백업 간격마다 서버 데이터를 백업하며, 변경 사항이 없으면 건너뜁니다.</p>
        <label for="backup-folder">백업 폴더</label>
        <div class="copy-field" style="margin-top:8px">
          <input id="backup-folder" aria-label="백업 폴더" bind:value={folder} required />
          <button type="button" onclick={() => pick(false)}><FolderOpen size={15} /> 폴더 선택</button>
          <button type="button" onclick={() => (folder = data!.defaultFolder)}>기본 폴더</button>
        </div>
        <div class="field-grid">
          <label>백업 간격(시간)<input type="number" required min="1" max="720" bind:value={hours} /></label>
          <label>최대 개수<input type="number" min="1" max="1000" placeholder="제한 없음" bind:value={count} /></label>
          <label>최대 용량(GiB)<input type="number" min={1 / unit} step="any" placeholder="제한 없음" bind:value={gib} /></label>
        </div>
        <p>백업이 최대 개수나 최대 용량을 넘을 경우 오래된 백업부터 삭제합니다.</p>
        <div class="actions"><button type="submit" disabled={!changed && data.warning !== "backup-settings-damaged"}>자동 백업 설정 저장</button></div>
      </div>
    </fieldset>
  </form>
  <div class="section-heading">
    <h2>백업 목록 <small>{data.snapshots.length}</small></h2>
    <button class="text-button" disabled={busy || running} onclick={() => pick(true)}><FolderOpen size={15} /> 다른 위치의 백업 복원</button>
  </div>
  {@render rows(data.snapshots)}
  {#if data.otherSnapshots.length}
    <div class="section-heading"><h2>다른 라이브러리의 백업 <small>{data.otherSnapshots.length}</small></h2></div>
    {@render rows(data.otherSnapshots)}
  {/if}
  {#if data.snapshots.length + data.otherSnapshots.length}
    <p class="notice">백업을 복원하면 등록된 모든 기기를 다시 등록해야 합니다.</p>
  {/if}
{/if}

{#snippet rows(items: Snapshot[])}
  <div class="card device-list">
    {#each items as row}
      <div class="device-row">
        <span class="device-icon"><Archive size={18} /></span>
        <div><strong>{row.createdAt ? date(row.createdAt) : row.id}</strong>
          <small>{row.trigger ? (row.trigger === "scheduled" ? "자동" : "수동") + " · " + size(row.bytes) : "읽을 수 없음"}</small>
          {#if row.set !== data?.libraryId}<small>{row.set}</small>{/if}
        </div>
        <div class="actions">
          <button disabled={busy || running || !row.createdAt} onclick={() => show({ kind: "restore", source: { libraryId: row.set, createdAt: row.createdAt, path: row.path } })}>복원</button>
          <button class="danger text-button" disabled={busy || running} onclick={() => show({ kind: "delete", row })}>삭제</button>
        </div>
      </div>
    {:else}
      <p class="empty">백업이 없습니다.{connected ? " 지금 백업을 눌러 백업하세요." : ""}</p>
    {/each}
  </div>
{/snippet}

<dialog bind:this={dialog} oncancel={(event) => { event.preventDefault(); if (!busy) close(); }}>
  {#if confirmation}
    <button class="dialog-close icon-button" aria-label="닫기" onclick={close} disabled={busy}><X size={20} /></button>
    {#if confirmation.kind === "restore"}
      <h2>이 백업으로 복원하시겠습니까?</h2>
      <p>서버 데이터를 {date(confirmation.source.createdAt)} 백업으로 교체하며, 서버가 실행 중일 경우 중지한 뒤 다시 시작합니다.</p>
      {#if confirmation.source.libraryId !== data?.libraryId}
        <p>다른 라이브러리의 백업입니다. 복원하면 서버의 라이브러리가 이 백업의 라이브러리로 바뀝니다.</p>
      {/if}
      <p>등록된 모든 기기의 등록이 해제됩니다. 각 기기를 다시 등록하면 기기의 데이터가 서버 데이터로 교체되며, 백업 이후 변경한 내용은 사라집니다.</p>
      <p>백업이 필요한 경우 먼저 지금 백업을 실행하세요.</p>
      <label class="check"><input type="checkbox" bind:checked={consent} disabled={busy} /> 모든 기기를 다시 등록해야 하는 것을 이해했습니다.</label>
    {:else if confirmation.kind === "delete"}
      <h2>이 백업을 삭제하시겠습니까?</h2>
      <p>{confirmation.row.createdAt ? date(confirmation.row.createdAt) : confirmation.row.id} 백업을 삭제합니다.</p>
    {:else}
      <h2>오래된 백업을 삭제하시겠습니까?</h2>
      <p>설정을 저장하면 오래된 백업 {confirmation.count}개를 삭제합니다.</p>
    {/if}
    {#if error}<p role="alert" class="warning">{error}</p>{/if}
    <div class="dialog-actions">
      <button onclick={() => { close(); error = ""; }} disabled={busy}>취소</button>
      <button class="primary" disabled={busy || (confirmation.kind === "restore" && !consent)}
        onclick={() => confirm(confirmation!)}>{{ restore: "복원", delete: "삭제", save: "저장" }[confirmation.kind]}</button>
    </div>
  {/if}
</dialog>
