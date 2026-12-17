import '../../src/styles.css'
import { applyImageDimensionHints, bindImageReservations } from '../../src/ts/process/files/imageGeometryRender'
import { reconcileChatViewportChildren } from '../../src/ts/chatViewportDom'
import { createDomScreenshotEncoder } from '../../src/ts/chatScreenshotCapture'
import { hasSkippedAutoContent } from '../../src/ts/chatContentVisibility'

export const chatRendering = { applyImageDimensionHints, bindImageReservations, reconcileChatViewportChildren, createDomScreenshotEncoder, hasSkippedAutoContent }
declare global { interface Window { chatRendering: typeof chatRendering } }
window.chatRendering = chatRendering
