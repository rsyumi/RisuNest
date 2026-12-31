import { invoke } from "@tauri-apps/api/core";
import { check, initialize, pause } from "./contracts";
import { SqlitePersistentDataStore } from "../../src/ts/storage/sqlitePersistentDataStore";
import { DEFAULT_PLUGIN_NAMES } from "../../src/ts/plugins/defaultPlugins";
import { upgradeStoreAtStart } from "../../src/ts/nativeStartup";

const expectedKey = "ios-synthetic-product-edit";
const sidebarExitKey = "ios-synthetic-sidebar-exit";
async function acceptTerms() {
  const { createNativeDeviceSettings } = await import(
    "../../src/ts/storage/nativeDeviceSettings"
  );
  await createNativeDeviceSettings().set("risunest_tos_v1", "true");
}

async function until(predicate: () => boolean, message: string) {
  const deadline = performance.now() + 60_000;
  while (!predicate()) {
    check(performance.now() < deadline, message);
    await pause(100);
  }
}

/** Open a staged synthetic v1 library, then repeat the checks in a new process. */
export async function schemaUpgrade(phase: "schema-upgrade" | "schema-restart") {
  const expected = await invoke<{
    rootBytes: number; revision: number; modules: number; moduleBytes: number;
    moduleSha256: string; presets: string[];
  }>("ios_bench_schema_fixture");
  if (phase === "schema-upgrade") {
    const code = await invoke("pds_open").then(() => null, (error) => error?.code);
    check(code === "upgrade-pending", "Opening v1 directly must require the startup upgrade");
  }
  const start = performance.now();
  let progressEvents = 0;
  const upgraded = await upgradeStoreAtStart(() => { progressEvents++; });
  const upgradeMs = Math.round(performance.now() - start);
  check(upgraded === (phase === "schema-upgrade"), "Expected one conversion on the first launch only");
  const opened = await invoke<{ revision: number }>("pds_open");
  const openMs = Math.round(performance.now() - start);
  await invoke("pds_set_device_setting", {
    key: "risuNestDefaultPluginsAttempted",
    value: JSON.stringify(DEFAULT_PLUGIN_NAMES),
  });
  await acceptTerms();
  document.getElementById("benchmark")!.remove();
  const app = await import("../../src/main");
  await app.default;
  await until(() => performance.getEntriesByName("boot:interactive").length > 0 &&
    Array.from(document.querySelectorAll("#app button")).some(button => button.getClientRects().length > 0),
    "Interactive product controls unavailable");
  const readyMs = Math.round(performance.now() - start);
  const revision = await invoke<number>("pds_read_revision");
  const { items } = await invoke<{ items: { name: string; configuredIndex: number }[] }>("pds_query_presets");
  const presetsMatch = items.length === expected.presets.length &&
    items.every((item, index) => item.configuredIndex === index && item.name === expected.presets[index]);
  const actual = await invoke<Omit<typeof expected, "presets"> & { version: number }>("ios_bench_schema_check", {
    upgraded, upgradeMs, progressEvents, openMs, readyMs, revision, presetsMatch,
  });
  check(presetsMatch && actual.version === 2 && opened.revision === expected.revision &&
    revision === expected.revision && actual.revision === revision, "Schema, presets or revision changed");
  check(actual.rootBytes === expected.rootBytes && actual.modules === expected.modules &&
    actual.moduleBytes === expected.moduleBytes && actual.moduleSha256 === expected.moduleSha256,
    "Migrated root or module mismatch");
  const marker = document.createElement("button");
  marker.textContent = phase + " passed";
  marker.style.cssText = "position:fixed;top:25%;left:10%;z-index:2147483647;background:white;color:black";
  document.body.append(marker);
}

/** Product UI and storage, mounted only by the isolated verification entry. */
export async function productApp(restart: boolean) {
  if (restart) {
    await invoke("pds_open");
    const stored = localStorage.getItem(expectedKey);
    const expected = JSON.parse(stored!);
    check(expected, "previous synthetic product edit required", { stored });
    const saved = await invoke<{ revision: number; value: { message: { data: string }[] } }>(
      "pds_read_conversation",
      { characterId: "char-a", conversationId: expected.conversationId },
    );
    check(
      saved.value.message.at(-1)?.data === expected.marker,
      "product edit survives process restart",
      {
        stored,
        actual: {
          revision: saved.revision,
          messages: saved.value.message.length,
          last: saved.value.message.at(-1)?.data,
        },
      },
    );
    return { passed: true, restarted: true };
  }
  await initialize();
  const opened = await invoke<{ revision: number }>("pds_open");
  await invoke("pds_commit", {
    commit: {
      expectedRevision: opened.revision,
      rootMutations: [{ type: "set", key: "didFirstSetup", value: true }],
    },
    assetAliases: [],
  });
  await acceptTerms();
  document.getElementById("benchmark")!.remove();
  const app = await import("../../src/main");
  await app.default;
  const { getPersistentDataRuntime } = await import(
    "../../src/ts/storage/persistentDataRuntime.svelte"
  );
  await until(() => {
    try {
      return (
        Boolean(getPersistentDataRuntime().store) &&
        performance.getEntriesByName("boot:interactive").length > 0 &&
        document.getElementById("app")!.textContent!.length > 100
      );
    } catch {
      return false;
    }
  }, "product Svelte app did not initialize");
  const { DBState } = await import("../../src/ts/stores.svelte");
  const { changeChar } = await import("../../src/ts/characters");
  const { settled: domSettled } = await import("svelte");
  const index = DBState.db.characters.findIndex(
    (character) => character.chaId === "char-a",
  );
  check(
    index >= 0 && (await changeChar(index)),
    "open synthetic character in product UI",
  );
  const marker = "ios-synthetic-ui-edit 🐿️";
  const runtime = getPersistentDataRuntime();
  const lease = await runtime.acquireCompleteConversation("edit-message");
  let conversationId: string;
  try {
    const { captureChatMessageTarget, saveCapturedChatMessage } = await import(
      "../../src/ts/chatMessageUi"
    );
    const context = {
      captureCurrent: () => {
        const character = DBState.db.characters[index];
        return { character, conversation: character.chats[character.chatPage] };
      },
      getCurrentSession: () => runtime.getActiveConversationSession(),
    };
    conversationId = lease.session.conversationId;
    const target = captureChatMessageTarget({
      ...context,
      absoluteIndex: lease.session.totalMessages - 1,
    });
    check(target, "capture product message edit target");
    check(
      saveCapturedChatMessage(target, context, marker).saved,
      "product message edit accepted",
    );
  } finally {
    lease.release();
  }
  await domSettled();
  await runtime.flushPendingData("ios-ui-smoke");
  await until(
    () => document.getElementById("app")!.textContent!.includes(marker),
    "edited synthetic message did not render in product chat",
  );
  const persisted = await invoke<{
    revision: number;
    value: { message: { data: string }[] };
  }>("pds_read_conversation", { characterId: "char-a", conversationId });
  check(
    persisted.value.message.at(-1)?.data === marker,
    "product edit persisted through Rust",
    { revision: persisted.revision, last: persisted.value.message.at(-1)?.data },
  );
  localStorage.setItem(expectedKey, JSON.stringify({ conversationId, marker }));
  return {
    passed: true,
    revision: persisted.revision,
    renderedTextLength: document.getElementById("app")!.textContent!.length,
  };
}

/** Product onboarding, mounted with a reset synthetic working set. */
export async function productOnboarding() {
  await initialize();
  const opened = await invoke<{ revision: number }>("pds_open");
  await invoke("pds_commit", {
    commit: {
      expectedRevision: opened.revision,
      rootMutations: [
        { type: "set", key: "didFirstSetup", value: false },
        { type: "set", key: "language", value: "en" },
      ],
    },
    assetAliases: [],
  });
  await acceptTerms();
  document.getElementById("benchmark")!.remove();
  const app = await import("../../src/main");
  await app.default;
  await until(
    () => document.getElementById("app")!.textContent!.includes("Choose how to start."),
    "product onboarding did not initialize",
  );
  return { passed: true };
}

/** The product with the labelled menu sidebar open, for the sidebar exit. */
export async function productSidebarExit() {
  await initialize();
  const opened = await invoke<{ revision: number }>("pds_open");
  await invoke("pds_commit", {
    commit: {
      expectedRevision: opened.revision,
      rootMutations: [
        { type: "set", key: "didFirstSetup", value: true },
        { type: "set", key: "language", value: "en" },
        { type: "set", key: "menuSideBar", value: true },
      ],
    },
    assetAliases: [],
  });
  await acceptTerms();
  document.getElementById("benchmark")!.remove();
  const app = await import("../../src/main");
  await app.default;
  const { DBState, sideBarStore } = await import("../../src/ts/stores.svelte");
  const marker = `ios-synthetic-sidebar-exit-${crypto.randomUUID()}`;
  localStorage.setItem(sidebarExitKey, marker);
  // What the exit reached, for a run where the app stays open.
  const steps: string[] = [];
  const status = document.createElement("pre");
  status.style.cssText = "position:fixed;right:0;bottom:0;margin:0;font-size:9px;pointer-events:none;z-index:2147483647";
  document.body.append(status);
  const step = (name: string) => {
    steps.push(name);
    status.textContent = "sidebar-exit-step:" + steps.join(",");
  };
  const { syncExitDialogState } = await import("../../src/ts/storage/syncExitProduction");
  syncExitDialogState.subscribe(({ phase }) => step(phase));
  window.addEventListener("unhandledrejection", (event) => step(`rejection:${String(event.reason?.message ?? event.reason)}`));
  window.addEventListener("error", (event) => step(`error:${event.message}`));
  const reportError = console.error.bind(console);
  console.error = (...args: unknown[]) => {
    step(`console:${args.map(arg => arg instanceof Error ? arg.message : String(arg)).join(" ").slice(0, 160)}`);
    reportError(...args);
  };
  // The edit lands as the exit is pressed, so the app must save it before it ends. A username
  // edit would also store the selected persona, which outlives later fixture replacements.
  const edit = (event: Event) => {
    const target = event.target instanceof Element ? event.target.closest("button") : null;
    if (target?.textContent?.trim() !== "Exit") return;
    step(event.type);
    if (event.type !== "click") DBState.db.webUiUrl = marker;
  };
  for (const type of ["pointerdown", "touchstart", "touchend", "mousedown", "click"]) {
    document.addEventListener(type, edit, { capture: true });
  }
  sideBarStore.set(true);
  await until(
    () => [...document.querySelectorAll("button")].some(button => button.textContent?.trim() === "Exit"),
    "sidebar exit button did not render",
  );
  return { passed: true };
}

/** Reads back the edit made as the sidebar exit was pressed. */
export async function productSidebarExitRestart() {
  const marker = localStorage.getItem(sidebarExitKey);
  check(marker, "sidebar exit marker was handed over");
  await invoke("pds_open");
  const root = await new SqlitePersistentDataStore().readRoot();
  check(root.value.webUiUrl === marker, "sidebar exit saved the edit before the app ended", {
    expected: marker,
    actual: root.value.webUiUrl,
  });
  const displayRecovery = await invoke<unknown>("pds_get_device_setting", { key: "risuNestDisplayRecovery" });
  // Later product tests in this installation start from the default sidebar.
  await invoke("pds_commit", {
    commit: {
      expectedRevision: root.revision,
      rootMutations: [{ type: "set", key: "menuSideBar", value: false }],
    },
    assetAliases: [],
  });
  localStorage.removeItem(sidebarExitKey);
  return { passed: true, revision: root.revision, displayRecovery };
}

/** RisuNest settings, mounted directly for physical-device visual checks. */
export async function productSettings() {
  await initialize();
  const opened = await invoke<{ revision: number }>("pds_open");
  await invoke("pds_commit", {
    commit: {
      expectedRevision: opened.revision,
      rootMutations: [
        { type: "set", key: "didFirstSetup", value: true },
        { type: "set", key: "language", value: "en" },
      ],
    },
    assetAliases: [],
  });
  await acceptTerms();
  document.getElementById("benchmark")!.remove();
  const app = await import("../../src/main");
  await app.default;
  const { SettingsMenuIndex, settingsOpen } = await import(
    "../../src/ts/stores.svelte"
  );
  SettingsMenuIndex.set(17);
  settingsOpen.set(true);
  await until(
    () => document.getElementById("app")!.textContent!.includes("Performance"),
    "RisuNest settings did not initialize",
  );
  return { passed: true };
}
