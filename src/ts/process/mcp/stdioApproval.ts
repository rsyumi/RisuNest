import { alertConfirm } from '../../alert'
import { language } from 'src/lang'
import { getDeviceMarkers, type DeviceMarkerStorage } from '../../storage/deviceMarkers'

export interface LocalMCPConfiguration { command: string; args: string | string[]; env?: Record<string, string> }
const declined = new Set<string>()
const pending = new Map<string, Promise<boolean>>()

async function approvalKey(config: LocalMCPConfiguration): Promise<string> {
    const canonical = { command: config.command, args: Array.isArray(config.args) ? config.args : [config.args], env: Object.fromEntries(Object.entries(config.env ?? {}).sort(([a], [b]) => a.localeCompare(b))) }
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(canonical)))
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

function storedApprovals(markers: DeviceMarkerStorage): Set<string> {
    const stored: unknown = JSON.parse(markers.getItem('mcpStdioApprovals') ?? '[]')
    return new Set(Array.isArray(stored) ? stored.filter((value): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) : [])
}

export async function approveLocalMCP(config: LocalMCPConfiguration): Promise<boolean> {
    const key = await approvalKey(config)
    const markers = getDeviceMarkers()
    const approvals = storedApprovals(markers)
    if (approvals.has(key)) return true
    if (declined.has(key)) return false
    const existing = pending.get(key)
    if (existing) return existing
    const approval = (async () => {
        if (!await alertConfirm(language.mcpStdioRegisterConfirm + '\n\n' + JSON.stringify(config, null, 2))) {
            declined.add(key)
            return false
        }
        const merged = storedApprovals(markers)
        merged.add(key)
        markers.setItem('mcpStdioApprovals', JSON.stringify([...merged]))
        await markers.flush()
        return true
    })().finally(() => pending.delete(key))
    pending.set(key, approval)
    return approval
}

/** The approval key of a module MCP URL that runs a local command, or null for any other URL. */
async function moduleApprovalKey(url: string): Promise<string | null> {
    if (!url.startsWith('stdio:')) return null
    let config: Partial<LocalMCPConfiguration> & { url?: unknown }
    try { config = JSON.parse(url.slice('stdio:'.length)) } catch { return null }
    if (!config || typeof config !== 'object' || config.url || !config.command || !config.args) return null
    return approvalKey(config as LocalMCPConfiguration)
}

/** Drops the approval of a removed module's local command unless a remaining module runs the same command. */
export async function forgetLocalMCPApproval(removedUrl: string, remainingUrls: readonly string[]): Promise<void> {
    const key = await moduleApprovalKey(removedUrl)
    if (!key) return
    for (const url of remainingUrls) if (await moduleApprovalKey(url) === key) return
    const markers = getDeviceMarkers()
    const approvals = storedApprovals(markers)
    if (!approvals.delete(key)) return
    if (approvals.size) markers.setItem('mcpStdioApprovals', JSON.stringify([...approvals]))
    else markers.removeItem('mcpStdioApprovals')
    await markers.flush()
}
