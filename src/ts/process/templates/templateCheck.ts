import type { Language } from 'src/lang'
import type { Database } from 'src/ts/storage/database.svelte'

export function templateCheck(db:Database, language: Language){

    const temp = db.promptTemplate
    if(!temp){
        return []
    }

    let mainPrompts = 0
    let notePrompts = 0
    let endRanges:number[] = []
    let startRanges:number[] = []
    let hasDescription = false
    let hasLorebook = false
    let reachEnd = false

    for(let i=0;i<temp.length;i++){
        const c = temp[i]
        if(c.type === 'jailbreak' || c.type === 'plain'){
            if(c.type2 === 'globalNote'){
                notePrompts++
            }
            if(c.type2 === 'main'){
                mainPrompts++
            }
        }
        else if(c.type === 'chat'){
            if(c.rangeStart !== -1000){
                if(c.rangeStart !== 0){
                    startRanges.push(c.rangeStart)
                }
                if(c.rangeEnd !== 'end'){
                    endRanges.push(c.rangeEnd)
                }
                else{
                    reachEnd = true
                }
            }
        }
        else if(c.type === 'description'){
            hasDescription = true
        }
        else if(c.type === 'lorebook'){
            hasLorebook = true
        }
    }

    const warnings:string[] = []
    const messages = language.editorOptions

    let unresolvedRanges = startRanges.filter(x => !endRanges.includes(x)).concat(endRanges.filter(x => !startRanges.includes(x)))

    if(mainPrompts === 0){
        warnings.push(messages.missingEntry.replace('{0}', language.mainPrompt))
    }
    if(mainPrompts > 1){
        warnings.push(messages.multipleEntries.replace('{0}', language.mainPrompt))
    }
    if(notePrompts === 0){
        warnings.push(messages.missingEntry.replace('{0}', language.globalNote))
    }
    if(notePrompts > 1){
        warnings.push(messages.multipleEntries.replace('{0}', language.globalNote))
    }
    if(!hasDescription){
        warnings.push(messages.missingEntry.replace('{0}', language.formating.description))
    }
    if(!hasLorebook){
        warnings.push(messages.missingEntry.replace('{0}', language.formating.lorebook))
    }
    if(!reachEnd){
        warnings.push(messages.missingChatEnd.replace('{0}', language.untilChatEnd))
    }

    if(unresolvedRanges.length > 0){
        warnings.push(messages.unmatchedRanges.replace('{0}', unresolvedRanges.join(', ')))
    }

    return warnings

}