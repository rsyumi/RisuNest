<script lang="ts">
    import { language } from 'src/lang'
    import { alertError } from 'src/ts/alert'
    import { delayPluginLoadingUntilSync, setDelayPluginLoadingUntilSync, pausePluginReloadWhileIdle, setPausePluginReloadWhileIdle } from 'src/ts/plugins/pluginStartupGate'
    import SettingGroup from '../RisuNest/SettingGroup.svelte'
    import SettingRow from '../RisuNest/SettingRow.svelte'
    import SettingToggle from '../RisuNest/SettingToggle.svelte'

    let checked = $state(delayPluginLoadingUntilSync())
    let idle = $state(pausePluginReloadWhileIdle())
    let busy = $state(false)
    const copy = $derived(language.risuNest.pluginStartup)
    async function change(save: (value: boolean) => Promise<void>, value: boolean) {
        busy = true
        try { await save(value) }
        catch (error) { alertError(String(error)) }
        finally {
            checked = delayPluginLoadingUntilSync()
            idle = pausePluginReloadWhileIdle()
            busy = false
        }
    }
</script>

<SettingGroup title={language.plugin}>
    <SettingRow label={copy.delayLabel} help={copy.delayHelp} labelFor="plugin-sync-delay" inline>
        <SettingToggle id="plugin-sync-delay" label={copy.delayLabel} {checked} disabled={busy} onchange={value => change(setDelayPluginLoadingUntilSync, value)} />
    </SettingRow>
    <SettingRow label={copy.idleLabel} help={copy.idleHelp} labelFor="plugin-sync-idle" inline>
        <SettingToggle id="plugin-sync-idle" label={copy.idleLabel} checked={idle} disabled={busy} onchange={value => change(setPausePluginReloadWhileIdle, value)} />
    </SettingRow>
</SettingGroup>
