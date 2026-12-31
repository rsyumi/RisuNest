import '../../src/styles.css'
import { applyImageDimensionHints, bindImageReservations } from '../../src/ts/process/files/imageGeometryRender'
import { reconcileChatViewportChildren } from '../../src/ts/chatViewportDom'
import { createDomScreenshotEncoder } from '../../src/ts/chatScreenshotCapture'
import { hasSkippedAutoContent } from '../../src/ts/chatContentVisibility'

async function showRequest(body: string) {
    const { mount } = await import('svelte')
    const { default: GenerationRequestLog } = await import('../../src/lib/Others/GenerationRequestLog.svelte')
    const target = document.createElement('div')
    target.style.cssText = 'display:flex;flex-direction:column;height:400px'
    document.body.append(target)
    mount(GenerationRequestLog, { target, props: { requests: [{ body, truncated: false }], unsupported: false } })
}

export const chatRendering = { applyImageDimensionHints, bindImageReservations, reconcileChatViewportChildren, createDomScreenshotEncoder, hasSkippedAutoContent, showRequest }
declare global { interface Window { chatRendering: typeof chatRendering } }
window.chatRendering = chatRendering
