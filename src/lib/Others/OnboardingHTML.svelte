<script lang="ts">
    import { flushSync, onDestroy, untrack } from "svelte";
    import type { HTMLAttributes } from "svelte/elements";
    import type { character } from "src/ts/storage/database.svelte";
    import { onboardingVarNameAttr, onboardingVarValueAttr } from "src/ts/onboarding";
    import { parseOnboardingHTML } from "src/ts/parser/parser.svelte";
    import { DeferredInlayMarkerRegistry, mountDeferredInlaySources } from "src/ts/process/files/inlayRenderSource";

    interface Props extends HTMLAttributes<HTMLDivElement> {
        html: string;
        char: character;
        /** Reads the chat variables the HTML's CBS sees. The HTML renders again when one it read changes. */
        getChatVar: (name: string) => string;
        /** Renders again when it changes, for what CBS reads besides chat variables. */
        revision?: number;
        /** Runs after each render, also a failed one, with the element that holds the HTML. */
        onrender?: (root: HTMLElement) => void;
    }

    let { html, char, getChatVar, revision = 0, onrender, ...rest }: Props = $props();

    // A new object for each render, so the elements are replaced even when the HTML is the same.
    let rendered: { html: string } | null = $state.raw(null)
    let root: HTMLDivElement | undefined = $state()
    let readNames: string[] = $state.raw([])
    const readValues = $derived(JSON.stringify(readNames.map((name) => getChatVar(name))))

    let source: { html: string; char: character; revision: number; values: string } | null = null
    let generation = 0
    let registry: DeferredInlayMarkerRegistry | null = null
    let releaseInlays = () => {}
    let timer: ReturnType<typeof setTimeout> | undefined
    let pressed = false
    let destroyed = false

    $effect(() => {
        const next = { html, char, revision, values: readValues }
        untrack(() => {
            if(!source){
                void render()
            }
            else if(isStale(next)){
                schedule()
            }
        })
    })

    onDestroy(() => {
        destroyed = true
        generation += 1
        clearTimeout(timer)
        release()
    })

    function isStale(next: typeof source){
        return source.html !== next.html || source.char !== next.char || source.revision !== next.revision || source.values !== next.values
    }

    function release(){
        releaseInlays()
        releaseInlays = () => {}
        registry?.clear()
        registry = null
    }

    /**
     * Leaving a text field commits it before the click that left it arrives. Replacing the pressed
     * element in between would lose that click, so the render waits until the press is over.
     */
    function schedule(){
        clearTimeout(timer)
        timer = setTimeout(() => {
            timer = undefined
            if(!pressed){
                void render()
            }
        })
    }

    function endPress(){
        if(!pressed){
            return
        }
        setTimeout(() => {
            pressed = false
            if(!destroyed && source && isStale({ html, char, revision, values: readValues })){
                schedule()
            }
        })
    }

    async function render(){
        const current = ++generation
        const reads = new Map<string, string>()
        const nextRegistry = new DeferredInlayMarkerRegistry()
        const nextSource = { html, char, revision }
        let nextHTML: string | null = null
        try {
            nextHTML = await parseOnboardingHTML(html, char, nextRegistry, (name) => {
                const value = getChatVar(name)
                reads.set(name, value)
                return value
            })
        } catch (error) {
            if(current === generation){
                console.error('Onboarding render failed', error)
            }
        }
        // A press that began meanwhile keeps its element; the render starts over when it ends.
        const pressedMeanwhile = pressed && source !== null
        if(current !== generation || nextHTML === null || pressedMeanwhile){
            nextRegistry.clear()
            if(current === generation && !pressedMeanwhile){
                onrender?.(root)
            }
            return
        }
        release()
        registry = nextRegistry
        source = { ...nextSource, values: JSON.stringify([...reads.values()]) }
        readNames = [...reads.keys()]
        const refocus = captureFocus()
        rendered = { html: nextHTML }
        // At once, so the new elements never show without their values.
        flushSync()
        releaseInlays = mountDeferredInlaySources(root, nextRegistry)
        onrender?.(root)
        refocus()
    }

    /** Returns what focuses the replacement of the bound element that has the focus now. */
    function captureFocus(): () => void {
        const focused = document.activeElement
        const name = focused?.getAttribute(onboardingVarNameAttr)
        if(!name || !root?.contains(focused)){
            return () => {}
        }
        const same = (el: Element) => el.tagName === focused.tagName
            && el.getAttribute(onboardingVarNameAttr) === name
            && el.getAttribute(onboardingVarValueAttr) === focused.getAttribute(onboardingVarValueAttr)
            && el.getAttribute('value') === focused.getAttribute('value')
        return () => {
            if(document.activeElement === document.body){
                Array.from(root.querySelectorAll<HTMLElement>(`[${onboardingVarNameAttr}]`)).find(same)?.focus({ preventScroll: true })
            }
        }
    }
</script>

<svelte:window onpointerup={endPress} onpointercancel={endPress} />

<!-- A form in the HTML would load its action page in place of the app. -->
<div {...rest} bind:this={root} onpointerdown={() => { pressed = true }} onsubmit={(e) => e.preventDefault()}>
    {#if rendered}
        {#key rendered}
            {@html rendered.html}
        {/key}
    {/if}
</div>
