<script lang="ts">
    import { language } from "src/lang";
  import TextAreaInput from "../UI/GUI/TextAreaInput.svelte";
    import Button from "../UI/GUI/Button.svelte";
    import { type MCPToolWithURL, callMCPTool, inspectMCPs } from "src/ts/process/mcp/mcp";
    import { alertError, alertMd } from "src/ts/alert";
    import { onDestroy } from "svelte";

    let metadatas = $state('')
    let tools:MCPToolWithURL[] = $state([]);
    let toolInputs:{[key:string]:string}= $state({});

    let refreshing = $state.raw<AbortController>()
    onDestroy(() => refreshing?.abort())

    async function refresh() {
        if(refreshing) return refreshing.abort()
        const current = new AbortController()
        refreshing = current
        try {
            const servers = await inspectMCPs(current.signal)
            metadatas = JSON.stringify(servers.meta, null, 4);
            tools = servers.tools
            if(servers.failure) alertError(servers.failure as Error)
        } catch (error) {
            alertError(error)
        } finally {
            refreshing = undefined
        }
    }

</script>

<h2 class="text-4xl text-textcolor my-6 font-black relative">MCP</h2>

<span class="text-textcolor text-lg">{language.editorText.metadata}</span>
<TextAreaInput value={metadatas} />

<span class="text-textcolor text-lg">{language.tools}</span>
<div class="flex flex-col gap-2">
  {#each tools as tool}
    <div class="border border-gray-300 p-2 rounded-md">
      <h3 class="text-lg font-bold">{tool.name}</h3>
      <p>{tool.description}</p>
      <div class="prose prose-gray w-full">
        <pre class="overflow-x-auto w-full">{JSON.stringify(tool.inputSchema, null, 2)}</pre>
      </div>
      <TextAreaInput bind:value={toolInputs[tool.name]} placeholder={language.editorText.toolInput} />
      <Button onclick={async () => {
        const x = await callMCPTool(tool.name, JSON.parse(toolInputs[tool.name]));
        alertMd(`Tool ${tool.name} executed\n\nResponse:\n\`\`\`json\n${JSON.stringify(x, null, 2)}\n\`\`\``);
      }}>{language.run} {tool.name}</Button>
    </div>
  {/each}
</div>


<Button onclick={refresh}>{refreshing ? language.cancel : language.editorText.refresh}</Button>