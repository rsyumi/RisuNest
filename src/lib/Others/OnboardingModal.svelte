<script lang="ts">
    import { CheckIcon, CompassIcon, XIcon } from "@lucide/svelte";
    import { untrack } from "svelte";
    import { language } from "src/lang";
    import { DBState, onboardingModalStore, selectedCharID } from "src/ts/stores.svelte";
    import { ColorSchemeTypeStore } from "src/ts/gui/colorscheme";
    import type { character, Chat, OnboardingQuestion } from "src/ts/storage/database.svelte";
    import {
        getActiveOnboarding,
        getOptionValue,
        isQuestionAnswered,
        onboardingActionAttr,
        onboardingAnswerChanges,
        onboardingVarModeAttr,
        onboardingVarNameAttr,
        onboardingVarValueAttr,
        parseMultipleValue,
        readFormAnswers,
        readOnboardingVar,
        toggleMultipleValue,
        type OnboardingVarReader,
    } from "src/ts/onboarding";
    import { getChatVarFromConversation } from "src/ts/parser/chatVar.svelte";
    import { captureOnboardingTarget, finishOnboarding } from "src/ts/chatBindings.svelte";
    import { alertError } from "src/ts/alert";
    import { backgroundErrorMessage } from "src/ts/storage/backgroundErrorMessage";
    import { modalNavigation } from "src/ts/ui/modalNavigation";
    import OnboardingHTML from "./OnboardingHTML.svelte";
    import Button from "../UI/GUI/Button.svelte";
    import TextInput from "../UI/GUI/TextInput.svelte";

    interface Props {
        /** Shows the creator's draft without touching any chat. */
        preview?: boolean;
        onclose?: () => void;
    }

    let { preview = false, onclose }: Props = $props();

    // The chat Done and Skip write to is fixed when the onboarding opens.
    const target = untrack(() => preview) ? null : captureOnboardingTarget()
    const char = $derived(
        (target
            ? DBState.db.characters.find((candidate) => candidate.chaId === target.characterId)
            : DBState.db.characters[$selectedCharID]) as character | undefined
    )
    const onboarding = $derived(preview ? char?.onboarding : getActiveOnboarding(char))
    const questions = $derived(onboarding?.questions?.filter((q) => q.varName) ?? [])
    const fullCustom = $derived(onboarding?.mode === 'html' && !!onboarding.fullCustomHTML)

    // A preview has no chat, so it starts from the character's default variables.
    const readVar: OnboardingVarReader = (varName) => getChatVarFromConversation(
        DBState.db, target?.characterId ?? char?.chaId, target?.conversation ?? {} as Chat, varName,
    )

    // Answers are staged here and only written to the chat on Done, so Skip leaves the variables untouched.
    let answers: Record<string, string> = $state({})
    // What the HTML's CBS reads over the chat. A text field joins when it is left, so typing in it does not replace it.
    let committedAnswers: Record<string, string> = $state({})
    let htmlContainer: HTMLElement | null = null
    let showRequiredError = $state(false)
    let saving = $state(false)
    let showDefaultActions = $state(false)

    const missingRequired = $derived(
        onboarding?.mode === 'form' && questions.some((q) => q.required && !isQuestionAnswered(q, answers))
    )

    $effect(() => {
        if(!onboarding){
            return
        }
        void onboarding.mode
        void onboarding.html
        const currentQuestions = questions
        untrack(() => {
            answers = readFormAnswers(currentQuestions, readVar)
            committedAnswers = {}
        })
    })

    function readHTMLVar(varName: string): string {
        return varName in committedAnswers ? committedAnswers[varName] : readVar(varName)
    }

    function onHTMLRender(root: HTMLElement){
        htmlContainer = root
        syncHTMLState(true)
        updateDefaultActions()
    }

    /** Shows the default buttons in the custom layout unless its HTML offers a way out on screen. */
    function updateDefaultActions(){
        const actions = Array.from(htmlContainer?.querySelectorAll<HTMLElement>(`[${onboardingActionAttr}]`) ?? [])
            .filter(getAction)
        const shown = actions.some(isShown)
        // Actions can still be fading in, so the page is judged once its animations have ended.
        const animations = shown || !actions.length ? [] : getEndingAnimations()
        showDefaultActions = !shown && !animations.length
        if(animations.length){
            void Promise.allSettled(animations.map((animation) => animation.finished)).then(updateDefaultActions)
        }
    }

    function getEndingAnimations(): Animation[] {
        return htmlContainer?.getAnimations?.({ subtree: true }).filter((animation) =>
            animation.playState === 'running' && animation.effect?.getComputedTiming().endTime !== Infinity) ?? []
    }

    function isShown(el: HTMLElement): boolean {
        return el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) ?? el.getClientRects().length > 0
    }

    function getAction(el: Element): (() => void) | undefined {
        switch(el.getAttribute(onboardingActionAttr)?.toLowerCase()){
            case 'done': return finish
            case 'skip': return skip
            case 'close': return close
        }
    }

    function getBoundElements(): HTMLElement[] {
        if(!htmlContainer){
            return []
        }
        return Array.from(htmlContainer.querySelectorAll<HTMLElement>(`[${onboardingVarNameAttr}]`))
    }

    function isFormControl(el: Element): el is HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement {
        return el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement
    }

    function getStagedValue(varName: string): string | undefined {
        return varName in answers ? answers[varName] : readOnboardingVar(readVar, varName)
    }

    /**
     * Marks clickable choices whose value matches the staged variable with the
     * `selected` class (scoped to `x-risu-selected`, so creators style it with
     * `.selected` in their <style>). When `fillInputs` is set, form controls are
     * also filled from the current values.
     */
    function syncHTMLState(fillInputs: boolean){
        for(const el of getBoundElements()){
            const varName = el.getAttribute(onboardingVarNameAttr)
            if(!varName){
                continue
            }
            const current = getStagedValue(varName)
            if(isFormControl(el)){
                if(!fillInputs || current === undefined){
                    continue
                }
                if(el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')){
                    const onValue = el.getAttribute(onboardingVarValueAttr) ?? (el.type === 'checkbox' ? '1' : el.value)
                    el.checked = current === onValue
                }
                else{
                    el.value = current
                }
                continue
            }
            const value = el.getAttribute(onboardingVarValueAttr) ?? ''
            const selected = current !== undefined
                && (isToggle(el) ? parseMultipleValue(current).includes(value) : current === value)
            el.classList.toggle('x-risu-selected', selected)
        }
    }

    function isToggle(el: Element): boolean {
        return el.getAttribute(onboardingVarModeAttr)?.toLowerCase() === 'toggle'
    }

    function onHTMLClick(e: MouseEvent){
        const closest = (attr: string) => {
            const element = (e.target as Element)?.closest?.(`[${attr}]`)
            return element && htmlContainer?.contains(element) ? element : null
        }
        const element = closest(onboardingVarNameAttr)
        const varName = element && !isFormControl(element) ? element.getAttribute(onboardingVarNameAttr) : null
        if(varName){
            e.preventDefault()
            const value = element.getAttribute(onboardingVarValueAttr) ?? ''
            answers[varName] = isToggle(element) ? toggleMultipleValue(getStagedValue(varName), value) : value
            commitAnswers()
        }
        const actionElement = closest(onboardingActionAttr)
        const action = actionElement && getAction(actionElement)
        if(action){
            e.preventDefault()
            action()
            return
        }
        // After the click's own effect, such as opening a <details>.
        setTimeout(updateDefaultActions)
    }

    function onHTMLInput(e: Event){
        const element = e.target as Element
        const varName = isFormControl(element) ? element.getAttribute(onboardingVarNameAttr) : null
        if(!isFormControl(element) || !varName){
            return
        }
        const fixedValue = element.getAttribute(onboardingVarValueAttr)
        if(element instanceof HTMLInputElement && element.type === 'checkbox'){
            answers[varName] = element.checked ? (fixedValue ?? '1') : '0'
        }
        else if(element instanceof HTMLInputElement && element.type === 'radio'){
            if(element.checked){
                answers[varName] = fixedValue ?? element.value
            }
        }
        else{
            answers[varName] = element.value
        }
        syncHTMLState(false)
    }

    function onHTMLChange(e: Event){
        onHTMLInput(e)
        commitAnswers()
    }

    function commitAnswers(){
        committedAnswers = $state.snapshot(answers)
        syncHTMLState(false)
    }

    function selectSingle(question: OnboardingQuestion, value: string){
        answers[question.varName] = value
    }

    function toggleMultiple(question: OnboardingQuestion, value: string){
        answers[question.varName] = toggleMultipleValue(answers[question.varName], value)
    }

    function close(){
        if(onclose){
            onclose()
            return
        }
        onboardingModalStore.open = false
    }

    async function apply(changes: Map<string, string> | null){
        if(preview || !target){
            close()
            return
        }
        if(saving){
            return
        }
        saving = true
        try {
            const result = await finishOnboarding(target, changes)
            if(result !== 'blocked'){
                close()
            }
        } catch (error) {
            alertError(backgroundErrorMessage(error))
        } finally {
            saving = false
        }
    }

    function skip(){
        void apply(null)
    }

    function finish(){
        if(missingRequired){
            showRequiredError = true
            return
        }
        void apply(onboardingAnswerChanges($state.snapshot(answers)))
    }
</script>

{#snippet choice(selected: boolean, multiple: boolean, label: string, onclick: () => void)}
    <button
        class="risunest-ui risunest-choice flex items-center gap-3 w-full text-left px-3 py-2.5 rounded-md border transition-colors {selected
            ? 'border-borderc bg-selected text-textcolor'
            : 'border-darkborderc bg-textcolor/5 text-textcolor/80 hover:bg-textcolor/10'}"
        role={multiple ? 'checkbox' : 'radio'}
        aria-checked={selected}
        onclick={onclick}
    >
        <span
            class="shrink-0 w-4 h-4 flex items-center justify-center border transition-colors {multiple ? 'rounded-sm' : 'rounded-full'} {selected
                ? 'border-textcolor bg-textcolor text-bgcolor'
                : 'border-textcolor/40'}"
        >
            {#if selected}
                {#if multiple}
                    <CheckIcon size={12} strokeWidth={3} />
                {:else}
                    <span class="w-1.5 h-1.5 rounded-full bg-bgcolor"></span>
                {/if}
            {/if}
        </span>
        <span class="text-sm break-any">{label}</span>
    </button>
{/snippet}

{#snippet customHTML(className: string)}
    {#if char}
        <OnboardingHTML
            html={onboarding?.html ?? ''}
            {char}
            getChatVar={readHTMLVar}
            onrender={onHTMLRender}
            class="chattext text-textcolor {className}"
            onclick={onHTMLClick}
            oninput={onHTMLInput}
            onchange={onHTMLChange}
        />
    {/if}
{/snippet}

{#snippet defaultActions()}
    <Button styled="outlined" size="sm" disabled={saving} onclick={skip}>{language.onboardingSkip}</Button>
    <Button size="sm" disabled={saving} onclick={finish} className={missingRequired ? 'opacity-60' : ''}>{language.onboardingDone}</Button>
{/snippet}

<div
    class="fixed inset-0 z-modal {fullCustom
        ? 'pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]'
        : 'bg-black/60 flex justify-center items-center p-4'}"
    role="presentation"
    use:modalNavigation={{ close }}
    onclick={(e) => {
        if (!fullCustom && e.target === e.currentTarget) close();
    }}
>
{#if fullCustom}
    <div class="relative flex h-full w-full flex-col">
        <!-- Contained, so elements in the HTML stay in the safe area and off the default buttons, whatever their size. -->
        <div class="min-h-0 flex-1 contain-paint">
            <div class="h-full overflow-y-auto">
                {@render customHTML('w-full min-h-full')}
            </div>
        </div>
        {#if showDefaultActions}
            <div class="risunest-ui risunest-page flex shrink-0 items-center justify-end gap-2 border-t border-darkborderc bg-darkbg px-4 py-2">
                {@render defaultActions()}
                <button class="p-1 text-textcolor/60 transition-colors hover:text-textcolor" onclick={close} aria-label={language.close}>
                    <XIcon size={16} />
                </button>
            </div>
        {/if}
        {#if preview}
            <button
                class="risunest-ui risunest-float absolute top-4 right-4 flex items-center gap-1.5 rounded-full border border-darkborderc bg-darkbg/90 px-3 py-1.5 text-xs text-textcolor shadow-lg transition-colors hover:bg-selected"
                onclick={close}
                aria-label={language.close}
            >
                <span>{language.preview}</span>
                <XIcon size={14} />
            </button>
        {/if}
    </div>
{:else}
    <div class="risunest-dialog bg-darkbg rounded-lg flex flex-col w-full max-w-2xl max-h-[90vh] overflow-hidden shadow-xl">
        <div class="flex items-center justify-between gap-2 px-5 py-3 border-b border-textcolor/10 shrink-0">
            <span class="flex items-center gap-2 min-w-0 text-base font-semibold text-textcolor/90">
                <CompassIcon size={18} class="shrink-0" />
                <span class="truncate">{onboarding?.title || char?.name || language.onboarding}</span>
                {#if preview}
                    <span class="shrink-0 px-2 py-0.5 rounded text-xs font-medium bg-textcolor/10 text-textcolor/60">{language.preview}</span>
                {/if}
            </span>
            <button
                class="text-textcolor/50 hover:text-textcolor/90 transition-colors"
                onclick={close}
                aria-label={language.close}
            >
                <XIcon size={18} />
            </button>
        </div>

        <div class="overflow-y-auto flex-1 px-5 py-4 flex flex-col gap-5 break-any">
            {#if !onboarding}
                <p class="text-textcolor/40 text-sm">{language.noData}</p>
            {:else if onboarding.mode === 'html'}
                {@render customHTML(`prose max-w-full wrap-break-word ${$ColorSchemeTypeStore === 'dark' ? 'prose-invert' : ''}`)}
            {:else}
                {#if onboarding.description}
                    <p class="text-sm text-textcolor/70 whitespace-pre-wrap">{onboarding.description}</p>
                {/if}
                {#each questions as question (question.id)}
                    {@const invalid = showRequiredError && question.required && !isQuestionAnswered(question, answers)}
                    <section class="flex flex-col gap-2">
                        <div>
                            <h3 class="text-sm font-semibold text-textcolor/90">
                                {question.title || question.varName}
                                {#if question.required}
                                    <span class="text-draculared">*</span>
                                {/if}
                            </h3>
                            {#if question.description}
                                <p class="text-xs text-textcolor/50 mt-0.5 whitespace-pre-wrap">{question.description}</p>
                            {/if}
                        </div>
                        {#if question.type === 'text'}
                            <TextInput
                                size="sm"
                                fullwidth
                                placeholder={question.placeholder ?? ''}
                                value={answers[question.varName] ?? ''}
                                oninput={(e) => { answers[question.varName] = (e.currentTarget as HTMLInputElement).value }}
                            />
                        {:else}
                            <div class="flex flex-col gap-1.5" role={question.type === 'single' ? 'radiogroup' : 'group'}>
                                {#each question.options as option}
                                    {@const value = getOptionValue(option)}
                                    {#if question.type === 'multiple'}
                                        {@render choice(parseMultipleValue(answers[question.varName]).includes(value), true, option.label || value, () => toggleMultiple(question, value))}
                                    {:else}
                                        {@render choice(answers[question.varName] === value, false, option.label || value, () => selectSingle(question, value))}
                                    {/if}
                                {/each}
                            </div>
                        {/if}
                        {#if invalid}
                            <span class="text-xs text-draculared">{language.onboardingRequiredMissing}</span>
                        {/if}
                    </section>
                {/each}
            {/if}
        </div>

        <div class="flex items-center justify-end gap-2 px-5 py-3 border-t border-textcolor/10 shrink-0">
            {@render defaultActions()}
        </div>
    </div>
{/if}
</div>
