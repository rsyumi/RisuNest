<script lang="ts">
  import { onMount } from "svelte";
  import { language } from "src/lang";
  import { alertError } from "src/ts/alert";
  import { getDetailedOSLabel } from "src/ts/platform";
  import {
    getIOSNativeState,
    getIOSViewportPreferences,
    setIOSViewportPreferences,
    type IOSViewportPreferences,
    openIOSSettings,
    requestIOSNotifications,
  } from "src/ts/iosNative";
  import SettingGroup from "../RisuNest/SettingGroup.svelte";
  import SettingRow from "../RisuNest/SettingRow.svelte";
  import SettingToggle from "../RisuNest/SettingToggle.svelte";
  import SettingButton from "../RisuNest/SettingButton.svelte";
  import WebViewRefreshButton from "../RisuNest/WebViewRefreshButton.svelte";

  let notifications = $state<boolean | null>(null);
  // UNAuthorizationStatus.notDetermined: Settings shows no notification switch until the app asks.
  let undetermined = $state(false);
  let requesting = $state(false);
  let os = $state("");
  let viewport = $state<IOSViewportPreferences>();
  let savingViewport = $state(false);
  async function saveViewport(update: Partial<IOSViewportPreferences>) {
    if (!viewport || savingViewport) return;
    const previous = viewport;
    const next = { ...previous, ...update };
    savingViewport = true;
    viewport = next;
    try {
      await setIOSViewportPreferences(next);
    } catch (error) {
      viewport = previous;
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
      os = await getDetailedOSLabel();
    } catch {
      notifications = null;
      undetermined = false;
    }
  }
  onMount(() => {
    void refresh();
    void getIOSViewportPreferences().then((preferences) => {
      viewport = preferences;
    }).catch((error) => alertError(String(error)));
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
  {#if viewport}
    <SettingRow
      label={language.risuNest.platform.iosPreventFocusZoom}
      help={language.risuNest.platform.iosPreventFocusZoomHelp}
    >
      <SettingToggle
        label={language.risuNest.platform.iosPreventFocusZoom}
        checked={viewport.preventFocusZoom}
        disabled={savingViewport}
        onchange={(checked) => saveViewport({ preventFocusZoom: checked })}
      />
    </SettingRow>
    {#if viewport.preventFocusZoom}
      <SettingRow
        label={language.risuNest.platform.iosAllowPinchZoom}
        help={language.risuNest.platform.iosAllowPinchZoomHelp}
      >
        <SettingToggle
          label={language.risuNest.platform.iosAllowPinchZoom}
          checked={viewport.allowPinchZoom}
          disabled={savingViewport}
          onchange={(checked) => saveViewport({ allowPinchZoom: checked })}
        />
      </SettingRow>
    {/if}
    <SettingRow
      label={language.risuNest.platform.iosExperimentalPageZoom}
      help={language.risuNest.platform.iosExperimentalPageZoomHelp}
    >
      <SettingToggle
        label={language.risuNest.platform.iosExperimentalPageZoom}
        checked={viewport.experimentalPageZoom}
        disabled={savingViewport}
        onchange={(checked) => saveViewport({ experimentalPageZoom: checked })}
      />
    </SettingRow>
    {#if viewport.experimentalPageZoom}
      <SettingRow label={language.risuNest.platform.iosPageZoomPercent} labelFor="ios-page-zoom">
        <input
          id="ios-page-zoom"
          class="w-32 max-w-full accent-primary-500"
          type="range"
          min="50"
          max="100"
          value={viewport.pageZoomPercent}
          aria-valuetext={`${viewport.pageZoomPercent}%`}
          disabled={savingViewport}
          onchange={(event) => saveViewport({ pageZoomPercent: event.currentTarget.valueAsNumber })}
        />
        <span class="text-sm tabular-nums" aria-hidden="true">{viewport.pageZoomPercent}%</span>
      </SettingRow>
    {/if}
  {/if}
  <WebViewRefreshButton />
</SettingGroup>
