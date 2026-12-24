/** True when a further `data:` line cannot belong to this data: it is whole JSON, `[DONE]` or no JSON at all. */
function isWholeData(data:string):boolean {
    const trimmed = data.trim()
    if(trimmed === '[DONE]' || !/^[{[]/.test(trimmed)){
        return true
    }
    if(!/[}\]]$/.test(trimmed)){
        return false
    }
    try{
        JSON.parse(trimmed)
        return true
    }
    catch{
        return false
    }
}

/**
 * Reads the data of each event from the decoded text of an event stream, keeping an unfinished event for the next call.
 * An event ends at a blank line. Some servers put only one newline between events,
 * so whole data also ends when another `data:` line follows.
 */
export function createEventDataReader():(text:string, final?:boolean) => string[] {
    let line = ''
    let endedWithCR = false
    let dataLines:string[] = []

    return (text, final = false) => {
        const events:string[] = []
        const endEvent = () => {
            if(dataLines.length > 0){
                events.push(dataLines.join('\n'))
                dataLines = []
            }
        }
        const readLine = (completeLine:string) => {
            if(completeLine === ''){
                endEvent()
            }
            else if(completeLine.startsWith('data:')){
                if(dataLines.length > 0 && isWholeData(dataLines.join('\n'))){
                    endEvent()
                }
                dataLines.push(completeLine.replace(/^data:\s?/, ''))
            }
        }

        if(text){
            // The newline of a CRLF pair split between two chunks
            const rest = endedWithCR && text.startsWith('\n') ? text.slice(1) : text
            endedWithCR = text.endsWith('\r')
            const lines = rest.split(/\r\n|\r|\n/)
            lines[0] = line + lines[0]
            line = lines.pop() ?? ''
            lines.forEach(readLine)
        }
        if(final){
            readLine(line)
            line = ''
            endEvent()
        }
        return events
    }
}
