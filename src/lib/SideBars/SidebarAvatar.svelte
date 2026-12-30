<script lang="ts">
  import { tooltipRight } from "src/ts/gui/tooltip";
  import { observeNearViewport } from "src/ts/ui/observeNearViewport";
  import { generationDiagnostics } from "src/ts/generationDiagnostics";

  import type { RepresentativeImageList } from "src/ts/ui/representativeImagePriority";
  import type { FolderAppearance } from "src/ts/gui/folderAppearance";
  import FolderBadge from "../UI/folders/FolderBadge.svelte";

  type ImageSource = string | Promise<string> | (() => string | Promise<string>);

  interface Props {
    rounded: boolean;
    src?: ImageSource;
    name: string;
    size?: string;
    onClick?: any;
    folder?: FolderAppearance;
    open?: boolean;
    oncontextmenu?: (event: MouseEvent & {
        currentTarget: EventTarget & HTMLDivElement;
    }) => any
    chaId?: string;
    imagePriority?: RepresentativeImageList;
    imageReference?: string;
  }

  let {
    rounded,
    src = "",
    name,
    size = "22",
    onClick = () => {},
    folder,
    open = false,
    oncontextmenu,
    chaId,
    imagePriority,
    imageReference
  }: Props = $props();

  let avatarElement: HTMLSpanElement | null = $state(null);
  let sourceVisible = $state(false);
  $effect(() => {
    if (avatarElement && imagePriority) return imagePriority.observe(avatarElement, imageReference);
  });
  let resolvedSrc = $derived.by(() => {
    if (typeof src === 'function' && !sourceVisible) return null;
    const startedAt = performance.now();
    const source = typeof src === 'function' ? src() : src;
    const ready = (url: string) => url ? { url, startedAt, sourceReady: performance.now() } : null;
    return typeof source === 'string' ? ready(source) : source.then(ready);
  });
  $effect(() => {
    if (typeof src !== 'function' || sourceVisible || !avatarElement) return;

    return observeNearViewport(avatarElement, () => {
      sourceVisible = true;
    });
  });
</script>

{#snippet placeholder()}
  <div class="bg-skin-border sidebar-avatar bg-top"
    style:width={size + "px"} style:height={size + "px"} style:minWidth={size + "px"}
    class:rounded-md={!rounded} class:rounded-full={rounded}
  ></div>
{/snippet}

<span class="flex shrink-0 items-center justify-center avatar"
      bind:this={avatarElement}
      oncontextmenu={oncontextmenu}
      onclick={onClick} use:tooltipRight={name}
      aria-label={name}
      onkeydown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          event.currentTarget.click()
        }
      }}
      role="button"
      tabindex="0"
      data-char-id={chaId}
>
  {#if folder}
    <FolderBadge class="sidebar-avatar" appearance={folder} image={imageReference} size={Number(size)} round={rounded} {open} />
  {:else if !resolvedSrc}
    <!-- An await block would keep the mount batch, including the old chat list, until this avatar comes into view. -->
    {@render placeholder()}
  {:else}
    {#await resolvedSrc}
      {@render placeholder()}
    {:then img}
      {#if img}
        <img
          src={img.url}
          onload={() => {
            if (imageReference) generationDiagnostics.loadFinished('character-image', img.startedAt, { sourceReady: img.sourceReady });
          }}
          draggable="false"
          class="bg-skin-border sidebar-avatar object-cover object-top"
          style:width={size + "px"} style:height={size + "px"} style:minWidth={size + "px"}
          class:rounded-md={!rounded} class:rounded-full={rounded}
          alt="avatar"
        />
      {:else}
        {@render placeholder()}
      {/if}
    {:catch}
      {@render placeholder()}
    {/await}
  {/if}
</span>
