<script lang="ts">
    import { language } from 'src/lang'
    import SettingButton from './SettingButton.svelte'
    import { refreshScreen } from 'src/ts/gui/appControls'

    let busy = $state(false)

    async function refresh(): Promise<void> {
        if (busy) return
        busy = true
        // Stays busy once the reload has started.
        if (!await refreshScreen()) busy = false
    }
</script>

<div class="flex justify-end px-4 py-3">
    <SettingButton variant="secondary" size="sm" {busy} onclick={refresh}>{language.risuNest.platform.refreshScreen}</SettingButton>
</div>
