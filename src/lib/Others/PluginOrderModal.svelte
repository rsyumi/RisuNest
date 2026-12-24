<script lang="ts">
    import { ArrowDown, ArrowUp, ArrowUpDownIcon, GripVerticalIcon, XIcon } from "@lucide/svelte";
    import { onDestroy, onMount, tick } from "svelte";
    import Sortable from 'sortablejs';
    import { language } from "src/lang";
    import { alertError } from "src/ts/alert";
    import { DBState } from "src/ts/stores.svelte";
    import { savePluginOrder } from "src/ts/plugins/pluginOrder";
    import { loadPlugins, type RisuPlugin } from "src/ts/plugins/plugins.svelte";
    import { destroySortableOnClose, sortableOptions, watchSortDrag } from "src/ts/sortableOptions";
    import { modalNavigation } from "src/ts/ui/modalNavigation";
    import Button from "../UI/GUI/Button.svelte";

    interface Props {
        onclose: () => void;
    }

    let { onclose }: Props = $props();

    // Only V3 plugins run, so only their order can be changed. The order is stored by name, so a repeated name shows once.
    const originalMovable: RisuPlugin[] = (DBState.db.plugins ?? [])
        .filter((p: RisuPlugin, i: number, all: RisuPlugin[]) => p.version === '3.0' && all.findIndex((other) => other.name === p.name) === i)
    const originalOrder = originalMovable.map((p) => p.name)

    // The order is staged here and only written to the database on Apply, so Cancel changes nothing.
    let movable: RisuPlugin[] = $state.raw([...originalMovable])
    let listElement: HTMLDivElement = $state()
    let sortable: Sortable = null
    let startNextNode: Node = null
    let dragWatch: ReturnType<typeof watchSortDrag> | null = null
    let pressedBackdrop = false
    let applying = $state(false)
    let closed = false

    const changed = $derived(movable.some((p, i) => p.name !== originalOrder[i]))

    onMount(() => {
        sortable = Sortable.create(listElement, {
            ...sortableOptions,
            // Arrow taps must not start a drag; preventOnFilter: false keeps their click.
            filter: '.no-sort, button',
            preventOnFilter: false,
            animation: 150,
            // No browser drag image; the row itself moves.
            forceFallback: true,
            fallbackOnBody: true,
            fallbackTolerance: 3,
            fallbackClass: 'plugin-order-fallback',
            ghostClass: 'plugin-order-ghost',
            chosenClass: 'plugin-order-chosen',
            onStart: (evt) => {
                // A node rather than an index: the last row must stay before Svelte's list anchor.
                startNextNode = evt.item.nextSibling
                dragWatch = watchSortDrag()
            },
            onEnd: (evt) => {
                const cancelled = dragWatch?.cancelled(evt)
                dragWatch?.stop()
                dragWatch = null
                // Cancel the slide animation and put the row back, so Svelte is the only one moving DOM nodes.
                for(const child of Array.from(evt.from.children) as HTMLElement[]){
                    child.style.transform = ''
                    child.style.transition = ''
                }
                evt.from.insertBefore(evt.item, startNextNode)
                // An abandoned drag changes nothing.
                if(cancelled || evt.oldIndex === evt.newIndex){
                    return
                }
                move(evt.oldIndex, evt.newIndex)
            },
        })
    })

    onDestroy(() => {
        closed = true
        if(sortable){
            destroySortableOnClose(sortable)
        }
    })

    function move(from: number, to: number){
        const next = [...movable]
        const [plugin] = next.splice(from, 1)
        next.splice(to, 0, plugin)
        movable = next
    }

    // Moving a row can take the focus from its button, and an end of the list disables it.
    async function step(event: MouseEvent, index: number, by: number){
        const button = event.currentTarget as HTMLButtonElement
        move(index, index + by)
        await tick()
        const usable = button.disabled ? button.parentElement.querySelector<HTMLButtonElement>('button:not(:disabled)') : button
        usable?.focus()
    }

    async function apply(){
        if(applying){
            return
        }
        applying = true
        try {
            await savePluginOrder(movable.map((p) => p.name))
        } catch (error) {
            applying = false
            alertError(error)
            return
        }
        loadPlugins().catch(alertError)
        if(!closed){
            onclose()
        }
    }
</script>

{#snippet badge(text: string)}
    <span class="shrink-0 px-2 py-0.5 rounded text-xs font-medium bg-textcolor/10 text-textcolor/60">{text}</span>
{/snippet}

{#snippet row(plugin: RisuPlugin, index: number)}
    <div
        class="flex items-center gap-2 px-3 py-2 rounded-md border border-darkborderc bg-textcolor/5 cursor-grab hover:bg-textcolor/10 transition-colors"
        class:opacity-50={!plugin.enabled}
    >
        <GripVerticalIcon size={16} class="shrink-0 text-textcolor2" />
        <span class="plugin-order-number shrink-0 w-5 text-center text-sm text-textcolor2"></span>
        <span class="flex-1 min-w-0 truncate text-sm text-textcolor">{plugin.displayName ?? plugin.name}</span>
        {#if !plugin.enabled}
            {@render badge(language.disabled)}
        {/if}
        <button
            class="plugin-order-up shrink-0 p-1 text-textcolor2 hover:text-textcolor transition-colors"
            disabled={index === 0}
            aria-label="{language.movePresetUp} {plugin.displayName ?? plugin.name}"
            onclick={(e) => step(e, index, -1)}
        >
            <ArrowUp size={16} />
        </button>
        <button
            class="plugin-order-down shrink-0 p-1 text-textcolor2 hover:text-textcolor transition-colors"
            disabled={index === movable.length - 1}
            aria-label="{language.movePresetDown} {plugin.displayName ?? plugin.name}"
            onclick={(e) => step(e, index, 1)}
        >
            <ArrowDown size={16} />
        </button>
    </div>
{/snippet}

<!-- Close only when the press also started on the backdrop; a drag released outside the window would otherwise close it. -->
<div
    class="fixed inset-0 z-modal bg-black/60 flex justify-center items-center p-4"
    role="presentation"
    onpointerdown={(e) => {
        pressedBackdrop = e.target === e.currentTarget
    }}
    onclick={(e) => {
        if (pressedBackdrop && e.target === e.currentTarget) onclose();
    }}
>
    <div
        class="bg-darkbg rounded-lg flex flex-col w-full max-w-lg max-h-[90dvh] overflow-hidden shadow-xl"
        role="dialog"
        aria-modal="true"
        aria-label={language.pluginLoadOrder}
        use:modalNavigation={{ close: onclose }}
    >
        <div class="flex items-center justify-between gap-2 px-5 py-3 border-b border-textcolor/10 shrink-0">
            <span class="flex items-center gap-2 min-w-0 text-base font-semibold text-textcolor/90">
                <ArrowUpDownIcon size={18} class="shrink-0" />
                <span class="truncate">{language.pluginLoadOrder}</span>
            </span>
            <button
                class="text-textcolor/50 hover:text-textcolor/90 transition-colors"
                onclick={onclose}
                aria-label={language.close}
            >
                <XIcon size={18} />
            </button>
        </div>

        <div class="overflow-y-auto flex-1 px-5 py-4 flex flex-col gap-3 break-any">
            <p class="text-sm text-textcolor/70">{language.pluginLoadOrderDesc}</p>
            <div class="plugin-order-list flex flex-col gap-1.5" bind:this={listElement}>
                {#each movable as plugin, i (plugin)}
                    {@render row(plugin, i)}
                {/each}
            </div>
        </div>

        <div class="flex items-center justify-end gap-2 px-5 py-3 border-t border-textcolor/10 shrink-0">
            <Button styled="outlined" size="sm" onclick={onclose}>{language.cancel}</Button>
            <Button size="sm" onclick={apply} disabled={!changed || applying}>{language.apply}</Button>
        </div>
    </div>
</div>

<style>
    :global(.plugin-order-fallback) {
        opacity: 0 !important;
    }

    :global(.plugin-order-ghost) {
        background-color: var(--risu-theme-selected);
        border-color: var(--risu-theme-borderc);
    }

    /* Touch only: a mouse has no delay, so this would flash on every arrow click. */
    @media (pointer: coarse) {
        :global(.plugin-order-chosen) {
            background-color: var(--risu-theme-selected);
            border-color: var(--risu-theme-borderc);
            box-shadow: 0 4px 12px rgba(0, 0, 0, 0.35);
        }
    }

    /* Numbered by CSS so the numbers follow the rows during a drag. */
    .plugin-order-list {
        counter-reset: plugin-order;
    }

    .plugin-order-list > :global(div) {
        counter-increment: plugin-order;
    }

    .plugin-order-number::before {
        content: counter(plugin-order);
    }

    /* Dimmed by position for the same reason, instead of by the disabled state. */
    .plugin-order-list > div:first-child .plugin-order-up,
    .plugin-order-list > div:last-child .plugin-order-down {
        opacity: 0.3;
    }
</style>
