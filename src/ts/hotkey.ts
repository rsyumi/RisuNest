import { get } from "svelte/store"
import { isAppLockInputBlocked } from "./appLock/input"
import { alertMd, alertSelect, alertToast, alertWait, doingAlert, alertRequestLogs } from "./alert"
import { changeToPreset as changeToPreset2, getDatabase  } from "./storage/database.svelte"
import { alertStore, DBState, loadoutModalStore, MobileGUIStack, MobileSideBar, openPersonaList, openPresetList, OpenRealmStore, PlaygroundStore, QuickSettings, SafeModeStore, selectedCharID, settingsOpen } from "./stores.svelte"
import { language } from "src/lang"
import { updateTextThemeAndCSS } from "./gui/colorscheme"
import { defaultHotkeys } from "./defaulthotkeys"
import { doingChat, previewBody, sendChat } from "./process/index.svelte"
import { RISU_SIDEBAR_DRAG_TYPE } from "./dragTypes"
import { changeChar } from "./characters"
import { deactivateActiveWorkingSet } from "./storage/persistentDataRuntime.svelte"
import { trackClosing } from "./ui/navigationActivity"

import { isCompositionKey, shortcutModifier } from './hotkeyModifier'
import { isPlaygroundCharacter } from './playgroundCharacter'

// Previous and next character move through the characters the character list shows.
function listedCharactersByName(characters: { name: string, chaId?: string, trashTime?: number }[]) {
    return characters.flatMap((v, i) => {
        return isPlaygroundCharacter(v) || v.trashTime ? [] : [{name: v.name, i}]
    }).sort((a, b) => a.name.localeCompare(b.name))
}

function consumeHotkey(ev: KeyboardEvent) {
    ev.preventDefault()
    ev.stopPropagation()
}

export function initHotkey(){
    document.addEventListener('keydown', async (ev) => {
        if (isCompositionKey(ev)) return
        if (
            !shortcutModifier(ev) &&
            !ev.altKey &&
            !ev.shiftKey &&
            isTypingTarget(document.activeElement)
        ) {
            return
        }


        const database = getDatabase()

        const hotKeys = database?.hotkeys ?? defaultHotkeys

        let hotkeyRan = false
        for(const hotkey of hotKeys){
            let hotKeyRanThisTime = true

            if(!hotkeyMatches(hotkey, ev)){
                continue
            }
            switch(hotkey.action){
                case 'reroll':{
                    clickQuery('.button-icon-reroll')
                    break
                }
                case 'unreroll':{
                    clickQuery('.button-icon-unreroll')
                    break
                }
                case 'translate':{
                    clickQuery('.button-icon-translate')
                    break
                }
                case 'remove':{
                    clickQuery('.button-icon-remove')
                    break
                }
                case 'edit':{
                    clickQuery('.button-icon-edit')
                    setTimeout(() => {
                        focusQuery('.message-edit-area')
                    }, 100)
                    break
                }
                case 'copy':{
                    clickQuery('.button-icon-copy')
                    break
                }
                case 'focusInput':{
                    focusQuery('.text-input-area')
                    break
                }
                case 'send':{
                    clickQuery('.button-icon-send')
                    break
                }
                case 'settings':{
                    settingsOpen.set(!get(settingsOpen))
                    break
                }
                case 'home':{
                    consumeHotkey(ev)
                    try {
                        if (await trackClosing(deactivateActiveWorkingSet())) selectedCharID.set(-1)
                    } catch {
                        // Keep the current selection when persistence cannot settle safely.
                    }
                    return
                }
                case 'presets':{
                    openPresetList.set(!get(openPresetList))
                    break
                }
                case 'persona':{
                    openPersonaList.set(!get(openPersonaList))
                    break
                }
                case 'toggleCSS':{
                    SafeModeStore.set(!get(SafeModeStore))
                    updateTextThemeAndCSS()
                    break
                }
                case 'prevChar':{
                    const sorted = listedCharactersByName(database.characters)
                    const currentIndex = sorted.findIndex(v => v.i === get(selectedCharID))
                    if(currentIndex <= 0){
                        return
                    }
                    consumeHotkey(ev)
                    if(!await changeChar(sorted[currentIndex - 1].i)) return
                    PlaygroundStore.set(0)
                    OpenRealmStore.set(false)
                    return
                }
                case 'nextChar':{
                    const sorted = listedCharactersByName(database.characters)
                    const selected = get(selectedCharID)
                    const currentIndex = sorted.findIndex(v => v.i === selected)
                    // With no character open, next opens the first listed character.
                    if((currentIndex < 0 && selected !== -1) || currentIndex >= sorted.length - 1){
                        return
                    }
                    consumeHotkey(ev)
                    if(!await changeChar(sorted[currentIndex + 1].i)) return
                    PlaygroundStore.set(0)
                    OpenRealmStore.set(false)
                    return
                }
                case 'quickMenu':{
                    quickMenu()
                    break
                }
                case 'previewRequest':{
                    if(get(doingChat) && get(selectedCharID) !== -1){
                        return false
                    }
                    alertWait("Loading...")
                    ev.preventDefault()
                    ev.stopPropagation()
                    await sendChat({
                        previewPrompt: true
                    })

                    let md = ''
                    md += '### Prompt\n'
                    md += '```json\n' + JSON.stringify(JSON.parse(previewBody), null, 2).replaceAll('```', '\\`\\`\\`') + '\n```\n'
                    doingChat.set(false)
                    alertMd(md)
                    return
                }
                case 'toggleLog':{
                    alertRequestLogs()
                    break
                }
                case 'quickSettings':{
                    QuickSettings.open = !QuickSettings.open
                    QuickSettings.index = 0
                    break
                }
                case 'scrollToActiveChar':{
                    if(database.enableScrollToActiveChar !== false){
                        window.dispatchEvent(new CustomEvent('scrollToActiveCharacter'))
                    }
                    break
                }
                case 'loadout':{
                    loadoutModalStore.open = !loadoutModalStore.open
                    break
                }
                default:{
                    hotKeyRanThisTime = false
                }
            }

            if(hotKeyRanThisTime){
                hotkeyRan = true
                break
            }
        }

        if(hotkeyRan){
            consumeHotkey(ev)
            return
        }


        if (shortcutModifier(ev)) {
            if (/^[1-9]$/.test(ev.key)) {
                ev.preventDefault()
                ev.stopPropagation()
                await changeToPreset(Number(ev.key) - 1)
            }
        }
        if(ev.key === 'Escape'){
            if(doingAlert()){
                if(alertStore.dialogVisible()){
                    alertStore.set({ type: 'none', msg: '' })
                    if(!alertStore.hasDialogs()){
                        alertToast('Alert Closed')
                    }
                }
            }
            else if(get(settingsOpen)){
                settingsOpen.set(false)
            }
            ev.preventDefault()
        }
        if(ev.key === 'Enter' && !ev.repeat){
            const alertType = get(alertStore).type 
            if(alertType === 'ask' || alertType === 'normal' || alertType === 'error'){
                alertStore.set({
                    type: 'none',
                    msg: 'yes'
                })
            }
        }
    })


    let touchs = 0
    let touchStartTime = 0
    //check for triple touch
    document.addEventListener('touchstart', (ev) => {
        if (isAppLockInputBlocked()) { touchs = 0; return }
        touchs++
        if(touchs > 2){
            if(Date.now() - touchStartTime > 300){
                return
            }
            touchs = 0
            if(doingAlert()){
                return
            }
            quickMenu()
        }
        if(touchs === 1){
            touchStartTime = Date.now()
        }
    })
    document.addEventListener('touchend', (ev) => {
        touchs = 0
    })
    
    let lastScrollTime = 0
    const SCROLL_COOLDOWN = 500
    
    document.addEventListener('dragover', (ev) => {
        if (shortcutModifier(ev) && !ev.shiftKey && !ev.altKey) {
            const types = ev.dataTransfer?.types || []
            const isCharacterDrag = types.includes(RISU_SIDEBAR_DRAG_TYPE)
            
            if (isCharacterDrag) {
                const db = getDatabase()
                if(db.enableScrollToActiveChar !== false){
                    const now = Date.now()
                    if (now - lastScrollTime > SCROLL_COOLDOWN) {
                        lastScrollTime = now
                        window.dispatchEvent(new CustomEvent('scrollToActiveCharacter'))
                    }
                }
            }
        }
    }, true)
}

async function quickMenu(){
    const selStr = await alertSelect([
        language.presets,
        language.persona,
        language.hotkeyDesc.loadout,
        language.cancel
    ])
    const sel = parseInt(selStr)
    if(sel === 0){
        openPresetList.set(!get(openPresetList))
    }
    if(sel === 1){
        openPersonaList.set(!get(openPersonaList))
    }
    if(sel === 2){
        loadoutModalStore.open = !(loadoutModalStore.open)
    }
}

export function hotkeyMatches(hotkey: typeof DBState.db.hotkeys[number], ev: KeyboardEvent): boolean {
    if(!hotkey || isCompositionKey(ev)){
        return false
    }
    
    hotkey.ctrl = hotkey.ctrl ?? false
    hotkey.alt = hotkey.alt ?? false
    hotkey.shift = hotkey.shift ?? false

    if (hotkey.ctrl !== shortcutModifier(ev)) return false
    if(hotkey.alt !== ev.altKey) return false
    if(hotkey.shift !== ev.shiftKey) return false
    if(hotkey.key.toLowerCase() !== ev.key.toLowerCase()) return false
    if(!hotkey.ctrl && !hotkey.alt && !hotkey.shift){
        return !isTypingTarget(document.activeElement)
    }
    return true
}

/**
 * Whether `el` accepts text input.
 */
function isTypingTarget(el: Element | null): boolean {
    if(!el){
        return false
    }
    if(['INPUT', 'TEXTAREA'].includes(el.tagName)){
        return true
    }
    // The nearest explicit contenteditable state decides; an empty value means editable.
    for(let node: Element | null = el; node; node = node.parentElement){
        const state = node.getAttribute('contenteditable')?.toLowerCase()
        if(state === '' || state === 'true' || state === 'plaintext-only'){
            return true
        }
        if(state === 'false'){
            break
        }
    }
    return 'editContext' in el && el.editContext != null
}

function clickQuery(query:string){
    let ele = document.querySelector(query) as HTMLElement
    console.log(ele)
    if(ele){
        ele.click()
    }
}

function focusQuery(query:string){
    let ele = document.querySelector(query) as HTMLElement
    if(ele){
        ele.focus()
    }
}



// Whether a horizontally scrollable element under the touch can still scroll with a finger moving right or left.
function horizontalScrollRoom(target: Element | null) {
    const room = { right: false, left: false }
    for(let ele = target; ele && !(room.right && room.left); ele = ele.parentElement){
        const range = ele.scrollWidth - ele.clientWidth
        if(range <= 1) continue
        const style = getComputedStyle(ele)
        if(!['auto', 'scroll', 'overlay'].includes(style.overflowX)) continue
        // Right-to-left content starts at scrollLeft 0 and scrolls into negative values.
        const start = style.direction === 'rtl' ? -range : 0
        if(ele.scrollLeft > start + 1) room.right = true
        if(ele.scrollLeft < start + range - 1) room.left = true
    }
    return room
}

export function initMobileGesture(){
    let pressingPointers = new Map<number, {x:number, y:number, scrollRoom: {right:boolean, left:boolean}}>()
    const heldRows = document.getElementsByClassName('risu-sort-held')
    const chosenRows = document.getElementsByClassName('sortable-chosen')

    document.addEventListener('touchstart', (ev) => {
        if (isAppLockInputBlocked()) { pressingPointers.clear(); return }
        for(const touch of ev.changedTouches){
            const ele = touch.target instanceof Element ? touch.target : null
            if (ele?.closest('button, input, select, textarea, a, label, [role="button"], [role="slider"], [contenteditable]:not([contenteditable="false"])')) {
                pressingPointers.delete(touch.identifier)
                continue
            }
            pressingPointers.set(touch.identifier, {x: touch.clientX, y: touch.clientY, scrollRoom: horizontalScrollRoom(ele)})
        }
    }, {
        passive: true
    })
    // A list row held under the finger is being dragged, so the touches of that gesture do not switch screens.
    document.addEventListener('touchmove', () => {
        if (pressingPointers.size > 0 && (heldRows.length > 0 || chosenRows.length > 0)) pressingPointers.clear()
    }, { passive: true, capture: true })
    document.addEventListener('touchend', (ev) => {
        if (isAppLockInputBlocked()) { pressingPointers.clear(); return }
        const selection = document.getSelection()
        const selecting = !!selection && !selection.isCollapsed
        for(const touch of ev.changedTouches){
            const d = pressingPointers.get(touch.identifier)
            pressingPointers.delete(touch.identifier)
            if (!d || selecting) continue
            const moveX = touch.clientX - d.x
            const moveY = touch.clientY - d.y
            if (moveX > 0 ? d.scrollRoom.right : d.scrollRoom.left) continue

            if(moveX > 50 && Math.abs(moveY) < Math.abs(moveX)){
                if(get(selectedCharID) === -1){
                    if(get(MobileGUIStack) > 0){
                        MobileGUIStack.update(v => v - 1)
                    }
                }
                else{
                    if(get(MobileSideBar) > 0){
                        MobileSideBar.update(v => v - 1)
                    }
                }
            }
            else if(moveX < -50 && Math.abs(moveY) < Math.abs(moveX)){
                if(get(selectedCharID) === -1){
                    if(get(MobileGUIStack) < 2){
                        MobileGUIStack.update(v => v + 1)
                    }
                }
                else{
                    if(get(MobileSideBar) < 3){
                        MobileSideBar.update(v => v + 1)
                    }
                }
            }
        }
    }, {
        passive: true
    })
    document.addEventListener('touchcancel', (ev) => {
        for (const touch of ev.changedTouches) pressingPointers.delete(touch.identifier)
    }, { passive: true })
}

async function changeToPreset(num:number){
    if(!doingAlert()){
        let db = getDatabase()
        let pres = db.botPresets
        if(pres.length > num){
            await changeToPreset2(num)
            alertToast(`Changed to Preset: ${pres[num].name}`)
        }
    }
}
