<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import { language } from "src/lang";
  import { alertError } from "src/ts/alert";
  import { getDetailedOSLabel } from "src/ts/platform";
  import {
    getIOSNativeState,
    openIOSSettings,
    requestIOSNotifications,
  } from "src/ts/iosNative";
  import SettingGroup from "../RisuNest/SettingGroup.svelte";
  import SettingRow from "../RisuNest/SettingRow.svelte";
  import SettingButton from "../RisuNest/SettingButton.svelte";
  import SettingToggle from "../RisuNest/SettingToggle.svelte";
  import {
    commitIOSZoomSetting,
    getDeviceSettings,
    subscribeDeviceSettings,
    updateDeviceSettings,
  } from "src/ts/storage/deviceSettings";
  import WebViewRefreshButton from "../RisuNest/WebViewRefreshButton.svelte";
  import { DBState, SettingsMenuIndex } from "src/ts/stores.svelte";
  import { openDisplaySettingsTab } from "src/ts/setting/displaySettingsTab";

  let notifications = $state<boolean | null>(null);
  // UNAuthorizationStatus.notDetermined: Settings shows no notification switch until the app asks.
  let undetermined = $state(false);
  let requesting = $state(false);
  let os = $state("");
  let keepAlive = $state(getDeviceSettings().iosKeepAliveDuringTasks);
  let keepRunning = $state(getDeviceSettings().iosKeepRunningInBackground);
  let liveActivity = $state(getDeviceSettings().iosLiveActivity);
  let preventFocusZoom = $state(getDeviceSettings().iosPreventFocusZoom);
  let allowPinchZoom = $state(getDeviceSettings().iosAllowPinchZoom);
  // The widget extension is in the installed app, and whether iOS lets the app show Live Activities.
  let liveAvailable = $state(false);
  let liveAllowed = $state(true);
  onDestroy(
    subscribeDeviceSettings((settings) => {
      keepAlive = settings.iosKeepAliveDuringTasks;
      keepRunning = settings.iosKeepRunningInBackground;
      liveActivity = settings.iosLiveActivity;
      preventFocusZoom = settings.iosPreventFocusZoom;
      allowPinchZoom = settings.iosAllowPinchZoom;
    }),
  );
  function setKeepAlive(next: boolean) {
    if (next === keepAlive) return;
    keepAlive = next;
    updateDeviceSettings({ iosKeepAliveDuringTasks: next });
  }
  function setKeepRunning(next: boolean) {
    if (next === keepRunning) return;
    keepRunning = next;
    updateDeviceSettings({ iosKeepRunningInBackground: next });
  }
  function setLiveActivity(next: boolean) {
    if (next === liveActivity) return;
    liveActivity = next;
    updateDeviceSettings({ iosLiveActivity: next });
  }
  let savingViewport = $state(false);
  async function saveViewport(key: "iosPreventFocusZoom" | "iosAllowPinchZoom", checked: boolean) {
    if (savingViewport) return;
    savingViewport = true;
    try {
      await commitIOSZoomSetting(key, checked);
    } catch (error) {
      preventFocusZoom = getDeviceSettings().iosPreventFocusZoom;
      allowPinchZoom = getDeviceSettings().iosAllowPinchZoom;
      alertError(String(error));
    } finally {
      savingViewport = false;
    }
  }
  async function refresh() {
    try {
      const native = await getIOSNativeState();
      notifications = native.notifications;
      undetermined = native.notificationStatus === 0;
      liveAvailable = native.liveActivitiesAvailable === true;
      liveAllowed = native.liveActivitiesEnabled !== false;
      os = await getDetailedOSLabel();
    } catch {
      notifications = null;
      undetermined = false;
      liveAvailable = false;
    }
  }
  onMount(() => {
    void refresh();
    window.addEventListener("focus", refresh);
    window.addEventListener("risunest-ios-lifecycle", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      window.removeEventListener("risunest-ios-lifecycle", refresh);
    };
  });
  async function settings() {
    try {
      if (!(await openIOSSettings()).opened)
        throw new Error(language.permissionDenied);
    } catch (error) {
      alertError(String(error));
    }
  }
  async function allow() {
    requesting = true;
    try {
      await requestIOSNotifications();
    } catch (error) {
      alertError(String(error));
    }
    await refresh();
    requesting = false;
  }
  // Completion alerts need the upstream notification option, on the Others tab of the display settings page (3).
  function openDisplaySettings() {
    openDisplaySettingsTab("others");
    SettingsMenuIndex.set(3);
  }
</script>

<SettingGroup id="risunest-platform" title={language.risuNest.platform.title}>
  <SettingRow
    label={language.risuNest.platform.notifications}
    help={language.risuNest.platform.iosNotificationsHelp}
  >
    {#if notifications !== null}
      <span
        role="status"
        aria-live="polite"
        class={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-semibold text-textcolor ${notifications
          ? "border-success-500 bg-success-500/10"
          : "border-draculared bg-draculared/10"}`}
        ><span
          class="h-2 w-2 rounded-full {notifications
            ? 'bg-success-500'
            : 'bg-draculared'}"
          aria-hidden="true"
        ></span>{notifications
          ? language.risuNest.platform.notificationsOn
          : language.risuNest.platform.notificationsOff}</span
      >
    {/if}
    {#if undetermined}
      <SettingButton variant="secondary" busy={requesting} onclick={allow}
        >{language.risuNest.platform.allowNotifications}</SettingButton
      >
    {:else}
      <SettingButton variant="secondary" onclick={settings}
        >{language.risuNest.platform.openSettings}</SettingButton
      >
    {/if}
    {#snippet below()}
      {#if !DBState.db.notification}
        <div data-completion-alerts-off class="mt-2 flex flex-wrap items-center gap-2">
          <span
            class="inline-flex items-center gap-1.5 rounded-full border border-draculared bg-draculared/10 px-2 py-0.5 text-xs font-semibold text-textcolor"
            ><span class="h-2 w-2 rounded-full bg-draculared" aria-hidden="true"
            ></span>{language.risuNest.platform.completionAlertsOff}</span
          >
          <SettingButton variant="secondary" onclick={openDisplaySettings}
            >{language.risuNest.platform.openDisplaySettings}</SettingButton
          >
        </div>
      {/if}
    {/snippet}
  </SettingRow>
  <SettingRow
    label={language.risuNest.platform.iosBackgroundLabel}
    help={language.risuNest.platform.iosBackgroundHelp}
  />
  <SettingRow
    inline
    label={language.risuNest.platform.iosKeepAlive}
    help={language.risuNest.platform.iosKeepAliveHelp}
  >
    <SettingToggle
      checked={keepAlive}
      onchange={setKeepAlive}
      label={language.risuNest.platform.iosKeepAlive}
    />
  </SettingRow>
  <SettingRow
    inline
    label={language.risuNest.platform.keepRunning}
    help={language.risuNest.platform.iosKeepRunningHelp}
  >
    <SettingToggle
      checked={keepRunning}
      onchange={setKeepRunning}
      label={language.risuNest.platform.keepRunning}
    />
  </SettingRow>
  {#if liveAvailable && (keepAlive || keepRunning)}
    <SettingRow
      inline
      label={language.risuNest.platform.liveActivity}
      help={language.risuNest.platform.liveActivityHelp}
    >
      <SettingToggle
        checked={liveActivity}
        onchange={setLiveActivity}
        label={language.risuNest.platform.liveActivity}
      />
      {#snippet below()}
        {#if liveActivity && !liveAllowed}
          <div data-live-activity-off class="mt-2 flex flex-wrap items-center gap-2">
            <span
              class="inline-flex items-center gap-1.5 rounded-full border border-draculared bg-draculared/10 px-2 py-0.5 text-xs font-semibold text-textcolor"
              ><span class="h-2 w-2 rounded-full bg-draculared" aria-hidden="true"
              ></span>{language.risuNest.platform.notificationsOff}</span
            >
            <SettingButton variant="secondary" onclick={settings}
              >{language.risuNest.platform.openLiveActivitySettings}</SettingButton
            >
          </div>
        {/if}
      {/snippet}
    </SettingRow>
  {/if}
  <SettingRow
    inline
    label={language.risuNest.platform.iosPreventFocusZoom}
    help={language.risuNest.platform.iosPreventFocusZoomHelp}
  >
    <SettingToggle
      label={language.risuNest.platform.iosPreventFocusZoom}
      bind:checked={preventFocusZoom}
      disabled={savingViewport}
      onchange={(checked) => saveViewport("iosPreventFocusZoom", checked)}
    />
  </SettingRow>
  {#if preventFocusZoom}
    <SettingRow
      inline
      label={language.risuNest.platform.iosAllowPinchZoom}
      help={language.risuNest.platform.iosAllowPinchZoomHelp}
    >
      <SettingToggle
        label={language.risuNest.platform.iosAllowPinchZoom}
        bind:checked={allowPinchZoom}
        disabled={savingViewport}
        onchange={(checked) => saveViewport("iosAllowPinchZoom", checked)}
      />
    </SettingRow>
  {/if}
  {#if os}
    <dl
      data-platform-info
      class="grid grid-cols-[auto_1fr] gap-x-5 gap-y-1 px-4 py-3 text-sm"
    >
      <dt class="text-subtext">
        {language.risuNest.platform.operatingSystem}
      </dt>
      <dd>{os}</dd>
    </dl>
  {/if}
  <WebViewRefreshButton />
</SettingGroup>
