import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises'
import { randomBytes, createHash } from 'node:crypto'
import { createServer } from 'node:net'
import { promisify } from 'node:util'
import path from 'node:path'
import { cutDeviceNetwork } from '../../scripts/phase3AndroidSmoke.mjs'
import { REALM_BLOCKED_URL_PATTERNS } from '../../scripts/realmBlocklist.mjs'
import { androidTarget, runnerOptions } from '../support/androidTarget.mjs'

const options = runnerOptions(process.argv.slice(2))
for (const key of Object.keys(options)) assert.ok(['adb', 'aapt', 'adb-port', 'avd', 'apk', 'health', 'output', 'serial', 'cdp-port'].includes(key), 'Unknown option')
assert.ok(options.apk && options.health, '--apk and --health are required')
const android = androidTarget(options)
const { adb, serial, avd } = android
const configuredIdentifier = 'io.github.rsyumi.risunest'
const packageName = 'io.github.rsyumi.risunest.pluginreview'
const title = 'RisuNest synthetic plugin review'
assert.ok(options['cdp-port'] === undefined || /^\d+$/.test(options['cdp-port']), 'Invalid CDP port')
const port = Number(options['cdp-port'] ?? 19371)
assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535, 'Invalid CDP port')
const execute = promisify(execFile)
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const apk = path.resolve(options.apk)
const output = path.resolve(options.output ?? '.tmp/plugin-review/android-result.json')
const token = randomBytes(16).toString('hex')
let client, launched = false, forwarded = false
async function run(args, timeout = 10000, allowFailure = false) {
    try { return await execute(adb, android.args(args), { env: android.env, windowsHide: true, timeout, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 }) }
    catch (error) { if (allowFailure) return { stdout: '' }; throw new Error(`Synthetic ADB ${args[0]} failed`, { cause: error }) }
}
function isAppOrigin(url) {
    try { return new URL(url).origin === 'http://tauri.localhost' } catch { return false }
}
async function connect() {
    let target
    const deadline = Date.now() + 30000
    while (Date.now() < deadline) {
        const targets = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) }).then(res => res.json()).catch(() => [])
        target = targets.find(item => item.type === 'page' && item.title === title && isAppOrigin(item.url))
        if (target) break
        await delay(250)
    }
    assert.ok(target, 'Synthetic plugin WebView unavailable')
    const ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('CDP connection timeout')), 10000)
        ws.onopen = () => { clearTimeout(timer); resolve() }
        ws.onerror = () => { clearTimeout(timer); reject(new Error('CDP connection failed')) }
    })
    let sequence = 0
    const pending = new Map()
    ws.onmessage = ({ data }) => {
        const message = JSON.parse(data)
        const entry = pending.get(message.id)
        if (!entry) return
        clearTimeout(entry.timer); pending.delete(message.id)
        if (message.error) entry.reject(new Error('CDP command failed'))
        else entry.resolve(message.result)
    }
    const call = (method, params = {}, timeout = 30000) => new Promise((resolve, reject) => {
        const id = ++sequence
        const timer = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout')) }, timeout)
        pending.set(id, { resolve, reject, timer }); ws.send(JSON.stringify({ id, method, params }))
    })
    const evaluate = async (expression, timeout) => {
        const result = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeout)
        assert.ok(!result.exceptionDetails, 'Synthetic evaluation failed')
        return result.result.value
    }
    const close = () => { for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new Error('CDP closed')) }; pending.clear(); ws.close() }
    try {
        await call('Network.enable')
        await call('Network.setBlockedURLs', { urls: [...REALM_BLOCKED_URL_PATTERNS, '*update.rsyumi.*/*/prompt-presets.json*'] })
        assert.equal(await evaluate('document.title'), title)
        assert.equal(await evaluate("window.__TAURI_INTERNALS__.invoke('plugin:app|identifier')"), configuredIdentifier)
        return { call, evaluate, close }
    } catch (error) { close(); throw error }
}
async function checkDownloads() {
    const name = `plugin-${token}.bin`
    const size = 4 * 1024 * 1024 + 17
    const file = `/sdcard/Download/${name}`
    const dump = '/data/local/tmp/risunest-plugin-download-picker.xml'
    async function waitForPicker() {
        const deadline = Date.now() + 30000
        while (Date.now() < deadline) {
            await run(['shell', 'uiautomator', 'dump', dump], 10000)
            const xml = (await run(['shell', 'cat', dump])).stdout
            const save = xml.match(/<node\b[^>]*resource-id="android:id\/button1"[^>]*>/)?.[0]
            if (save && /text="SAVE"/i.test(save)) return save
            const state = await client.evaluate('window.__pluginReview.downloadResult')
            assert.ok(!state.error, state.error)
            await delay(250)
        }
        throw new Error('Synthetic download picker unavailable')
    }
    async function waitForResult(saved) {
        const deadline = Date.now() + 30000
        while (Date.now() < deadline) {
            const state = await client.evaluate('window.__pluginReview.downloadResult')
            if (state.done) { assert.equal(state.error, undefined); assert.equal(state.saved, saved); return }
            await delay(100)
        }
        throw new Error('Synthetic download did not settle')
    }
    try {
        await client.evaluate(`window.__pluginReview.download(${JSON.stringify(token)}, ${JSON.stringify(name)}, ${size})`)
        const button = await waitForPicker()
        const bounds = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(button).slice(1).map(Number)
        await run(['shell', 'input', 'tap', String(Math.floor((bounds[0] + bounds[2]) / 2)), String(Math.floor((bounds[1] + bounds[3]) / 2))])
        await waitForResult(true)
        const hash = (await run(['shell', 'sha256sum', file])).stdout.split(/\s/)[0]
        const expected = createHash('sha256').update(Uint8Array.from({ length: size }, (_, index) => index % 251)).digest('hex')
        assert.equal(hash, expected, 'Published download bytes differ')
        await client.evaluate(`window.__pluginReview.download(${JSON.stringify(token)}, ${JSON.stringify(name)}, 4)`)
        await waitForPicker()
        await run(['shell', 'input', 'keyevent', '4'])
        await waitForResult(false)
        assert.equal((await run(['shell', 'sha256sum', file])).stdout.split(/\s/)[0], expected, 'Cancelled download changed the file')
        return { bytes: size, sha256: hash, immediateRevocation: true, cancelled: true }
    } finally {
        await run(['shell', 'rm', '-f', file, dump], 10000, true)
    }
}
async function main() {
    android.assertAvd((await run(['emu', 'avd', 'name'])).stdout)
    assert.equal((await run(['shell', 'getprop', 'sys.boot_completed'])).stdout.trim(), '1')
    const health = JSON.parse(await readFile(options.health, 'utf8'))
    assert.ok(health.Serial === serial && health.Seconds >= 120 && health.Samples >= 8 && health.Failures === 0 && health.Passed === true
        && health.HashMatch === true && health.Push === true && health.Pull === true && health.ConsolePing === true, 'Sustained synthetic ADB health proof required')
    assert.ok(Date.now() - (await stat(options.health)).mtimeMs < 30 * 60000, 'Stale ADB health proof')
    const metadata = await execute(android.aapt, ['dump', 'badging', apk], { windowsHide: true, timeout: 10000, encoding: 'utf8' })
    assert.equal(/^package: name='([^']+)'/m.exec(metadata.stdout)?.[1], packageName, 'Refusing non-plugin-review APK before installation')
    await cutDeviceNetwork(serial, { run(target, command, { allowFailure = false } = {}) {
        assert.equal(target, serial)
        const result = spawnSync(adb, android.args(command, target), { env: android.env, windowsHide: true, timeout: 5000, encoding: 'utf8' })
        if (!allowFailure) assert.equal(result.status, 0, 'Network cutoff failed')
        return result
    }, sleep: delay })
    assert.match((await run(['install', '-r', '-t', apk], 120000)).stdout, /Success/)
    assert.match((await run(['shell', 'pm', 'clear', packageName])).stdout, /Success/)
    if (Number((await run(['shell', 'getprop', 'ro.build.version.sdk'])).stdout.trim()) >= 33) {
        await run(['shell', 'pm', 'grant', packageName, 'android.permission.POST_NOTIFICATIONS'])
    }
    await run(['shell', 'run-as', packageName, 'mkdir', '-p', 'files'])
    // The token is fixed-format hex and the destination is fixed inside this synthetic package.
    await run(['shell', 'run-as', packageName, 'sh', '-c', `'echo ${token} > files/risunest-plugin-review-owner'`])
    await run(['shell', 'am', 'start', '-n', `${packageName}/io.github.rsyumi.risunest.MainActivity`])
    launched = true
    let pid = ''
    const deadline = Date.now() + 30000
    while (!/^\d+$/.test(pid) && Date.now() < deadline) {
        pid = (await run(['shell', 'pidof', packageName], 5000, true)).stdout.trim()
        if (!/^\d+$/.test(pid)) await delay(250)
    }
    assert.match(pid, /^\d+$/)
    await new Promise((resolve, reject) => {
        const server = createServer()
        server.once('error', () => reject(new Error('CDP port unavailable')))
        server.listen(port, '127.0.0.1', () => server.close(resolve))
    })
    await run(['forward', '--no-rebind', `tcp:${port}`, `localabstract:webview_devtools_remote_${pid}`]); forwarded = true
    client = await connect()
    const readyDeadline = Date.now() + 30000
    while (await client.evaluate('window.__pluginReview?.marker') !== 'synthetic-plugin-review-v1' && Date.now() < readyDeadline) await delay(100)
    assert.equal(await client.evaluate('window.__pluginReview?.marker'), 'synthetic-plugin-review-v1')
    const environment = await client.evaluate('({userAgent:navigator.userAgent,visible:document.visibilityState === "visible"})')
    assert.equal(environment.visible, true)
    const result = await client.evaluate(`window.__pluginReview.run(${JSON.stringify(token)}).catch(error => ({passed:false,assertion:error.message}))`, 180000)
    assert.equal(result.passed, true, 'Plugin Android acceptance failed')
    const originalUrl = await client.evaluate('location.href')
    await client.evaluate("location.href = 'https://example.invalid/blocked-document'; true")
    const downloads = await checkDownloads()
    assert.equal(await client.evaluate('location.href'), originalUrl, 'External navigation replaced the app')
    const navigation = { externalDocumentBlocked: true }
    const report = { timestamp: new Date().toISOString(), synthetic: true, platform: 'android-emulator', serial, avd,
        androidApi: Number((await run(['shell', 'getprop', 'ro.build.version.sdk'])).stdout.trim()),
        apkSha256: createHash('sha256').update(await readFile(apk)).digest('hex'), environment, ...result, downloads, navigation }
    await mkdir(path.dirname(output), { recursive: true })
    await writeFile(output, JSON.stringify(report, null, 2) + '\n')
    console.log(JSON.stringify(report))
    assert.equal(result.passed, true, 'Plugin Android acceptance failed')
}
main().catch(error => { console.error(error.message); process.exitCode = 1 }).finally(async () => {
    client?.close()
    if (launched) await run(['shell', 'am', 'force-stop', packageName], 10000, true)
    if (forwarded) await run(['forward', '--remove', `tcp:${port}`], 10000, true)
})
