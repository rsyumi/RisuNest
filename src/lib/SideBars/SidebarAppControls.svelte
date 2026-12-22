<script lang="ts">
    import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw'
    import PowerIcon from '@lucide/svelte/icons/power'
    import { language } from 'src/lang'
    import { appExitAvailable, exitApp, refreshScreen } from 'src/ts/gui/appControls'
    import BarIcon from './BarIcon.svelte'

    interface Props {
        /** `dropdown` matches the hamburger menu items, `column` the labelled menu sidebar. */
        presentation: 'dropdown' | 'column'
        onActivate?: () => void
    }

    let { presentation, onActivate = () => {} }: Props = $props()
    const text = $derived(language.risuNest.appMenu)
    const canExit = appExitAvailable()

    function refresh(): void {
        onActivate()
        void refreshScreen()
    }

    function exit(): void {
        onActivate()
        void exitApp()
    }
</script>

{#if presentation === 'dropdown'}
    <div class="mt-2"></div>
    <BarIcon label={text.refresh} onClick={refresh}><RefreshCwIcon /></BarIcon>
    {#if canExit}
        <div class="mt-2"></div>
        <BarIcon label={text.exit} onClick={exit}><PowerIcon /></BarIcon>
    {/if}
{:else}
    <button class="flex items-center justify-center py-2 flex-col gap-1 w-full text-textcolor2" onclick={refresh}>
        <RefreshCwIcon />
        <span class="text-xs">{text.refresh}</span>
    </button>
    {#if canExit}
        <button class="flex items-center justify-center py-2 flex-col gap-1 w-full text-textcolor2" onclick={exit}>
            <PowerIcon />
            <span class="text-xs">{text.exit}</span>
        </button>
    {/if}
{/if}
