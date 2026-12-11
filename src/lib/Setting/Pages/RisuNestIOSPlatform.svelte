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
    getDeviceSettings,
    subscribeDeviceSettings,
    updateDeviceSettings,
  } from "src/ts/storage/deviceSettings";
  import WebViewRefreshButton from "../RisuNest/WebViewRefreshButton.svelte";

  let notifications = $state<boolean | null>(null);
  // UNAuthorizationStatus.notDetermined: Settings shows no notification switch until the app asks.
  let undetermined = $state(false);
  let requesting = $state(false);
  let os = $state("");
  let keepAlive = $state(getDeviceSettings().iosKeepAliveDuringTasks);
  let keepRunning = $state(getDeviceSettings().iosKeepRunningInBackground);
  onDestroy(
    subscribeDeviceSettings((settings) => {
      keepAlive = settings.iosKeepAliveDuringTasks;
      keepRunning = settings.iosKeepRunningInBackground;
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
  async function refresh() {
    try {
      const native = await getIOSNativeState();
      notifications = native.notifications;
      undetermined = native.notificationStatus === 0;
      os = await getDetailedOSLabel();
    } catch {
      notifications = null;
      undetermined = false;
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
