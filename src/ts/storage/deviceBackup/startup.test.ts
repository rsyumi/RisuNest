import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { earlyStrings } from "../../../lang/early";

const state = vi.hoisted(() => ({ invoke: vi.fn(), normalStarted: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: state.invoke,
  Channel: class { onmessage = (_value: unknown) => {}; },
}));

const foreground = { active: true, epoch: 0, atMs: 0, departedAtMs: null };

function nativeComplete(includesLibrary: boolean) {
  return {
    mode: "maintenance",
    session: {
      sessionId: "native-restore-1",
      jobId: "portable-restore-1",
      operation: "restore",
      phase: "committed",
      includesLibrary,
      selectedSections: ["hypa"],
      action: "native-complete",
    },
  };
}

beforeEach(() => {
  vi.resetModules();
  state.invoke.mockReset();
  state.normalStarted.mockClear();
  vi.doMock("../../../normalMain", () => {
    state.normalStarted();
    return { default: {} };
  });
  Object.defineProperty(window, "__TAURI_INTERNALS__", {
    configurable: true,
    value: {},
  });
});
afterEach(() => {
  delete (window as Window & { __TAURI_INTERNALS__?: unknown })
    .__TAURI_INTERNALS__;
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("device maintenance bootstrap ordering", () => {
  it("resumes pending app cleanup before any device recovery or normal app import", async () => {
    state.invoke.mockImplementation((command: string) => {
      if (command === "app_cleanup_status") return Promise.resolve({ pending: true, mode: "reset", error: null });
      if (command === "app_cleanup_resume") return Promise.resolve();
      if (command === "app_lock_set_policy") return Promise.resolve(foreground);
      if (command === "app_lock_ready") return Promise.resolve(true);
      throw new Error(`Unexpected command: ${command}`);
    });
    await import("../../../main");
    await vi.waitFor(() => expect(state.invoke).toHaveBeenCalledWith("app_cleanup_resume"));
    // The reset page never mounts the app, so it releases the native launch cover itself.
    await vi.waitFor(() => expect(state.invoke).toHaveBeenCalledWith("app_lock_ready", { epoch: 0, locked: false }));
    expect(state.invoke.mock.calls.map(([command]) => command)).toEqual([
      "app_cleanup_status", "app_cleanup_resume", "app_lock_set_policy", "app_lock_ready",
    ]);
    expect(state.invoke).toHaveBeenCalledWith("app_lock_set_policy", {
      policy: expect.objectContaining({ enabled: false, gateRequired: false, hideRecentsPreview: false }),
    });
    expect(state.normalStarted).not.toHaveBeenCalled();
  });

  it("does not evaluate the normal app before the native recovery decision", async () => {
    let decide!: (value: unknown) => void;
    state.invoke.mockImplementation((command: string) => {
      if (command === "app_cleanup_status") return Promise.resolve({ pending: false, mode: null, error: null });
      if (command === "native_startup_status") return Promise.resolve();
      if (command === "pds_store_upgrade_at_start") return Promise.resolve(null);
      return new Promise((resolve) => {
        decide = resolve;
      });
    });
    const main = await import("../../../main");
    await vi.waitFor(() => expect(state.invoke).toHaveBeenNthCalledWith(
      4,
      "native_device_backup_bootstrap",
    ));
    expect(state.invoke).toHaveBeenNthCalledWith(1, "app_cleanup_status");
    expect(state.invoke).toHaveBeenNthCalledWith(2, "native_startup_status");
    expect(state.invoke).toHaveBeenNthCalledWith(3, "pds_store_upgrade_at_start", expect.objectContaining({ deviceRecovery: true }));
    expect(state.normalStarted).not.toHaveBeenCalled();
    decide({ mode: "normal", session: null });
    await main.default;
    expect(state.normalStarted).toHaveBeenCalledTimes(1);
  });

  it("blocks normal imports when the native recovery decision fails", async () => {
    state.invoke.mockImplementation((command: string) => command === "app_cleanup_status"
      ? Promise.resolve({ pending: false, mode: null, error: null })
      : command === "native_startup_status"
      ? Promise.resolve()
      : command === "pds_store_upgrade_at_start"
      ? Promise.resolve(null)
      : Promise.reject(new Error("synthetic journal failure")));
    await import("../../../main");
    await vi.waitFor(() =>
      expect(document.querySelector("main[role=\"status\"]")).not.toBeNull(),
    );
    expect(state.invoke).toHaveBeenNthCalledWith(1, "app_cleanup_status");
    expect(state.invoke).toHaveBeenNthCalledWith(2, "native_startup_status");
    expect(state.invoke).toHaveBeenNthCalledWith(
      4,
      "native_device_backup_bootstrap",
    );
    expect(state.normalStarted).not.toHaveBeenCalled();
  });

  it("retains ordinary web startup without invoking native maintenance", async () => {
    delete (window as Window & { __TAURI_INTERNALS__?: unknown })
      .__TAURI_INTERNALS__;
    const main = await import("../../../main");
    await main.default;
    expect(state.invoke).not.toHaveBeenCalled();
    expect(state.normalStarted).toHaveBeenCalledTimes(1);
  });

  it("acknowledges a completed native library restore before the normal app starts", async () => {
    let bootstraps = 0;
    state.invoke.mockImplementation((command: string, args?: unknown) => {
      if (command === "app_cleanup_status") return Promise.resolve({ pending: false, mode: null, error: null });
      if (command === "native_startup_status") return Promise.resolve();
      if (command === "pds_store_upgrade_at_start") return Promise.resolve(null);
      if (command === "native_device_backup_bootstrap")
        return Promise.resolve(
          bootstraps++ === 0
            ? nativeComplete(true)
            : { mode: "normal", session: null },
        );
      if (command === "native_device_backup_recovery_complete") {
        expect(args).toEqual({ sessionId: "native-restore-1" });
        return Promise.resolve();
      }
      throw new Error(`Unexpected command: ${command}`);
    });

    const main = await import("../../../main");
    await main.default;

    expect(state.invoke.mock.calls.map(([command]) => command)).toEqual([
      "app_cleanup_status",
      "native_startup_status",
      "pds_store_upgrade_at_start",
      "native_device_backup_bootstrap",
      "native_device_backup_recovery_complete",
      "native_device_backup_bootstrap",
    ]);
    expect(state.normalStarted).toHaveBeenCalledTimes(1);
  });

  it("acknowledges a device-only native restore", async () => {
    let bootstraps = 0;
    state.invoke.mockImplementation((command: string) => {
      if (command === "app_cleanup_status") return Promise.resolve({ pending: false, mode: null, error: null });
      if (command === "native_startup_status") return Promise.resolve();
      if (command === "pds_store_upgrade_at_start") return Promise.resolve(null);
      if (command === "native_device_backup_bootstrap")
        return Promise.resolve(
          bootstraps++ === 0
            ? nativeComplete(false)
            : { mode: "normal", session: null },
        );
      if (command === "native_device_backup_recovery_complete")
        return Promise.resolve();
      throw new Error(`Unexpected command: ${command}`);
    });

    const main = await import("../../../main");
    await main.default;

    expect(state.normalStarted).toHaveBeenCalledTimes(1);
  });

  it("blocks a malformed native completion before acknowledging it", async () => {
    state.invoke.mockImplementation((command: string) => {
      if (command === "app_cleanup_status") return Promise.resolve({ pending: false, mode: null, error: null });
      if (command === "native_startup_status") return Promise.resolve();
      if (command === "pds_store_upgrade_at_start") return Promise.resolve(null);
      if (command === "native_device_backup_bootstrap")
        return Promise.resolve({
          ...nativeComplete(true),
          session: { ...nativeComplete(true).session, sessionId: "" },
        });
      if (command === "app_lock_set_policy") return Promise.resolve(foreground);
      if (command === "app_lock_ready") return Promise.resolve(true);
      throw new Error(`Unexpected command: ${command}`);
    });

    await import("../../../main");
    await vi.waitFor(() =>
      expect(document.querySelector("main[role=\"status\"]")).not.toBeNull(),
    );
    // The recovery panel never mounts the app, so it releases the native launch cover itself.
    await vi.waitFor(() => expect(state.invoke).toHaveBeenCalledWith("app_lock_ready", { epoch: 0, locked: false }));

    expect(state.invoke).not.toHaveBeenCalledWith(
      "native_device_backup_recovery_complete",
      expect.anything(),
    );
    expect(state.normalStarted).not.toHaveBeenCalled();
  });

  it("blocks on a failed acknowledgement and retries native completion on the next bootstrap", async () => {
    let acknowledgementAttempts = 0;
    let bootstraps = 0;
    state.invoke.mockImplementation((command: string) => {
      if (command === "app_cleanup_status") return Promise.resolve({ pending: false, mode: null, error: null });
      if (command === "native_startup_status") return Promise.resolve();
      if (command === "pds_store_upgrade_at_start") return Promise.resolve(null);
      if (command === "native_device_backup_bootstrap") {
        bootstraps++;
        return Promise.resolve(
          bootstraps < 3
            ? nativeComplete(true)
            : { mode: "normal", session: null },
        );
      }
      if (command === "native_device_backup_recovery_complete") {
        acknowledgementAttempts++;
        return acknowledgementAttempts === 1
          ? Promise.reject(new Error("synthetic acknowledgement failure"))
          : Promise.resolve();
      }
      throw new Error(`Unexpected command: ${command}`);
    });

    await import("../../../main");
    await vi.waitFor(() =>
      expect(document.querySelector("main[role=\"status\"]")).not.toBeNull(),
    );
    expect(state.normalStarted).not.toHaveBeenCalled();

    const { deviceMaintenanceBeforeBootstrap } = await import("./entry");
    await expect(deviceMaintenanceBeforeBootstrap()).resolves.toBeUndefined();

    expect(acknowledgementAttempts).toBe(2);
    expect(bootstraps).toBe(3);
    expect(state.normalStarted).not.toHaveBeenCalled();
  });

  it.each(["ko", "de", "es", "vi", "ja", "zh-Hans", "zh-Hant"] as const)("shows the retry panel in %s", async (locale) => {
    vi.spyOn(navigator, "language", "get").mockReturnValue(locale);
    state.invoke.mockImplementation((command: string) => {
      if (command === "native_startup_status") return Promise.resolve();
      if (command === "pds_store_upgrade_at_start") return Promise.resolve(null);
      if (command === "native_device_backup_bootstrap")
        return Promise.resolve(nativeComplete(true));
      if (command === "native_device_backup_recovery_complete")
        return Promise.reject(new Error("synthetic acknowledgement failure"));
      throw new Error(`Unexpected command: ${command}`);
    });

    const { deviceMaintenanceBeforeBootstrap } = await import("./entry");
    void deviceMaintenanceBeforeBootstrap({ reload: vi.fn() });
    const panel = await vi.waitFor(() => {
      const found = document.querySelector("main[role=\"status\"]");
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });
    const copy = earlyStrings[locale];
    expect(panel.querySelector("h1")?.textContent).toBe(copy.backup);
    expect(panel.querySelector("p")?.textContent).toBe(copy.recovery);
    expect(panel.querySelector("button")?.textContent).toBe(copy.retryRecovery);
  });

  it("reloads native completion directly instead of requesting clone recovery", async () => {
    const reload = vi.fn();
    state.invoke.mockImplementation((command: string) => {
      if (command === "app_cleanup_status") return Promise.resolve({ pending: false, mode: null, error: null });
      if (command === "native_startup_status") return Promise.resolve();
      if (command === "pds_store_upgrade_at_start") return Promise.resolve(null);
      if (command === "native_device_backup_bootstrap")
        return Promise.resolve(nativeComplete(true));
      if (command === "native_device_backup_recovery_complete")
        return Promise.reject(new Error("synthetic acknowledgement failure"));
      throw new Error(`Unexpected command: ${command}`);
    });

    const { deviceMaintenanceBeforeBootstrap } = await import("./entry");
    void deviceMaintenanceBeforeBootstrap({ reload });
    const retry = await vi.waitFor(() => {
      const button = document.querySelector("main[role=\"status\"] button");
      expect(button).toBeTruthy();
      return button as HTMLButtonElement;
    });
    retry.click();
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());

    expect(state.invoke).not.toHaveBeenCalledWith(
      "native_device_backup_retry_recovery",
      expect.anything(),
    );
  });

  // The second result is what a page gets that took over the progress of another page's switch.
  it.each([[{ kind: "upgraded" }], [null]])("shows the switch of a library in an earlier format before resuming a journaled restore (%j)", async (result) => {
    vi.spyOn(navigator, "language", "get").mockReturnValue("ko-KR");
    const reload = vi.fn();
    const onPanelShown = vi.fn();
    let finish!: (value: unknown) => void;
    state.invoke.mockImplementation((command: string, args?: Record<string, unknown>) => {
      if (command === "native_startup_status") return Promise.resolve();
      if (command === "pds_store_upgrade_at_start") {
        expect(args?.deviceRecovery).toBe(true);
        (args?.progress as { onmessage(value: unknown): void }).onmessage({ phase: "converting", done: 50, total: 200 });
        return new Promise((resolve) => { finish = resolve; });
      }
      throw new Error(`Unexpected command: ${command}`);
    });
    const { languageKorean } = await import("../../../lang/ko");
    const { deviceMaintenanceBeforeBootstrap } = await import("./entry");
    void deviceMaintenanceBeforeBootstrap({ reload, onPanelShown });

    const text = languageKorean.risuNest.startup.upgrading.replace("{0}", "25");
    await vi.waitFor(() => expect(document.querySelector("main[role=\"status\"] p")?.textContent).toBe(text));
    expect(onPanelShown).toHaveBeenCalledOnce();
    finish(result);
    // The switched library resumes its restore from a fresh start.
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(state.invoke.mock.calls.map(([command]) => command)).toEqual([
      "native_startup_status",
      "pds_store_upgrade_at_start",
    ]);
  });

  type BootCopy = typeof import("../../../lang/en").languageEnglish.risuNest.boot;
  const shortfall = 3 * 1024 ** 3;
  type Shown = { text: string; heading?: string; button: string };
  it.each([
    ["a lack of space", { kind: "no-space", shortfallBytes: shortfall },
      (boot: BootCopy, format: (bytes: number) => string): Shown =>
        ({ text: boot.upgradeNoSpace.replace("{0}", format(shortfall)), heading: boot.title, button: boot.restart })],
    ["another window holding the library", { kind: "busy" },
      (boot: BootCopy): Shown => ({ text: boot.storeOpen, heading: boot.title, button: boot.restart })],
    // The boot text of a failed switch names controls this panel does not have.
    ["a failed switch", { kind: "failed", message: "synthetic" }, (): Shown => ({
      text: earlyStrings.en.recovery,
      button: earlyStrings.en.retryRecovery,
    })],
  ])("offers a retry after %s during the format switch", async (_case, result, explanation) => {
    const reload = vi.fn();
    state.invoke.mockImplementation((command: string) => {
      if (command === "native_startup_status") return Promise.resolve();
      if (command === "pds_store_upgrade_at_start") return Promise.resolve(result);
      throw new Error(`Unexpected command: ${command}`);
    });
    const boot = (await import("../../../lang/en")).languageEnglish.risuNest.boot;
    const { formatRisuNestStorageBytes } = await import("../risuNestStorageDashboard");
    const { deviceMaintenanceBeforeBootstrap } = await import("./entry");
    void deviceMaintenanceBeforeBootstrap({ reload });

    const shown = explanation(boot, formatRisuNestStorageBytes);
    const panel = await vi.waitFor(() => {
      const found = document.querySelector("main[role=\"status\"]");
      expect(found?.querySelector("p")?.textContent).toBe(shown.text);
      return found as HTMLElement;
    });
    if (shown.heading) expect(panel.querySelector("h1")?.textContent).toBe(shown.heading);
    const restart = panel.querySelector("button") as HTMLButtonElement;
    expect(restart.textContent).toBe(shown.button);
    restart.click();
    expect(reload).toHaveBeenCalledOnce();
    expect(state.invoke).not.toHaveBeenCalledWith("native_device_backup_bootstrap");
    expect(state.normalStarted).not.toHaveBeenCalled();
  });
});
