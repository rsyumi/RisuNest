# Plugin 2.0 -> 2.1/3.0 Migration Guide

## Overview

Originally, Risuai plugins got unlimited access to the global environment, which posed significant security risks. To mitigate these risks, we limited some of the accessible APIs in plugin scripts.
This is due to the fact that plugins can run arbitrary code, which may lead to security vulnerabilities if they access sensitive API keys or data, especially with planned account systems in the future.

So plugin 2.1 and 3.0 introduced a new plugin API versioning system. 2.1 is mostly compatible with 2.0, but with some restricted APIs and added safe alternatives. however, 2.1 were just a transitional version, and still have some security issues due to API's structure. 3.0 will introduce API overhaul with many breaking changes, with focus on security and stability.

3.0 is the recommended version for new plugins.

**RisuNest runs API 3.0 plugins only.** A bundle that declares 2.0 or 2.1 cannot be installed, and a stored 2.1 record is reported and skipped at load. The API 2.1 sections below describe upstream RisuAI behavior and are kept for authors porting an older plugin; the globals they name (`safeGlobalThis`, `safeDocument`, `safeIdbFactory`, `SafeFunction`, the synchronous `pluginStorage` and the live database Proxy) do not exist in RisuNest.

## Declaring Plugin Version

Plugin 2.1

```
//@api 2.1
```

Plugin 3.0

```
//@api 3.0
```

If no api version is declared, it will be treated as 2.1. however, it will be mandatory to declare api version in future versions.

## API 2.1

API 2.1 works like 2.0, mostly compatible and working in same document context, but with some restricted APIs and added safe alternatives.

### Restricted APIs

- Global Scope: Plugins can no longer access the global scope directly. Instead, they must use the safeGlobalThis object provided by Risuai. `window`, `global`, `self` and similar references will be automatically redirected to `safeGlobalThis`.

- Document: Direct access to the Document object has been removed. instead, `safeDocument` is provided for secure DOM manipulations. `document` will be redirected to `safeDocument`.

- Storage APIs: Direct access to localStorage, sessionStorage, cookieStorage, and IndexedDB has been removed. instead, `safeLocalStorage`, and `safeIdbFactory` are provided for secure storage operations.
`localStorage` will be redirected to `safeLocalStorage`, and `indexedDB` will be redirected to `safeIdbFactory`. `sessionStorage` and `cookieStorage` are no longer accessible. RisuNest provides no IndexedDB access to plugins at all: `safeIdbFactory` is removed, and API 3.0 has no equivalent.

- Internal APIs: Although it wasn't never intended for plugins to access internal APIs, due to wrongful implementation, internal APIs were accessible. This has been fixed, and plugins can no longer access internal APIs. however, some APIs are added officially for plugin usage, but with limitations. 

- Now run inside a independent function scope, preventing access to the outer scope.

If your plugin relies on any of the above APIs, you will need to modify your code to use the provided safe alternatives. if you need additional APIs, please request them through github issues or make a pull request.

### Added APIs

`safeGlobalThis`: A secure version of the global object that plugins can use to access safe APIs and data. contains:
- `console`
- `TextEncoder`
- `TextDecoder`
- `setTimeout`
- `setInterval`
- `clearTimeout`
- `clearInterval`
- `URL`
- `URLSearchParams`
- `location`
- `alert`
- `confirm`
- `prompt`
- `innerWidth`
- `innerHeight`
- `navigator`
- `localStorage` (redirected to `safeLocalStorage`)
- `Object`
- `Array`
- `String`
- `Number`
- `Boolean`
- `Math`
- `Date`
- `RegExp`
- `Error`
- `Function` (redirected to `SafeFunction`)
- `document` (redirected to `safeDocument`)
- `addEventListener` (proxied to the main window)
- `removeEventListener` (proxied to the main window)

`safeLocalStorage`: A secure wrapper around localStorage that restricts access to internal data. can also be accessed using `localStorage`. It is device-local, is not included in save snapshots, and does not sync between devices. In RisuNest it holds only the calling plugin's own keys, and its backup and sync follow [RisuNest device-local plugin data](#risunest-device-local-plugin-data).

`safeDocument`: A secure wrapper around the Document object that restricts access to sensitive data and methods. still it can be used to create elements, query elements, and manipulate the DOM. can also be accessed using `document`.

`pluginStorage`: A keyspace inside the save file. Its values participate in save snapshots and sync with the same save file on another device. In RisuNest every value is keyed by the plugin that wrote it, so a call answers within that plugin alone and `clear()` removes only its own keys. A key another plugin wrote reads as `null`.
- `getItem(key: string): any | null`
- `setItem(key: string, value: any): void`
- `removeItem(key: string): void`
- `clear(): void`
- `key(index: number): any | null`
- `keys(): string[]`
- `length(): number`

`apiVersion`: A string representing the API version available to the plugin. currently set to "2.1".

`apiVersionCompatibleWith`: An array of strings representing the API versions compatible with the plugin. currently set to ["2.0", "2.1"].

`getDatabase()`: A function to get a user database. same as internal `getDatabase`, but with limited access.

`setDatabaseLite()`: A function to set a user database. same as internal `setDatabaseLite`, but with limited access.

`setDatabase()`: A function to set a user database. same as internal `setDatabase`, but with limited access.

`loadPlugins()`: A function to load plugins. same as internal `loadPlugins`.

`readImage()`: A function to read an image asset. same as internal `readImage`.

`saveAsset()`: A function to save an asset. same as internal `saveAsset`.

`getBackupFile()` : A function to get a save file for backup. unlike real file, its data is encrypted and can only be used for backup purposes. returns Promise<Uint8Array>.

`loadBackupFile()` : A function to load a encrypted save file created by `getBackupFile()`. returns Promise<boolean> indicating success or failure.

### APIs for Compatibility

To make widely used plugins compatible with 2.1 in best effort, some APIs are added, but without full functionality. its not to recommend to use these APIs in new plugins.

`SafeFunction`: A secure version of the Function constructor. the return value is literally undefined function, meaning that it might return any function, which is subject to change without notice. However, if its called as `Function("return this")()`, it returns `safeGlobalThis` object.

`alertStore`: Compatibility layer for alertStore. It doesn't provides functionality. just to prevent errors referring to it.

`safeGlobalThis.__pluginApis__`: An object representing all the plugin APIs.

## API 3.0

API 3.0 introduces significant changes to enhance security and stability. It is not backward compatible with 2.0 or 2.1, and plugins will need to be updated to work with this version.

### Key Changes

- Works in sandboxed iframe, preventing access to the main document context.
- Uses structured cloning for data exchange between the plugin and main application, ensuring data integrity and security.
- Data is not shared between plugins, each plugin has its own isolated context. In RisuNest the storage APIs are part of that boundary rather than a way around it.
- More restricted APIs, with focus on security. some APIs from 2.1 are removed or modified.
- All APIs are asynchronous, returning Promises.
- API is in `risuai` object in the global scope.
- DOM access to the main document is available only through `getRootDocument()` method, and returns a safeDocument object, which is imcompatible with standard Document object.
- Plugins can access there own DOM inside there iframe though standard Document object. the iframe is hidden by default, but can be made visible using `showContainer()` method.

### APIs

#### Core API Object

All API v3 methods are accessed through the `risuai` global object. The API uses a sandboxed iframe environment to ensure security isolation.

#### Legacy APIs from v2.1 (Maintained for Compatibility)

The following APIs from v2.1 are still available in v3.0:

- `risuFetch`: Fetch wrapper with Risuai-specific enhancements
- `nativeFetch`: Direct native fetch access
- `getChar`: Get current character data (deprecated, use `getCharacter` instead)
- `setChar`: Set character data (deprecated, use `setCharacter` instead)
- `addProvider`: Add a custom AI provider
- `addRisuScriptHandler`: Add a custom script handler
- `removeRisuScriptHandler`: Remove a script handler
- `addRisuReplacer`: Add a custom text replacer
- `removeRisuReplacer`: Remove a text replacer
- `safeLocalStorage`: Secure localStorage wrapper (device-specific)
- `getDatabase`: Get database with limited access
- `pluginStorage`: Per plugin storage inside the save file (included in snapshots and syncable)
- `setDatabaseLite`: Set database (lightweight)
- `setDatabase`: Set database (full)
- `loadPlugins`: Load additional plugins
- `readImage`: Read image assets
- `saveAsset`: Save assets
- `onUnload`: Cleanup handler (deprecated - cleanup only happens on shutdown)
- `getArg`: Get plugin arguments (deprecated, use `getArgument` instead)
- `setArg`: Set plugin arguments (deprecated, use `setArgument` instead)

#### New Character APIs (v3.0)

Better-named alternatives to match API naming conventions:

```javascript
// Get current character
await risuai.getCharacter()

// Set character data
await risuai.setCharacter(characterData)
```

#### Scalable database queries

API v3 plugins can page committed data by stable IDs without requesting a complete database
snapshot. Treat every returned cursor as opaque and pass it back unchanged.

```javascript
let characterCursor
do {
    const page = await risuai.queryCharacters({
        order: 'configured',
        limit: 50,
        cursor: characterCursor,
    })
    if (!page) break
    console.log('Persistent revision:', page.revision)
    for (const character of page.items) {
        console.log(character.id, character.name)
    }
    characterCursor = page.nextCursor
} while (characterCursor)
```

Page conversations with the stable character ID returned above:

```javascript
let conversationCursor
do {
    const page = await risuai.queryConversations({
        characterId,
        order: 'configured',
        limit: 50,
        cursor: conversationCursor,
    })
    if (!page) break
    console.log('Persistent revision:', page.revision)
    for (const conversation of page.items) {
        console.log(conversation.id, conversation.name)
    }
    conversationCursor = page.nextCursor
} while (conversationCursor)
```

Read the latest bounded message window, or anchor a bounded window around a stable message ID:

```javascript
const latest = await risuai.queryConversationMessages({
    characterId,
    conversationId,
    limit: 128,
})

const aroundMessage = await risuai.queryConversationMessages({
    characterId,
    conversationId,
    anchorMessageId,
    before: 32,
    after: 32,
})
```

RisuNest always uses the scalable path. There is no alternate profile to fall back to, and
V3 root DOM access, visual APIs, and global CSS compatibility are unaffected by it.

`getDatabase()` remains supported as the explicit compatibility snapshot. Requesting
`characters`, including its default `'all'`, can temporarily materialize the complete library.
Every requested key comes from the same detached snapshot of one authoritative committed
revision.
The default `'all'` request includes `characters`, so `getDatabase(['characters'])` and the default
`getDatabase()` are explicit full-snapshot cost boundaries and can use memory proportional to the
complete library. Prefer `queryCharacters`, `queryConversations`, and `queryConversationMessages`
for bounded reads.
The bounded query methods flush pending changes before exposing committed data
and return cloned values rather than mutable live references. Existing index-based APIs remain
compatible, but stable IDs and opaque cursors are the scalable path. A denied permission returns
`null`, and an anchored message query also returns `null` when its character, conversation, or
message cannot be found.

#### Argument APIs (v3.0)

Type-safe argument management:

```javascript
// Get a plugin argument by key
const value = await risuai.getArgument(key)

// Set a plugin argument
await risuai.setArgument(key, value)
```

**Note:** These replace the deprecated `getArg`/`setArg` methods.

#### Container Management

Control the plugin's iframe visibility and display mode:

```javascript
// Show the plugin container in fullscreen mode
risuai.showContainer('fullscreen')

// Hide the plugin container
risuai.hideContainer()
```

When shown in fullscreen mode:
- The iframe is moved to document.body
- Positioned fixed at top-left (0, 0)
- Sized to 100% width and height
- Z-index set to 1000
- Border removed

#### DOM Access

Access the main document through a secure wrapper:

```javascript
// Get the root document (returns SafeDocument)
const rootDoc = await risuai.getRootDocument()

// Create elements
const div = await rootDoc.createElement('div')
const anchor = await rootDoc.createAnchorElement('https://example.com')

// Query elements
const element = await rootDoc.querySelector('.some-class')
const elements = await rootDoc.querySelectorAll('div')
```

#### SafeElement API

The `SafeElement` class provides secure DOM manipulation with restricted access to prevent security vulnerabilities:

##### Element Manipulation
```javascript
// Append/remove/replace children
await element.appendChild(childElement)
await element.removeChild(childElement)
await element.replaceChild(newChild, oldChild)
await element.replaceWith(newElement)
await element.prepend(childElement)
await element.remove()

// Clone nodes
const cloned = await element.cloneNode(deep)
```

##### Text Content
```javascript
// Get text content
const text = await element.innerText()
const content = await element.textContent()

// Set text content
await element.setInnerText('Hello World')
await element.setTextContent('Hello World')
```

##### Attributes (Restricted)
```javascript
// Only 'x-' prefixed attributes allowed for security
await element.setAttribute('x-custom-id', 'value')
const value = await element.getAttribute('x-custom-id')
```

**Security Note:** Only attributes starting with `x-` can be get/set directly. Use dedicated methods for other attributes.

##### Styling
```javascript
// Style properties
await element.setStyle('color', 'red')
const color = await element.getStyle('color')

// Style attribute
await element.setStyleAttribute('color: red; font-size: 16px')
const styleStr = await element.getStyleAttribute()

// CSS classes
await element.addClass('active')
await element.removeClass('inactive')
await element.setClassName('container active')
const className = await element.getClassName()
const hasClass = await element.hasClass('active')
```

##### HTML Content (Sanitized)
```javascript
// Get HTML
const inner = await element.getInnerHTML()
const outer = await element.getOuterHTML()

// Set HTML (automatically sanitized with DOMPurify)
await element.setInnerHTML('<div>Safe HTML</div>')
await element.setOuterHTML('<span>Safe HTML</span>')

//This won't work expected
await element.setInnerHTML('<script>alert("XSS")</script>') // script tag will be removed
```

##### Traversal and Querying
```javascript
// Navigation
const children = await element.getChildren()
const parent = await element.getParent()

// Querying
const matches = await element.querySelectorAll('.child-class')
const single = await element.querySelector('#child-id')
const byId = await element.getElementById('some-id')
const byClass = await element.getElementsByClassName('some-class')

// Matching
const matches = await element.matches('.some-selector')
```

##### Dimensions and Position
```javascript
const height = await element.clientHeight()
const width = await element.clientWidth()
const top = await element.clientTop()
const left = await element.clientLeft()

const rects = await element.getClientRects()
const rect = await element.getBoundingClientRect()
```

##### Node Information
```javascript
const name = await element.nodeName()
const type = await element.nodeType()
```

##### Focus
```javascript
await element.focus()
```

##### Event Listeners

Event listeners have security restrictions to prevent fingerprinting and malicious behavior:

```javascript
// Add event listener (returns unique ID)
const listenerId = await element.addEventListener('click', (event) => {
  console.log('Clicked!', event)
}, options)

// Remove event listener
await element.removeEventListener('click', listenerId, options)
```

**Allowed Events (unlimited):**
- Mouse events: `click`, `dblclick`, `contextmenu`, `mousedown`, `mouseup`, `mousemove`, `mouseover`, `mouseleave`
- Pointer events: `pointercancel`, `pointerdown`, `pointerenter`, `pointerleave`, `pointermove`, `pointerout`, `pointerover`, `pointerup`
- Scroll events: `scroll`, `scrollend`

**Allowed Events (with random delay for fingerprinting protection):**
- Keyboard events: `keydown`, `keyup`, `keypress`

These events are delayed by a random number of milliseconds to prevent timing-based fingerprinting attacks.

**Important:** Other event types are blocked for security reasons.

#### SafeDocument API

Extends `SafeElement` with document-specific methods:

```javascript
// Create regular elements (restricted to whitelist)
const div = await safeDoc.createElement('div')
const span = await safeDoc.createElement('span')

// Create anchor elements (with URL validation)
const link = await safeDoc.createAnchorElement('https://example.com')
```

**Security Features:**
- Only whitelisted HTML tags can be created
- Non-whitelisted tags are replaced with `<div>`
- Anchor elements validate URLs (only http/https protocols allowed)
- Invalid URLs default to '#'

#### Mutation Observer

Monitor DOM changes safely:

```javascript
// Create mutation observer
// The callback receives a SafeClassArray<SafeMutationRecord>
const observer = await risuai.createMutationObserver(async (mutations) => {
  const records = await risuai.unwarpSafeArray(mutations)
  for (const mutation of records) {
    // Records are RPC proxies: read them with async getter methods
    console.log('Type:', await mutation.getType())
    console.log('Target:', await mutation.getTarget())

    const addedNodes = await risuai.unwarpSafeArray(await mutation.getAddedNodes())
    const removedNodes = await risuai.unwarpSafeArray(await mutation.getRemovedNodes())
    console.log('Added:', addedNodes.length, 'Removed:', removedNodes.length)
  }
})

// Start observing
await observer.observe(element, {
  childList: true,
  subtree: true,
  attributes: true
})
```

**Mutation Record Methods:**
- `getType()`: Type of mutation ('attributes', 'childList', etc.)
- `getTarget()`: SafeElement that was modified
- `getAddedNodes()`: `SafeClassArray<SafeElement>` of added nodes
- `getRemovedNodes()`: `SafeClassArray<SafeElement>` of removed nodes

Note: `getAddedNodes()`/`getRemovedNodes()` contain HTML element nodes only; text nodes and SVG elements are excluded.

#### UI Registration

Register custom UI elements:

```javascript
// Register a settings menu item
risuai.registerSetting(
  'My Plugin Settings',
  () => {
    // Callback when clicked
    risuai.showContainer('fullscreen')
  },
  '<svg>...</svg>', // Optional icon
  'html' // Icon type: 'html', 'img', or 'none'
)

// Register a floating action button
risuai.registerButton({
    name: 'My Action',
    icon: 'https://example.com/icon.png', // Optional icon
    iconType: 'img', // Icon type: 'html', 'img', or 'none'
    location: 'action'
}, () => {
      // Callback when clicked
})
```

**Parameters:**
- `name`: Display name (required, non-empty string)
- `callback`: Function to call when activated
- `icon`: Icon content (HTML string or image URL)
- `iconType`: How to interpret icon ('html', 'img', or 'none')

#### Logging

Centralized logging with plugin identification:

```javascript
console.log('This is a log message')
// Output: [Risuai Plugin: YourPluginName] This is a log message
```

#### Metadata

```javascript
// API version
console.log(risuai.apiVersion) // "3.0"

// Compatible versions
console.log(risuai.apiVersionCompatibleWith) // ["3.0"]
```

#### Internal Methods

```javascript
// Get legacy API keys (for debugging/compatibility checking)
const oldKeys = await risuai._getOldKeys()
```

**Note:** Methods prefixed with `_` are internal and subject to change without notice.

#### TTS Hooks (v3.0)

Plugins can intercept Text-to-Speech both before synthesis (transform the text) and before playback (transform or swap the audio):

```javascript
await risuai.addTTSPreprocessor(async (ctx) => {
  return { text: ctx.text + ' (via plugin)' }
})

await risuai.addTTSPostprocessor(async (ctx) => {
  // ctx.audio is the raw encoded bytes; decode to PCM if needed.
  // Return { audio, mimeType } to swap, { skip: true } to suppress playback.
})
```

Sequential pipeline with error isolation, no enforced timeout (same trust model as `addRisuScriptHandler`), no permission prompt, auto-unregister on plugin unload. See `plugins.md` (Advanced Features → TTS Hooks) for the full reference.

### Security Model

API v3.0 implements multiple security layers:

1. **Iframe Isolation**: Plugins run in sandboxed iframes, preventing direct access to the main application context
2. **SafeElement Wrapper**: All DOM access goes through SafeElement, which restricts dangerous operations
3. **Attribute Restrictions**: Only `x-` prefixed custom attributes can be manipulated directly
4. **HTML Sanitization**: All HTML content is sanitized with DOMPurify before insertion
5. **Event Filtering**: Only safe event types are allowed; keyboard events are delayed to prevent fingerprinting
6. **URL Validation**: Anchor elements only accept http/https protocols
7. **Element Whitelist**: Only safe HTML elements can be created
8. **Structured Cloning**: Data exchange uses structured cloning for integrity

### Migration from v2.1 to v3.0

#### Breaking Changes

1. **Global Scope**: No direct access to `window`, `document`, or global variables
2. **Async APIs**: All API methods return Promises
3. **DOM Access**: Must use `getRootDocument()` instead of `document`
4. **Element Type**: DOM methods return `SafeElement` instead of standard HTMLElement
5. **Event Listeners**: Return unique IDs instead of using direct function references
6. **Isolation**: Data is not shared between plugins. In RisuNest that includes the three storage keyspaces

#### Migration Steps

1. **Update API declaration:**
   ```javascript
   //@api 3.0
   ```

2. **Access APIs through `risuai` object:**
   ```javascript
   // Old (v2.0 / v2.1)
   const db = getDatabase()

   // New (v3.0)
   const db = await risuai.getDatabase()
   ```


3. **Migrate DOM Modal to Iframe:**
   ```javascript
   // Old (v2.0 / v2.1)
   // Build your Modal at main document
   const container = document.createElement('div')
   container.style.innerHTML = '<h1>Hello World Modal</h1>'
   document.body.appendChild(container)

   // New (v3.0)
   // Build your UI inside the iframe context

   //looks same in this example, but its inside the iframe now!
   const container = document.createElement('div')
   container.style.innerHTML = '<h1>Hello World Modal</h1>'

   //don't forget to show the iframe container when needed
   risuai.showContainer('fullscreen')
   ```

3-1. **Migrate Settings UI Registration:**
   ```javascript
   // Old (v2.0 / v2.1)
   // This was one of the hacky way to build settings button
    const observer = new MutationObserver(() => {
      const menu = document.querySelector('.rs-setting-cont-3')
      if (menu && !document.querySelector('.my-plugin-settings')) {
        const button = document.createElement('div')
        button.className = 'my-plugin-settings'
        button.innerHTML = '⚙️ My Plugin Settings'
        button.onclick = () => {
          // Build your Modal at main document...
        }
        menu.appendChild(button)
      }
    })
  observer.observe(document.body, { childList: true, subtree: true })


   // New (v3.0)
   // Now its officially supported to register settings button
   risuai.registerSetting(
     'My Plugin Settings',
     () => {
       risuai.showContainer('fullscreen')
       // Build your UI inside the iframe...
     },
     '⚙️',
     'html'
   )
   ```

3-2. **Migrate Action Button Registration:**
   ```javascript
   // Old (v2.0 / v2.1)
   // This was one of the hacky way to build floating action button
   setInterval(() => {
     if (!document.querySelector('.my-plugin-action-button')) {
       const button = document.createElement('div')
       button.style.position = 'fixed'
       button.style.top = '10px'
       button.style.right = '10px'
       button.style.zIndex = '1000'
       button.innerHTML = '<img src="https://example.com/icon.png" />'
        button.className = 'my-plugin-action-button'
       button.onclick = () => {
         // Your action here...
       }
       document.body.appendChild(button)
     }
   },100)

   // New (v3.0)
   // Now its officially supported to register action buttons
   risuai.registerButton({
       name: 'My Action',
       icon: 'https://example.com/icon.png',
       iconType: 'img',
       location: 'action'
   }, () => {
      // Your action here...
   })
   ```

3-3. **Or use getRootDocument for main DOM access:**

   Note: We recommend building your UI inside the iframe using standard Document APIs, and using `registerSetting`/`registerButton` for UI integration. however, if you really need to access the main document, use `getRootDocument()`. we don't recommend using this method for building UIs, since it adds more restrictions and complexity.

   ```javascript
   // Old (v2.0 / v2.1)
   const element = document.querySelector('.my-class')

   // New (v3.0)
   const doc = await risuai.getRootDocument()
   if (!doc) return
   const element = await doc.querySelector('.my-class')
   ```

4. **Handle SafeElement instead of HTMLElement:**
   ```javascript
   // Old (v2.0 / v2.1)
   element.style.color = 'red'

   // New (v3.0)
   await element.setStyle('color', 'red')
   ```

5. **Use async/await for all API calls:**
   ```javascript
   // Old (v2.0 / v2.1)
   const char = getChar()

   // New (v3.0)
   const char = await risuai.getCharacter()
   ```

6. **Update event listeners:**
   ```javascript
   // Old (v2.0 / v2.1)
   element.addEventListener('click', handler)

   // New (v3.0)
   const id = await element.addEventListener('click', handler)
   // Store id for later removal
   ```

#### Legacy Chat Output Listeners

`addRisuChatListener('output', callback)` remains available as a legacy full-object listener. Its callbacks run sequentially after host-side output transformations, so a slow callback delays later chat flow. Remove it by passing the same function reference to `removeRisuChatListener`.

```javascript
const onOutput = async ({ chat, messageIndex }) => {
    const message = chat.message[messageIndex]
    if (message) console.log(message.data)
}

await risuai.addRisuChatListener('output', onOutput)
await risuai.removeRisuChatListener('output', onOutput)
```

### Best Practices

1. **Use new naming conventions**: Prefer `getCharacter`/`setCharacter` over `getChar`/`setChar`
2. **Use type-safe arguments**: Use `getArgument`/`setArgument` instead of deprecated `getArg`/`setArg`
3. **Leverage iframe container**: Use `showContainer`/`hideContainer` for custom UIs
4. **Use pluginStorage for persistence**: Prefer `pluginStorage` over `safeLocalStorage` for syncable data
5. **Sanitize all user input**: Even though HTML is auto-sanitized, validate data before processing
6. **Handle async errors**: Wrap async calls in try-catch blocks
7. **Clean up resources**: Disconnect observers and remove event listeners or DOM nodes when no longer needed. Then call `release()` on each remote Safe DOM proxy to release its host registry entry. A released proxy is unusable, and `release()` does not disconnect, unregister, or remove the underlying host resource.

### Example: Complete v3.0 Plugin

```javascript
//@api 3.0

(async () => {
  try {
    // Log plugin start
    console.log('Plugin initialized')

    // Register a settings button
    risuai.registerSetting(
      'My Plugin Settings',
      async () => {
        risuai.showContainer('fullscreen')
        // Build UI in iframe...
      },
      '⚙️',
      'html'
    )

    // Access main document
    const doc = await risuai.getRootDocument()

    // Monitor changes
    const observer = await risuai.createMutationObserver(async (mutations) => {
      console.log(`Detected ${await mutations.length()} mutations`)
    })

    const body = await doc.querySelector('body')
    if (body) {
      await observer.observe(body, { childList: true, subtree: true })
    }

    // Get/set data
    const setting = await risuai.getArgument('mySetting')
    if (!setting) {
      await risuai.setArgument('mySetting', 'defaultValue')
    }

    // Use plugin storage
    risuai.pluginStorage.setItem('lastRun', Date.now())

    console.log('Plugin setup complete')
  } catch (error) {
    console.log(`Error: ${error.message}`)
  }
})()
```

### Making Your Plugin Compatible with 2.0, 2.1, and 3.0

first, declare the api version at the top of your plugin script:

```javascript
//@api 2.0 2.1 3.0
```

RisuNest refuses such a bundle: it installs a plugin only when the declared version is exactly
`3.0`. The rest of this section describes upstream RisuAI.

This will make the software load the plugin in the highest supported api version. then, you can use feature detection to check which api version is currently running, and adjust your code accordingly:

```javascript

(async () => {

  //This works in all api versions, except 1.0, which is deprecated long ago
  const apiVersion = (typeof risuai !== 'undefined' ? risuai.apiVersion : apiVersion) || '2.0'

  if (apiVersion === '3.0') {
    // Use API v3.0 features
    const doc = await risuai.getRootDocument();
    // ...
  } else if (apiVersion === '2.1') {
    // Use API v2.1 features
    const doc = safeDocument;
    // ...
  } else {
    // Use API v2.0 features
    const doc = document;
    // ...
  }
})();
```

# Deprecation Schedule

| Version | Deprecation Date | Notes |
|---------|------------------|-------|
| 1.0    | Already Deprecated | No longer supported, plugins using this version will not work in current versions. |
| 2.0     | After Account System Release | Transitional support for legacy plugins, it will quickly be deprecated after account system release. Not supported in RisuNest. |
| 2.1     | Unknown (Long-term support) | Will be supported for a long time for compatibility, but security warnings will be shown after 2.0 deprecation. Not supported in RisuNest. |
| 3.0     | N/A              | Recommended version for new plugins, will be supported indefinitely, unless major security issues arise. The only version RisuNest runs. |

## RisuNest plugin storage isolation

`pluginStorage`, `safeLocalStorage` and `getLocalPluginStorage()` each answer within
the calling plugin, identified by its `//@name` banner. Upstream RisuAI shares all
three between plugins, and the RisuNest difference is a restriction rather than an
extension: no new call, no new option, and no behavior upstream lacks. A plugin that
read another plugin's key now receives `null`.

A plugin whose whole purpose was to list and tidy other plugins' values cannot work
under this boundary. RisuNest provides that inspection, deletion and assignment in
its own plugin data settings instead.

The host cannot reach a running plugin's JavaScript memory, so a value assigned to a
plugin after it has already read and cached a default only takes effect when plugins
are loaded again. There is no change notification for this and none is planned.

On the native app both device-local spaces are kept in the installation's own device
file. A `setItem`, `removeItem` or `clear` there settles only after the store has kept
the change, so a call that resolved is already durable.

## RisuNest device-local plugin data

`safeLocalStorage` and `getLocalPluginStorage()` stay on the device by default, as in
upstream RisuAI. RisuNest adds these rules:

- A full RisuNest backup always includes both spaces, and restoring it replaces them
  with the backup's values.
- Both spaces of every plugin sync only when the user turns on the local plugin data
  option in RisuNest settings. It is off by default and applies to the sync server
  and external storage alike.
- When a device first connects to a sync target that already holds data, both spaces
  are cleared for every plugin. They are filled from the target when the option is on
  and start empty when it is off. Reconnecting to the same target keeps them.
- RisuAI and PocketRisu exports never include them.
- `getLocalPluginStorage()` keeps the same data and binary values as upstream on the
  native app and rejects `ImageData`, `CryptoKey`, `DOMException`, the DOM geometry
  types and `FileList`, which upstream also stores. On the web it keeps only values that JSON represents exactly and rejects any other
  value with an error; `getRuntimeInfo().structuredLocalPluginStorage` is `false`
  there.

## RisuNest whole-object setters

`setDatabase`, `setDatabaseLite`, `setCharacter`, `setCharacterToIndex` and
`setChatToIndex` still take whole objects, but RisuNest saves only the fields that
differ from your plugin's newest completed read of the same target (the character,
the chat, or each requested `getDatabase()` key). An edit made elsewhere to a field
your plugin did not change is kept.

- An object from an earlier read, or a copy of one, is compared with the newest read
  of its target. A field that changed between those two reads is written back with
  your object's value, so read again right before editing.
- An object your plugin saved is compared with what it held at that save, so one object
  can be saved again after each change. A copy or another object of the same target does
  not undo those saves.
- The `message` list of a chat is one field. While no reply is being generated, a changed
  list replaces the whole stored list, so read the chat again after a reply ends and
  before you change its messages.
- A target your plugin never read is compared with its current value.
- An object read before the library was replaced (connecting to a sync target,
  restoring a backup, switching libraries) is rejected with a stale read baseline
  error. Read again and repeat the edit.

Spreading a fresh read and replacing one field, such as
`setChatToIndex(ci, chi, { ...chat, message: chat.message.map(edit) })`, works as
before.
