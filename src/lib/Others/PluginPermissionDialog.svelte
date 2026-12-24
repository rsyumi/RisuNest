<script lang="ts">
    import { language } from 'src/lang';
    import type { AlertPluginPermissions } from 'src/ts/alert';
    import Button from '../UI/GUI/Button.svelte';

    interface Props {
        request: AlertPluginPermissions;
        onanswer: (allowed: boolean[]) => void;
    }

    const { request, onanswer }: Props = $props();
    const copy = language.risuNest.pluginPermissions;

    const answerAll = (allowed: boolean) => request.permissions.map(() => allowed);
    // One dialog keeps its list, so the choices only need its first value.
    // svelte-ignore state_referenced_locally
    let selected = $state(answerAll(true));
</script>

<div class="absolute w-full h-full z-modal bg-black/50 flex justify-center items-center p-4">
    <div role="dialog" tabindex="-1" aria-modal="true" aria-labelledby="plugin-permission-title" aria-describedby="plugin-permission-description" class="risunest-ui risunest-dialog bg-darkbg text-textcolor p-4 rounded-md flex flex-col gap-4 w-full max-w-lg max-h-full">
        <div class="flex flex-col gap-1">
            <h2 id="plugin-permission-title" class="text-xl font-bold">{copy.title}</h2>
            <p id="plugin-permission-description" class="text-sm text-subtext">{copy.description}</p>
        </div>
        <!-- A fieldset does not shrink to scroll, so a wrapper holds the scrolling. -->
        <div class="min-h-0 overflow-y-auto rounded-md border border-darkborderc bg-bgcolor">
            <fieldset class="min-w-0 px-3 py-3">
                <legend class="sr-only">{request.pluginName}</legend>
                <div aria-hidden="true" class="font-bold break-words">{request.pluginName}</div>
                {#each request.permissions as permission, index (index)}
                    <label class="mt-3 flex items-start gap-2 cursor-pointer">
                        <input type="checkbox" bind:checked={selected[index]} class="mt-1 shrink-0 accent-selected" />
                        <span class="flex min-w-0 flex-col">
                            <span>{permission.label}</span>
                            <span class="text-sm text-subtext">{permission.description}</span>
                        </span>
                    </label>
                {/each}
            </fieldset>
        </div>
        <div class="flex flex-wrap gap-2">
            <Button className="grow" styled="outlined" onclick={() => onanswer(answerAll(false))}>{copy.denyAll}</Button>
            <Button className="grow" disabled={!selected.includes(true)} onclick={() => onanswer($state.snapshot(selected))}>{copy.allowSelected}</Button>
        </div>
    </div>
</div>
