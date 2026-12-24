import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { createHash } from 'node:crypto'
import binaryen from 'binaryen'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const input = await readFile(path.join(root, 'node_modules/wasmoon/dist/glue.wasm'))
if (createHash('sha256').update(input).digest('hex') !== '95f3f19ddb740125883bc41d5ec670cd0828e7b58c8bdad385323cbff497b55c') {
    throw new Error('Unexpected Wasmoon WASM. Install the pinned lockfile before building.')
}
const features = binaryen.Features.MutableGlobals | binaryen.Features.SignExt | binaryen.Features.BulkMemory | binaryen.Features.BulkMemoryOpt
const instrumented = binaryen.readBinary(input)
instrumented.setFeatures(features)
instrumented.runPasses(['asyncify'])
const module = binaryen.parseText(keepStateInLocals(instrumented.emitText()))
module.setFeatures(features)
instrumented.dispose()
binaryen.setOptimizeLevel(3)
binaryen.setShrinkLevel(0)
module.optimize()
if (!module.validate()) throw new Error('Invalid Lua Worker WASM')
const output = path.join(root, 'src/ts/process/lua/worker.wasm')
const bytes = Buffer.from(module.emitBinary())
if (process.argv.includes('--check')) {
    if (!bytes.equals(await readFile(output))) throw new Error('Lua Worker WASM is stale; run pnpm lua:build-worker')
} else {
    await mkdir(path.dirname(output), { recursive: true })
    await writeFile(output, bytes)
}
module.dispose()
console.log(JSON.stringify({ bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }))

// Asyncify reads its state global about four times per call. The optimizing compiler of some WebKit
// versions takes gigabytes over that many reads in the interpreter loop. The state changes only inside a
// call, so each function reads it on entry and after its calls, and uses a local everywhere else.
function keepStateInLocals(text) {
    const read = '(global.get $__asyncify_state)', values = ['i32', 'i64', 'f32', 'f64']
    const results = new Map([...text.matchAll(/^ \((?:import .*\()?(type|func) ([^\s()]+)(.*)/gm)]
        .map(([, kind, name, signature]) => [kind + name, /\(result (\w+)\)/.exec(signature)?.[1]]))
    return text.split(/\n(?= \((?:func|export) )/).map(part => {
        if (!part.startsWith(' (func ') || !part.includes(read) || part.startsWith(' (func $asyncify_')) return part
        if (part.includes('(global.set $__asyncify_state')) throw new Error(`State set outside a call in ${part.split('\n', 1)[0]}`)
        const frames = [{ text: '' }]
        for (const token of part.replaceAll(read, '(local.get $state)').match(/[()]|[^()]+/g)) {
            if (token === '(') {
                frames.push({ text: token })
                continue
            }
            const frame = frames.at(-1)
            if (token !== ')') {
                frame.head ??= token.trim().split(/\s+/)
                frame.text += token
                continue
            }
            const parent = frames.at(-2)
            if (!parent) { // The module's own closing bracket
                frame.text += token
                continue
            }
            frames.pop()
            const [kind, name] = frame.head
            let expression = frame.text + token
            if (kind === 'type') parent.type = name
            if (kind === 'call' || kind === 'call_indirect') {
                const callee = kind === 'call' ? 'func' + name : 'type' + frame.type
                if (!results.has(callee)) throw new Error(`Unknown callee ${callee}`)
                const result = results.get(callee), refresh = `(local.set $state ${read})`
                expression = result
                    ? `(block (result ${result}) (local.set $${result} ${expression}) ${refresh} (local.get $${result}))`
                    : `(block ${expression} ${refresh})`
            }
            if (parent.head?.[0] === 'func' && !parent.hasBody && !['type', 'param', 'result', 'local'].includes(kind)) {
                parent.hasBody = true
                parent.text += `(local $state i32) ${values.map(type => `(local $${type} ${type})`).join(' ')} (local.set $state ${read}) `
            }
            parent.text += expression
        }
        return frames[0].text
    }).join('\n')
}
