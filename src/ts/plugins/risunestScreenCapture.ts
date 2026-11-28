import { invoke } from '@tauri-apps/api/core'
import type { NormalizedRegion, RisunestScreenContext } from './risunestScreenContext'

// risunestCaptureScreen: an image of the app screen as the device shows it, through the
// platform's webview snapshot.

/** PNG of exactly `region` of the webview's visible area, or of the whole area for null. */
export type ScreenSnapshotSource = (region: NormalizedRegion | null) => Promise<Blob>

export const SCREEN_CAPTURE_COMMAND = 'screen_capture_snapshot'

export const defaultScreenSnapshot: ScreenSnapshotSource = async (region) => {
    const bytes = await invoke<ArrayBuffer>(SCREEN_CAPTURE_COMMAND, { region })
    return new Blob([bytes], { type: 'image/png' })
}

export function createRisunestScreenCapture(context: RisunestScreenContext & { snapshot?: ScreenSnapshotSource }) {
    return {
        async captureScreen(target?: unknown, options?: unknown): Promise<unknown> {
            void context
            void target
            void options
            throw new Error('risunestCaptureScreen is not implemented yet')
        },
    }
}
