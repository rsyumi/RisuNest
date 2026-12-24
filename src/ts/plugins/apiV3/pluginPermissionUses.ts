export type PluginPermission = 'fetchLogs' | 'db' | 'dbWrite' | 'mainDom' | 'replacer' | 'provider' | 'sendChat' | 'embedding' | 'inlay' | 'hostTools' | 'screenCapture'

/**
 * The host methods that ask for each permission, in the order a prompt lists the permissions.
 * `risunestReadConversationContext` is left out because it asks only for some of its fields.
 */
export const pluginPermissionMethods: Record<PluginPermission, readonly string[]> = {
    db: [
        'getDatabase', 'queryCharacters', 'queryConversations', 'queryConversationMessages',
        'risunestReadSettings', 'risunestListPresets', 'risunestReadPreset', 'risunestReadCharacterOrder',
        'risunestReadGlobalVariables', 'risunestListLoadouts',
    ],
    dbWrite: [
        'setDatabase', 'setDatabaseLite', 'patchDatabase', 'setChar', 'setCharacter', 'setCharacterToIndex', 'setChatToIndex',
        'risunestPatchConversation', 'risunestWriteSettings', 'risunestUpdatePreset', 'risunestCreatePreset',
        'risunestDeletePreset', 'risunestSelectPreset', 'risunestCreateCharacter', 'risunestEditCharacterOrder',
        'risunestTrashCharacter', 'risunestRestoreCharacter', 'risunestWriteGlobalVariables',
        'risunestWriteLoadout', 'risunestDeleteLoadout',
    ],
    mainDom: ['getRootDocument', 'risunestInspectElements'],
    replacer: ['addRisuReplacer', 'addRisuChatListener', 'registerBodyIntercepter'],
    provider: ['addProvider'],
    sendChat: ['sendChat'],
    embedding: ['similaritySearchScored', 'createEmbeddingIndex'],
    inlay: ['readInlay', 'createInlay'],
    hostTools: ['risunestListHostTools', 'risunestCallHostTool'],
    screenCapture: ['risunestCaptureScreen'],
    fetchLogs: ['getFetchLogs', 'risunestReadAppLog'],
}

export const pluginPermissions = Object.keys(pluginPermissionMethods) as PluginPermission[]

/** Methods the guest also installs as globals, so a bare name reaches the host. */
const globalMethods = new Set([
    'getDatabase', 'setDatabase', 'setDatabaseLite', 'setChar',
    'addProvider', 'addRisuReplacer', 'addRisuChatListener',
])

const permissionOfMethod = new Map(pluginPermissions.flatMap(permission =>
    pluginPermissionMethods[permission].map(method => [method, permission] as const)))

const leadingComments = /^[ \t]*(?:\/\/.*$|\/\*[\s\S]*?\*\/)/gm
const explicitRequests = /\brequestPluginPermission\s*\(\s*(["'`])(\w+)\1/g
const methodNames = new RegExp(`(?<![\\w$])(?:${[...permissionOfMethod.keys()].join('|')})(?![\\w$])`, 'g')

/**
 * The permissions a plugin's code refers to, so one prompt can cover them all. This reads the text
 * and does not decide access: a use it misses is asked about when the plugin reaches it.
 */
export function findPluginPermissionUses(script: string): Set<PluginPermission> {
    // Only comments that start a line are dropped; anywhere else the marker can sit inside a string.
    const code = script.replace(leadingComments, '')
    const uses = new Set<PluginPermission>()
    for (const [, , permission] of code.matchAll(explicitRequests)) {
        if (Object.hasOwn(pluginPermissionMethods, permission)) uses.add(permission as PluginPermission)
    }
    for (const match of code.matchAll(methodNames)) {
        const method = match[0]
        const before = code.slice(Math.max(0, match.index - 24), match.index)
        const after = code[match.index + method.length]
        const isMember = /\.\s*$/.test(before) && !/(?<![\w$])this\s*\??\.\s*$/.test(before)
        const isQuoted = /["'`]$/.test(before) && before.at(-1) === after
        const isGlobal = globalMethods.has(method) && !/(?:\.|\bfunction\*?)\s*$/.test(before)
        if (isMember || isQuoted || isGlobal) uses.add(permissionOfMethod.get(method)!)
    }
    return uses
}
