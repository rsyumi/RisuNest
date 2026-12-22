<script lang="ts">
  import { presetEditorDBState as DBState } from 'src/ts/storage/presetEditor.svelte'
  import Check from "src/lib/UI/GUI/CheckInput.svelte"
  import Accordion from 'src/lib/UI/Accordion.svelte'
  import { language } from 'src/lang'
  import ModelList from 'src/lib/UI/ModelList.svelte'
</script>

<div class="flex items-center mt-4">
  <Check bind:check={DBState.db.seperateModelsForAxModels} name={language.seperateModelsForAxModels}></Check>
</div>
{#if DBState.db.seperateModelsForAxModels}
  <Check bind:check={DBState.db.doNotChangeSeperateModels} name={language.doNotChangeSeperateModels}></Check>
  <Accordion name={language.axModelsDef} styled>
    <span class="text-textcolor mt-4">{language.axModelMemory}</span>
    <ModelList bind:value={DBState.db.seperateModels.memory} blankable />

    <span class="text-textcolor mt-4">{language.axModelTranslate}</span>
    <ModelList bind:value={DBState.db.seperateModels.translate} blankable />

    <span class="text-textcolor mt-4">{language.axModelEmotion}</span>

    <ModelList bind:value={DBState.db.seperateModels.emotion} blankable />

    <span class="text-textcolor mt-4">{language.axModelOther}</span>

    <ModelList bind:value={DBState.db.seperateModels.otherAx} blankable />
  </Accordion>
{/if}
