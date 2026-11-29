// Context shared by the risunest* methods that read the live screen and the app logs. Like the
// other risunest* methods they are not declared in risuai.d.ts and change together with
// RisuNest's own plugins.

export interface RisunestScreenContext {
    pluginName: string
    /** The calling plugin's own frame. */
    iframe: HTMLIFrameElement
    /** The live element behind a SafeElement or SafeDocument argument, or null for anything else. */
    resolveElement(value: unknown): HTMLElement | null
    hasMainDomPermission(): Promise<boolean>
    /** The periodic `screenCapture` permission. */
    hasScreenCapturePermission(): Promise<boolean>
    hasFetchLogsPermission(): Promise<boolean>
    lifetimeSignal: AbortSignal
}

/** A rectangle in CSS pixels of the webview's visible area, from its top left corner. */
export interface CaptureRegion {
    x: number
    y: number
    width: number
    height: number
}
