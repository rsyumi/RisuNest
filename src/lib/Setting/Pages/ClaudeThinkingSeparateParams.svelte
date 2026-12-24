<script lang="ts">
    import { language } from 'src/lang';
    import { presetEditorDBState as DBState } from 'src/ts/storage/presetEditor.svelte';
    import { getModelInfo } from 'src/ts/model/modellist';
    import { LLMFlags } from 'src/ts/model/types';
    import SliderInput from 'src/lib/UI/GUI/SliderInput.svelte';
    import SelectInput from 'src/lib/UI/GUI/SelectInput.svelte';
    import OptionInput from 'src/lib/UI/GUI/OptionInput.svelte';
    import type { SeparateParameters } from 'src/ts/storage/database.svelte';

    type AuxModelKey = keyof typeof DBState.db.seperateModels

    let {
        value = $bindable(),
        paramKey,
    }:{
        value: SeparateParameters
        paramKey?: string
    } = $props()

    const auxModelKeys: AuxModelKey[] = ['memory', 'emotion', 'translate', 'otherAx']

    let effectiveModel = $derived.by(() => {
        if (!paramKey) return DBState.db.subModel
        if (auxModelKeys.includes(paramKey as AuxModelKey)) {
            if (DBState.db.seperateModelsForAxModels) {
                return DBState.db.seperateModels[paramKey as AuxModelKey] || DBState.db.subModel
            }
            return DBState.db.subModel
        }
        return paramKey
    })
    let modelInfo = $derived(getModelInfo(effectiveModel, DBState.db))

    let hasXHighEffort = $derived(modelInfo.flags.includes(LLMFlags.claudeXHighEffort))

    let adaptiveThinkingEffortOptions = $derived([
        { value: 'low', label: language.modelSettings.low },
        { value: 'medium', label: language.modelSettings.medium },
        { value: 'high', label: language.modelSettings.high },
        ...(hasXHighEffort ? [{ value: 'xhigh', label: language.modelSettings.xhigh }] : []),
        { value: 'max', label: language.modelSettings.max },
    ])

    $effect(() => {
        if (value.adaptive_thinking_effort === 'xhigh' && !hasXHighEffort) {
            value.adaptive_thinking_effort = 'high'
        }
    })
</script>

<span class="text-textcolor">{language.thinkingType}</span>
<SelectInput bind:value={value.thinking_type}>
    <OptionInput value="off">{language.modelSettings.off}</OptionInput>
    <OptionInput value="budget">{language.modelSettings.budget}</OptionInput>
    <OptionInput value="adaptive">{language.modelSettings.adaptive}</OptionInput>
</SelectInput>
{#if value.thinking_type === 'budget'}
    <span class="text-textcolor">{language.thinkingTokens}</span>
    <SliderInput min={0} max={64000} marginBottom step={200} fixed={0} bind:value={value.thinking_tokens} disableable/>
{/if}
{#if value.thinking_type === 'adaptive'}
    <span class="text-textcolor">{language.adaptiveThinkingEffort}</span>
    <SelectInput bind:value={value.adaptive_thinking_effort}>
        {#each adaptiveThinkingEffortOptions as option}
            <OptionInput value={option.value}>{option.label}</OptionInput>
        {/each}
    </SelectInput>
{/if}
{#if value.deepseek_thinking_type !== undefined}
    <span class="text-textcolor">DeepSeek {language.thinkingType}</span>
    <SelectInput bind:value={value.deepseek_thinking_type}>
        <OptionInput value="off">{language.modelSettings.off}</OptionInput>
        <OptionInput value="enabled">{language.modelSettings.on}</OptionInput>
    </SelectInput>
{/if}
{#if value.deepseek_thinking_type === 'enabled'}
    <span class="text-textcolor">{language.modelSettings.effort}</span>
    <SelectInput bind:value={value.deepseek_reasoning_effort}>
        <OptionInput value="low">{language.modelSettings.low}</OptionInput>
        <OptionInput value="high">{language.modelSettings.high}</OptionInput>
        <OptionInput value="max">{language.modelSettings.max}</OptionInput>
    </SelectInput>
{/if}
