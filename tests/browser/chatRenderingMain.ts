import '../../src/styles.css'
import { applyImageDimensionHints, bindImageReservations } from '../../src/ts/process/files/imageGeometryRender'
import { reconcileChatViewportChildren } from '../../src/ts/chatViewportDom'
import { createDomScreenshotEncoder } from '../../src/ts/chatScreenshotCapture'

export const chatRendering = { applyImageDimensionHints, bindImageReservations, reconcileChatViewportChildren, createDomScreenshotEncoder }
declare global { interface Window { chatRendering: typeof chatRendering } }
window.chatRendering = chatRendering
