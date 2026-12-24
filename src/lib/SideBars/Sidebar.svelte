<script lang="ts">
    import {
    CharEmotion,
    DynamicGUI,
    botMakerMode,
    selectedCharID,
    settingsOpen,
    sideBarClosing,
    sideBarStore,
    OpenRealmStore,
    PlaygroundStore,

    QuickSettings,

    additionalHamburgerMenu


  } from "../../ts/stores.svelte";
    import type { folder } from "../../ts/storage/database.svelte";
    import { openedImportResult } from "src/ts/importIntake/sheetStore";
    import { DBState } from 'src/ts/stores.svelte';
    import BarIcon from "./BarIcon.svelte";
    import SidebarIndicator from "./SidebarIndicator.svelte";
    import {
    ShellIcon,
    Settings,
    ListIcon,
    MessageSquare,
    LayoutGridIcon,
    HomeIcon,
    WrenchIcon,
    User2Icon,
    ChevronLeft,
    X,
  } from "@lucide/svelte";
    import {
  addCharacter,
    changeChar,
    getCharImage,
  } from "../../ts/characters";
    import CharConfig from "./CharConfig.svelte";
    import SelectedConversationEditor from "./SelectedConversationEditor.svelte";
    import { language } from "../../lang";
    import isEqual from "lodash/isEqual";
    import SidebarAvatar from "./SidebarAvatar.svelte";
    import SyncStatusButton from "./SyncStatusButton.svelte";
    import SidebarAppControls from "./SidebarAppControls.svelte";
    import BaseRoundedButton from "../UI/BaseRoundedButton.svelte";
    import { getCharacterIndexObject } from "src/ts/util";
    import { v4 } from "uuid";
    import { checkCharOrder } from "src/ts/globalApi.svelte";
    import SideChatList from "./SideChatList.svelte";
    import { chatListExpansion } from "./chatListExpansion.svelte";

  import { sideBarSize } from "src/ts/gui/guisize";
  import DevTool from "./DevTool.svelte";
    import QuickSettingsGui from "../Others/QuickSettingsGUI.svelte";
    import PluginDefinedIcon from "../Others/PluginDefinedIcon.svelte";
  import { createSidebarDrag, moveSidebarItem } from "src/ts/gui/sidebarDrop";
  import { uniqueCharacterOrder } from "src/ts/storage/characterOrderMutation";
  import { getDeviceSettings, subscribeDeviceSettings } from "src/ts/storage/deviceSettings";
  import { backNavigationLayer } from "src/ts/ui/modalNavigation";
  import { clearCharacterSelection } from "../workingSetNavigation";
  import { onDestroy, tick } from "svelte";
  import { RepresentativeImageList } from "src/ts/ui/representativeImagePriority";
  import FolderIconFace from "./FolderIconFace.svelte";
  import { findFolder, folderManager, openFolderManager } from "src/ts/gui/folderManager.svelte";
  import { applyFolderDraft, folderFillImage, folderFrameImage, resolveFolderAppearance, type FolderAppearance } from "src/ts/gui/folderAppearance";
  const imagePriority = new RepresentativeImageList(false);
  onDestroy(() => imagePriority.dispose());
  $effect(() => imagePriority.setOrder(charImages.flatMap(char => char.type === 'normal'
    ? [char.img] : [char.img, ...(openFolders.includes(char.id) ? char.folder.map(child => child.img) : [])]),
    charImages.some(char => char.type === 'folder')));
  let sideBarMode = $state(0);
  let editMode = $state(false);
  let menuMode = $state(0);
  let devTool = $state(false)

  function reseter() {
    menuMode = 0;
    sideBarMode = 0;
    editMode = false;
    settingsOpen.set(false);
    CharEmotion.set({});
  }

  type sortTypeNormal = { type:'normal', id: string, img: string, index: number, name:string, slot: number }
  type folderTile = { name:string, color:string, img?:string, appearance:FolderAppearance }
  type sortType = sortTypeNormal | ({ type:'folder', folder: sortTypeNormal[], id: string, slot: number } & folderTile)
  function folderTile(folder:folder):folderTile {
    const appearance = resolveFolderAppearance(folder)
    return { name: folder.name, color: appearance.preset, img: appearance.iconType === 'image' ? folder.imgFile : undefined, appearance }
  }
  // The folder being edited shows its unsaved draft. Only its own tile follows the draft, so the list is not rebuilt on every edit.
  const editedTile = $derived.by(() => {
    const draft = folderManager.draft
    const found = folderManager.folderId && draft ? findFolder(folderManager.folderId) : null
    return found && draft ? { id: found.folder.id, ...folderTile(applyFolderDraft(found.folder, draft)) } : null
  })
  let charImages: sortType[] = $state([]);
  let IconRounded = $state(false)
  let openFolders:string[] = $state([])
  let columns = $state(getDeviceSettings().sidebarColumns)
  let list: HTMLDivElement | undefined = $state()
  let viewport = $state(window.innerWidth)
  let detail = $state(false)
  // Keep space for the detail controls and the outside tap target.
  const width = $derived(80 + (columns - 1) * 72)
  const compact = $derived(!DBState.db.menuSideBar && columns > 1 && $DynamicGUI && viewport < width + 240 + 48)
  const showDetail = $derived(compact && detail)
  const stripWidth = $derived(DBState.db.menuSideBar || columns === 1 ? '5rem' : `${width}px`)
  // The widths of the panel's w-96, w-110, w-124 and w-138 classes.
  const panelWidth = $derived(['24rem', '27.5rem', '31rem', '34.5rem'][$sideBarSize] ?? '24rem')
  function backToCharacterList() {
    detail = false
    chatListExpansion.expanded = false
  }
  const drag = createSidebarDrag(() => columns, (from, to) => {
    const order = uniqueCharacterOrder(DBState.db.characterOrder)
    const next = moveSidebarItem(order, from, to, data => ({
      name: language.risuNest.folderManager.defaultName, data, color: '', id: v4(),
    }))
    if (next !== order) {
      DBState.db.characterOrder = next
      checkCharOrder()
    }
  })
  const { target, surface } = drag

  $effect(() => {
    if (!$sideBarStore || hidden) {
      detail = false
      menuMode = 0
      chatListExpansion.expanded = false
    }
    if (!$sideBarStore || hidden || $sideBarClosing || showDetail) drag.cancel()
  })

  $effect(() => {
    if (wideChatList) drag.cancel()
  })

  $effect(() => {
    if ($openedImportResult?.kind === 'character-lorebook') {
      devTool = false
      detail = true
    }
  })

  $effect(() => {
    if ($sideBarStore && !hidden && QuickSettings.open) detail = true
  })

  $effect(() => subscribeDeviceSettings(settings => {
    if (settings.sidebarColumns === columns) return
    drag.cancel()
    const root = list
    const bounds = root?.getBoundingClientRect()
    const id = DBState.db.characters[$selectedCharID]?.chaId
    const active = id && root?.querySelector<HTMLElement>(`[data-char-id="${CSS.escape(id)}"]`)
    const focused = root?.contains(document.activeElement) && document.activeElement instanceof HTMLElement
      ? document.activeElement.dataset.charId : null
    const visible = (el: HTMLElement) => {
      const box = el.getBoundingClientRect()
      return bounds && box.bottom > bounds.top && box.top < bounds.bottom
    }
    const anchor = root && bounds?.height
      ? active && visible(active) ? active : Array.from(root.querySelectorAll<HTMLElement>('[data-sidebar-drag-id]')).find(visible)
      : null
    const top = anchor?.getBoundingClientRect().top
    columns = settings.sidebarColumns
    if (root && anchor && top !== undefined) void tick().then(() => {
      const replacement = anchor.dataset.charId && root.querySelector<HTMLElement>(`[data-char-id="${CSS.escape(anchor.dataset.charId)}"]`)
      const current = replacement || anchor
      if (current.isConnected) root.scrollTop += current.getBoundingClientRect().top - top
      if (focused) root.querySelector<HTMLElement>(`[data-char-id="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true })
    })
  }))

  async function selectCharacter(index: number) {
    if (await changeChar(index, {reseter}) && $sideBarStore && !$sideBarClosing) detail = true
  }

  async function addFromSidebar() {
    const previous = DBState.db.characters[$selectedCharID]?.chaId
    await addCharacter({reseter})
    const selected = DBState.db.characters[$selectedCharID]?.chaId
    if (selected && selected !== previous && $sideBarStore && !$sideBarClosing) detail = true
  }

  function finishClosing(event: AnimationEvent) {
    if ($sideBarClosing && event.target === event.currentTarget) {
      $sideBarClosing = false
      sideBarStore.set(false)
    }
  }
  interface Props {
    openGrid?: any;
    hidden?: boolean;
  }

  let { openGrid = () => {}, hidden = false }: Props = $props();
  // On narrow screens the expanded chat list also takes the strip's place.
  const wideChatList = $derived($DynamicGUI && chatListExpansion.expanded && !hidden && (!compact || detail))
  // The panel's open and close animations run to and from this width too.
  const wideWidth = $derived(wideChatList ? `calc(${panelWidth} + ${stripWidth})` : undefined)

  sideBarClosing.set(false)

  $effect(() => {
    let newCharImages: sortType[] = [];
    const idObject = getCharacterIndexObject()
    for (const id of uniqueCharacterOrder(DBState.db.characterOrder)) {
      if(typeof(id) === 'string'){
        const index = idObject[id] ?? -1
        if(index !== -1){
          const cha = DBState.db.characters[index]
          newCharImages.push({
            slot: newCharImages.length,
            id,
            img:cha.image ?? "",
            index:index,
            type: "normal",
            name: cha.name
          });
        }
      }
      else{
        const folder = id
        let folderCharImages: sortTypeNormal[] = []
        for(const id of folder.data){
          const index = idObject[id] ?? -1
          if(index !== -1){
            const cha = DBState.db.characters[index]
            folderCharImages.push({
              slot: folderCharImages.length,
              id,
              img:cha.image ?? "",
              index:index,
              type: "normal",
              name: cha.name
            });
          }
        }
        newCharImages.push({
          slot: newCharImages.length,
          folder: folderCharImages,
          type: "folder",
          id: folder.id,
          ...folderTile(folder),
        });
      }
    }
    if (!isEqual(charImages, newCharImages)) {
      drag.cancel()
      charImages = newCharImages;
    }
    if(IconRounded !== DBState.db.roundIcons){
      IconRounded = DBState.db.roundIcons
    }
  })


  function scrollToActiveCharacter() {
    const selectedId = $selectedCharID
    if (selectedId === -1) return
    
    const characterId = DBState.db.characters[selectedId]?.chaId
    if (!characterId) return
    
    let targetFolderId: string | null = null
    
    for (const item of charImages) {
      if (item.type === 'folder') {
        const foundChar = item.folder.find(c => 
          DBState.db.characters[c.index]?.chaId === characterId
        )
        if (foundChar) {
          targetFolderId = item.id
          break
        }
      }
    }
    
    if (targetFolderId && !openFolders.includes(targetFolderId)) {
      openFolders.push(targetFolderId)
      openFolders = openFolders
    }
    
    setTimeout(() => {
      const activeElement = list?.querySelector(`[data-char-id="${CSS.escape(characterId)}"]`)
      if (activeElement) {
        activeElement.scrollIntoView({ 
          behavior: 'smooth', 
          block: 'start' 
        })
      }
    }, 100)
  }

  $effect(() => {
    if (typeof window === 'undefined') return
    
    const handler = () => {
      scrollToActiveCharacter()
    }
    
    window.addEventListener('scrollToActiveCharacter', handler)
    
    return () => {
      window.removeEventListener('scrollToActiveCharacter', handler)
    }
  })


</script>
<svelte:window bind:innerWidth={viewport} onpointerdowncapture={event => {
  if (menuMode && event.target instanceof Element && !event.target.closest('.menu-popup, .menu-toggle')) menuMode = 0
}} />
{#if DBState.db.menuSideBar}
<div
  class="h-full w-20 min-w-20 flex-col items-center overflow-x-hidden overflow-y-auto bg-bgcolor text-textcolor shadow-lg relative rs-sidebar"
  class:editMode
  class:risu-sub-sidebar={$sideBarClosing}
  class:risu-sub-sidebar-close={$sideBarClosing}
  class:hidden={hidden || wideChatList}
  class:flex={!hidden && !wideChatList}
>
<button
  class="flex items-center justify-center py-2 flex-col gap-1 w-full mt-4"
  class:text-textcolor2={!(
    $selectedCharID < 0 &&
    $PlaygroundStore === 0 &&
    !$settingsOpen
  )}
  onclick={async () => {
    reseter();
    if (!await clearCharacterSelection()) return
    PlaygroundStore.set(0)
    OpenRealmStore.set(false)
  }}
>
  <HomeIcon />
  <span class="text-xs">{language.home}</span>
</button>
<button
  class="flex items-center justify-center py-2 flex-col gap-1 w-full"
  class:text-textcolor2={!$settingsOpen}
  onclick={() => {
    if ($settingsOpen) {
      reseter();
      settingsOpen.set(false);
    } else {
      reseter();
      settingsOpen.set(true);
    }
  }}
>
  <Settings />
  <span class="text-xs">{language.settings}</span>
</button>
<button
  class="flex items-center justify-center py-2 flex-col gap-1 w-full"
  class:text-textcolor2={!(
    $selectedCharID >= 0
  )}
  onclick={() => {
    reseter();
    openGrid();

  }}
>
  <User2Icon />
  <span class="text-xs">{language.character}</span>
</button>
<button
  class="flex items-center justify-center py-2 flex-col gap-1 w-full"
  class:text-textcolor2={!(
    $selectedCharID < 0 &&
    $PlaygroundStore !== 0
  )}
  onclick={async () => {
    reseter();
    if (!await clearCharacterSelection()) return
    PlaygroundStore.set(1)
  }}
>
  <ShellIcon />
  <span class="text-xs">{language.playground.playground}</span>
</button>
<SidebarAppControls presentation="column" />
<SyncStatusButton variant="menu" />
</div>
{:else}
<div
  class="character-strip h-full flex-col items-center bg-bgcolor text-textcolor shadow-lg relative rs-sidebar"
  style:--strip-width={stripWidth}
  onanimationend={finishClosing}
  class:editMode
  class:risu-sub-sidebar={$sideBarClosing}
  class:risu-sub-sidebar-close={$sideBarClosing}
  class:hidden={hidden || showDetail || wideChatList}
  class:flex={!hidden && !showDetail && !wideChatList}
>
  {#snippet menuButtons()}
    <div class="flex shrink-0 gap-2 mt-2 text-white" class:mb-2={DBState.db.hamburgerButtonBottom}>
      <button class="menu-toggle risu-sidebar-menu flex h-8 w-14 cursor-pointer items-center justify-center rounded-md bg-textcolor2 transition-colors hover:bg-blue-500"
        aria-label={language.menu} aria-expanded={menuMode === 1} onclick={() => {menuMode = 1 - menuMode}}>
        <ListIcon />
      </button>
      {#if compact && !$settingsOpen && DBState.db.characters[$selectedCharID]}
        {@const chat = { icon: MessageSquare, label: language.chatList }}
        {@const current = DBState.db.characters[$selectedCharID].chaId === '§playground' ? chat
          : QuickSettings.open ? { icon: Settings, label: language.hotkeyDesc.quickSettings }
          : devTool ? { icon: WrenchIcon, label: language.tools }
          : $botMakerMode ? { icon: User2Icon, label: language.character } : chat}
        <button class="risu-sidebar-menu flex h-8 w-14 cursor-pointer items-center justify-center rounded-md bg-textcolor2 transition-colors hover:bg-blue-500"
          aria-label={current.label} title={current.label} onclick={() => {detail = true}}>
          <current.icon size={20} />
        </button>
      {/if}
    </div>
  {/snippet}
  {#snippet menuPopup(bottom: boolean)}
  <div class="w-full relative text-white border-selected {bottom ? 'border-t' : 'mt-2 border-b'}">
    {#if menuMode === 1}
    <div class="menu-popup risu-sidebar-popout absolute w-20 max-h-[calc(100dvh-3rem)] overflow-y-auto flex border-selected bg-bgcolor flex-col items-center py-2 z-20 {bottom ? 'bottom-full border-t rounded-t-md' : 'border-b rounded-b-md'}"
      class:border-x={columns > 1} class:shadow-lg={columns > 1}>
        <BarIcon
        onClick={() => {
          if ($settingsOpen) {
            reseter();
            settingsOpen.set(false);
          } else {
            reseter();
            settingsOpen.set(true);
          }
        }}><Settings /></BarIcon
      >
      <div class="mt-2"></div>
      <BarIcon
        onClick={async () => {
          reseter();
          if (!await clearCharacterSelection()) return
          PlaygroundStore.set(0)
          OpenRealmStore.set(false)
        }}><HomeIcon /></BarIcon>
      <div class="mt-2"></div>
      <BarIcon
        onClick={async () => {
          reseter()
          if($selectedCharID === -1 && $PlaygroundStore !== 0){
            PlaygroundStore.set(0)
            return
          }
          if (!await clearCharacterSelection()) return
          PlaygroundStore.set(1)
        }}
      ><ShellIcon /></BarIcon>
      {#each additionalHamburgerMenu as menu}
        <div class="mt-2"></div>
        <BarIcon
          onClick={() => {
            reseter();
            menu.callback();
          }}>
            <PluginDefinedIcon ico={menu} />
          </BarIcon
        >
      {/each}
      <div class="mt-2"></div>
      <BarIcon
        onClick={() => {
          reseter();
          openGrid();
        }}><LayoutGridIcon /></BarIcon
      >
      <SidebarAppControls presentation="dropdown" onActivate={() => { menuMode = 0 }} />
    </div>
    {/if}
  </div>
  {/snippet}
  {#if !DBState.db.hamburgerButtonBottom}
    {@render menuButtons()}
    {@render menuPopup(false)}
  {/if}
  {#snippet gap(item: sortType, edge: 'before' | 'after', parent?: string)}
    <div class="sidebar-gap h-4 min-h-4 w-14" data-sidebar-drop use:target={{item, parent, gap: edge}}></div>
  {/snippet}

  {#snippet cell(char: sortType, parent?: string, last = false)}
    <div class="sidebar-cell group relative flex items-center justify-center px-2"
      role="listitem"
      draggable="true"
      data-sidebar-drag-id={char.type === 'folder' ? `folder:${char.id}` : char.id}
      data-sidebar-drop
      use:target={{item: char, parent, last}}
    >
      <SidebarIndicator isActive={char.type === 'normal' && $selectedCharID === char.index && sideBarMode !== 1} />
      {#if char.type === 'normal'}
        <SidebarAvatar
          src={() => char.img ? getCharImage(char.img, "plain") : "/none.webp"}
          size="56" rounded={IconRounded} name={char.name} chaId={char.id}
          {imagePriority} imageReference={char.img}
          onClick={() => selectCharacter(char.index)}
        />
      {:else}
        {@const tile = editedTile?.id === char.id ? editedTile : char}
        <div class={folderManager.folderId === char.id ? 'rounded-md outline-2 outline-offset-2 outline-borderc' : undefined}>
          <SidebarAvatar {imagePriority} imageReference={tile.img} src="slot" size="56" rounded={IconRounded} bordered name={tile.name} color={tile.color} fill={folderFillImage(tile.appearance)} backgroundimg={() => tile.img ? getCharImage(tile.img, "plain") : ""}
            oncontextmenu={(e) => {
              e.preventDefault()
              const rect = e.currentTarget.getBoundingClientRect()
              const column = e.currentTarget.closest('.rs-sidebar')?.getBoundingClientRect()
              openFolderManager(char.id, { top: rect.top, right: column?.right ?? rect.right })
            }}
            onClick={() => {
              drag.cancel()
              openFolders = openFolders.includes(char.id) ? openFolders.filter(id => id !== char.id) : [...openFolders, char.id]
            }}>
            <FolderIconFace appearance={tile.appearance} round={IconRounded} open={openFolders.includes(char.id)} />
          </SidebarAvatar>
        </div>
      {/if}
    </div>
  {/snippet}

  {#snippet tail(item: sortType, count: number, parent?: string)}
    {#if count % columns}
      <div class="sidebar-empty" style:grid-column={`span ${columns - count % columns}`}
        data-sidebar-drop use:target={{item, parent, gap: 'tail'}}></div>
    {/if}
  {/snippet}

  <div class="flex grow w-full flex-col items-center overflow-x-hidden overflow-y-auto pr-0"
    bind:this={list} role="list" aria-label={language.risuNest.ui.characterList} use:surface>
    <div class="sidebar-grid" class:multiple={columns > 1} style:--columns={columns}>
      {#if charImages.length}
        {@render gap(charImages[0], 'before')}
      {/if}
      {#each charImages as char, ind (char.type + char.id)}
        {@render cell(char)}
        {#if ind === charImages.length - 1}
          {@render tail(char, charImages.length)}
        {/if}
        {#if (ind + 1) % columns === 0 || ind === charImages.length - 1}
          {@const start = ind - ind % columns}
          {@const row = charImages.slice(start, ind + 1)}
          {#each row as entry, col (entry.type + entry.id)}
            {#if entry.type === 'folder' && openFolders.includes(entry.id)}
              {@const tile = editedTile?.id === entry.id ? editedTile : entry}
              <div class="folder-grid p-1 mt-1 rounded-lg relative" style:--owner={`${(col + 0.5) * 100 / columns}%`}>
                <div class="folder-frame absolute top-0 left-1 border border-selected w-full h-full rounded-lg pointer-events-none {
                  tile.color === 'red' ? 'bg-red-700/20' :
                  tile.color === 'yellow' ? 'bg-yellow-700/20' :
                  tile.color === 'green' ? 'bg-green-700/20' :
                  tile.color === 'blue' ? 'bg-blue-700/20' :
                  tile.color === 'indigo' ? 'bg-indigo-700/20' :
                  tile.color === 'purple' ? 'bg-purple-700/20' :
                  tile.color === 'pink' ? 'bg-pink-700/20' :
                  'bg-darkbg/20'
                }" style:background-color={tile.appearance.stops ? 'transparent' : undefined} style:background-image={folderFrameImage(tile.appearance)}></div>
                {#if row.some(item => item.type === 'folder' && item.id !== entry.id && openFolders.includes(item.id))}
                  <div class="relative col-span-full truncate px-2 text-xs" title={tile.name}>{tile.name}</div>
                {/if}
                {#if entry.folder.length}
                  {@render gap(entry.folder[0], 'before', entry.id)}
                  {#each entry.folder as child, index (child.id)}
                    {@render cell(child, entry.id, index === entry.folder.length - 1)}
                    {#if index === entry.folder.length - 1}
                      {@render tail(child, entry.folder.length, entry.id)}
                    {/if}
                    {#if (index + 1) % columns === 0 || index === entry.folder.length - 1}
                      {@render gap(child, 'after', entry.id)}
                    {/if}
                  {/each}
                {/if}
              </div>
            {/if}
          {/each}
          {@render gap(char, 'after')}
        {/if}
      {/each}
    </div>
    <div class="risu-sidebar-add flex flex-col items-center gap-2 px-2" class:risu-round-icons={IconRounded}>
      <BaseRoundedButton
        onClick={addFromSidebar}
        ><svg viewBox="0 0 24 24" width="1.2em" height="1.2em"
          ><path
            fill="none"
            stroke="currentColor"
            stroke-linecap="round"
            stroke-linejoin="round"
            stroke-width="2"
            d="M12 6v6m0 0v6m0-6h6m-6 0H6"
          /></svg
        ></BaseRoundedButton
      >
    </div>
  </div>
  <SyncStatusButton variant="slot" />
  {#if DBState.db.hamburgerButtonBottom}
    {@render menuPopup(true)}
    {@render menuButtons()}
  {/if}
</div>
{/if}
<div
  class="setting-area h-full flex-col overflow-y-auto overflow-x-hidden bg-darkbg py-6 text-textcolor max-h-full"
  class:risu-sidebar={!$sideBarClosing}
  class:w-96={$sideBarSize === 0}
  class:w-110={$sideBarSize === 1}
  class:w-124={$sideBarSize === 2}
  class:w-138={$sideBarSize === 3}
  class:risu-sidebar-close={$sideBarClosing}
  class:min-w-96={!$DynamicGUI && $sideBarSize === 0}
  class:min-w-110={!$DynamicGUI && $sideBarSize === 1}
  class:min-w-124={!$DynamicGUI && $sideBarSize === 2}
  class:min-w-138={!$DynamicGUI && $sideBarSize === 3}
  class:px-2={$DynamicGUI}
  class:px-4={!$DynamicGUI}
  class:dynamic-sidebar={$DynamicGUI}
  class:hidden={hidden || (compact && !detail)}
  class:flex={!hidden && (!compact || detail)}
  style:width={wideWidth}
  style:--sidebar-size={wideWidth}
  onanimationend={finishClosing}
  use:backNavigationLayer={{ enabled: (showDetail || wideChatList) && $sideBarStore && !hidden, close: backToCharacterList, leaveEscape: () => true }}
>
  {#if showDetail || wideChatList}
    <div class="sticky -top-6 z-10 -mt-6 mb-6 flex min-h-11 w-full items-center justify-between border-b border-selected bg-darkbg">
      <button class="flex min-h-11 items-center gap-1" onclick={backToCharacterList}>
        <ChevronLeft size={18} />{language.risuNest.ui.characterList}
      </button>
      <button class="flex size-11 items-center justify-center" aria-label={language.close} onclick={() => {$sideBarClosing = true}}>
        <X size={18} />
      </button>
    </div>
  {/if}
  {#if sideBarMode === 0}
    {#if $selectedCharID < 0 || $settingsOpen || !DBState.db.characters[$selectedCharID]}
      <div>
        <h1 class="text-xl">{language.editorText.welcome}</h1>
        <span class="text-xs text-textcolor2">{language.editorText.selectBot}</span>
      </div>
    {:else if DBState.db.characters[$selectedCharID]?.chaId === '§playground'}
      <SideChatList bind:chara={DBState.db.characters[$selectedCharID]} />
    {:else}
      <div class="risu-sidebar-tabs w-full h-8 min-h-8 border-l border-b border-r border-selected relative bottom-6 rounded-b-md flex">
        <button onclick={() => {
          devTool = false
          botMakerMode.set(false)
        }} class="grow border-r border-r-selected rounded-bl-md" class:text-textcolor2={$botMakerMode || devTool}>{language.Chat}</button>
        <button onclick={() => {
          devTool = false
          botMakerMode.set(true)
        }} class="grow rounded-br-md" class:text-textcolor2={!$botMakerMode || devTool}>{language.character}</button>
        {#if DBState.db.enableDevTools}
          <button onclick={() => {
            devTool = true
          }} class="border-l border-l-selected rounded-br-md px-1" class:text-textcolor2={!devTool}>
            <WrenchIcon size={18} />
          </button>
        {/if}
      </div>
      {#if QuickSettings.open}
        <QuickSettingsGui />
      {:else if devTool}
        <DevTool />
      {:else if $botMakerMode}
        <SelectedConversationEditor active={!hidden}>
          <CharConfig />
        </SelectedConversationEditor>
      {:else}
        <SideChatList bind:chara={DBState.db.characters[$selectedCharID]} />
      {/if}
    {/if}
  {/if}
</div>

{#if $DynamicGUI}
    <div role="button" tabindex="0" class="grow h-full min-w-12" class:hidden={hidden} onclick={() => {
      if($sideBarClosing){
        return
      }
      $sideBarClosing = true;
    }}
      onkeydown={(e)=>{
        if(e.key === 'Enter'){
            e.currentTarget.click()
        }
      }}
      class:sidebar-dark-animation={!$sideBarClosing}
      class:sidebar-dark-close-animation={$sideBarClosing}>

    </div>

{/if}

<style>
  .editMode {
    min-width: 6rem;
  }
  .sidebar-grid:not(.multiple) {
    display: contents;
  }
  .folder-grid {
    display: flex;
    flex-direction: column;
    align-items: center;
  }
  .sidebar-gap {
    grid-column: 1 / -1;
    position: relative;
  }
  .multiple, .multiple .folder-grid {
    display: grid;
    grid-template-columns: repeat(var(--columns), minmax(0, 1fr));
    align-items: stretch;
    flex: none;
    width: 100%;
  }
  .multiple {
    padding: 0 4px;
  }
  .multiple .folder-grid {
    grid-column: 1 / -1;
    margin-top: 10px;
    padding-inline: 0;
  }
  .multiple .folder-frame {
    left: 0;
  }
  .multiple .folder-frame::before {
    content: '';
    position: absolute;
    left: var(--owner);
    top: -8px;
    width: 14px;
    height: 8px;
    transform: translateX(-50%);
    background: var(--risu-theme-selected);
    clip-path: polygon(50% 0, 100% 100%, 0 100%);
  }
  .multiple .folder-grid + .folder-grid .folder-frame::before {
    content: none;
  }
  .multiple .sidebar-gap {
    width: 100%;
  }
  .multiple .sidebar-cell {
    padding-inline: 0;
    min-height: 56px;
  }
  .multiple .sidebar-cell > :global(:first-child) {
    left: 0;
    width: 4px;
  }
  .multiple .sidebar-empty {
    position: relative;
  }
  .multiple :global(.sidebar-before)::after,
  .multiple :global(.sidebar-after)::after,
  .multiple :global(.sidebar-tail)::after {
    content: '';
    position: absolute;
    inset-block: -2px;
    left: -2px;
    width: 4px;
    border-radius: 2px;
    background: var(--risu-theme-borderc);
    pointer-events: none;
    z-index: 1;
  }
  .multiple :global(.sidebar-after)::after {
    left: auto;
    right: -2px;
  }
  .character-strip {
    width: var(--strip-width);
    min-width: var(--strip-width);
  }
  .character-strip .menu-popup {
    left: 50%;
    transform: translateX(-50%);
  }
  :global(.risu-sidebar-drop-gap) {
    width: 4.5rem;
    background-color: var(--risu-theme-borderc);
  }
  :global(.risu-sidebar-drop-target .sidebar-avatar) {
    outline: 2px solid var(--risu-theme-borderc);
    outline-offset: 2px;
  }
  /* A held or dragged avatar shows it in its own shape, not as a box around the row. */
  [data-sidebar-drag-id]:global(.risu-sort-held),
  [data-sidebar-drag-id]:global(.risu-drag-source) {
    background-color: transparent;
    outline: none;
    opacity: 1;
  }
  [data-sidebar-drag-id]:global(.risu-drag-source) > :global(*) {
    opacity: 1;
  }
  [data-sidebar-drag-id]:global(.risu-sort-held) :global(.sidebar-avatar) {
    box-shadow: 0 0 0 1px var(--risu-theme-borderc);
  }
  /* While its card follows the finger, the avatar stays behind dimmed. */
  [data-sidebar-drag-id]:global(.risu-drag-source) :global(.sidebar-avatar) {
    opacity: 0.45;
  }
  /* The card keeps the avatar's shape. */
  :global(body > .risu-drag-card.avatar) {
    background-color: transparent;
    outline: none;
    box-shadow: none;
    filter: drop-shadow(0 6px 12px rgb(0 0 0 / 0.35));
  }
  @keyframes sidebar-transition {
    from {
      width: 0rem;
    }
    to {
      width: var(--sidebar-size);
    }
  }
  @keyframes sidebar-transition-close {
    from {
      width: var(--sidebar-size);
      right:0rem;
    }
    to {
      width: 0rem;
      right: 10rem;
    }
  }
  @keyframes sidebar-transition-non-dynamic {
    from {
      width: 0rem;
      min-width: 0rem;
      margin-inline: 0;
    }
    to {
      width: var(--sidebar-size);
      min-width: var(--sidebar-size);
    }
  }
  @keyframes sidebar-transition-close-non-dynamic {
    from {
      width: var(--sidebar-size);
      min-width: var(--sidebar-size);
      right:0rem;
    }
    to {
      width: 0rem;
      min-width: 0rem;
      margin-inline: 0;
      right:3rem;
    }
  }
  @keyframes sub-sidebar-transition {
    from {
      width: 0rem;
      min-width: 0rem;
    }
    to {
      width: var(--strip-width, 5rem);
      min-width: var(--strip-width, 5rem);
    }
  }
  @keyframes sub-sidebar-transition-close {
    from {
      width: var(--strip-width, 5rem);
      min-width: var(--strip-width, 5rem);
      max-width: var(--strip-width, 5rem);
      right:0rem;

    }
    to {
      width: 0rem;
      min-width: 0rem;
      max-width: 0rem;
      margin-inline: 0;
      right: 10rem;
    }
  }
  @keyframes sidebar-dark-animation{
    from {
      background-color: rgba(0,0,0,0) !important;
    }
    to {
      background-color: rgba(0,0,0,0.5) !important;
    }
  }
  @keyframes sidebar-dark-closing-animation{
    from {
      background-color: rgba(0,0,0,0.5) !important;
    }
    to {
      background-color: rgba(0,0,0,0) !important;
    }
  }

  .risu-sidebar:not(.dynamic-sidebar) {
    animation-name: sidebar-transition-non-dynamic;
    animation-duration: var(--risu-animation-speed);
  }
  .risu-sidebar-close:not(.dynamic-sidebar) {
    animation-name: sidebar-transition-close-non-dynamic;
    animation-duration: var(--risu-animation-speed);
    position: relative;
  }
  .risu-sidebar.dynamic-sidebar {
    animation-name: sidebar-transition;
    animation-duration: var(--risu-animation-speed);
  }
  .risu-sidebar-close.dynamic-sidebar {
    animation-name: sidebar-transition-close;
    animation-duration: var(--risu-animation-speed);
    position: relative;
    right: 3rem;
  }


  .risu-sub-sidebar {
    animation-name: sub-sidebar-transition;
    animation-duration: var(--risu-animation-speed);
  }
  .risu-sub-sidebar-close {
    animation-name: sub-sidebar-transition-close;
    animation-duration: var(--risu-animation-speed);
    position: relative;
  }
  .sidebar-dark-animation{
    animation-name: sidebar-dark-transition;
    animation-duration: var(--risu-animation-speed);
    background-color: rgba(0,0,0,0.5)
  }
  .sidebar-dark-close-animation{
    animation-name: sidebar-dark-closing-transition;
    animation-duration: var(--risu-animation-speed);
    background-color: rgba(0,0,0,0)
  }
</style>
