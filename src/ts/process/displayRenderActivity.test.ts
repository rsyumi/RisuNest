import { afterEach, expect, test, vi } from 'vitest'
import { beginDisplayRender, waitForDisplayRendersIdle } from './displayRenderActivity'

afterEach(() => {
    vi.useRealTimers()
})

test('answers false when a render is still running at the timeout and true once none is', async () => {
    vi.useFakeTimers()
    const end = beginDisplayRender()
    const timedOut = waitForDisplayRendersIdle({ timeoutMs: 5_000 })
    await vi.advanceTimersByTimeAsync(4_999)
    let answer: boolean | undefined
    void timedOut.then((value) => { answer = value })
    await vi.advanceTimersByTimeAsync(0)
    expect(answer).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(answer).toBe(false)

    const idle = waitForDisplayRendersIdle({ timeoutMs: 5_000 })
    end()
    await vi.advanceTimersByTimeAsync(0)
    await expect(idle).resolves.toBe(true)
})

test('answers false to readers waiting while a render gives up, and true to later readers', async () => {
    const end = beginDisplayRender()
    const waiting = waitForDisplayRendersIdle({ timeoutMs: 5_000 })
    end({ unfinished: true })
    await expect(waiting).resolves.toBe(false)
    await expect(waitForDisplayRendersIdle({ timeoutMs: 5_000 })).resolves.toBe(true)
})

test('rejects with the reason when the wait is aborted', async () => {
    const end = beginDisplayRender()
    const controller = new AbortController()
    const waiting = waitForDisplayRendersIdle({ timeoutMs: 5_000, signal: controller.signal })
    controller.abort(new DOMException('Stopped', 'AbortError'))
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError', message: 'Stopped' })
    await expect(waitForDisplayRendersIdle({ timeoutMs: 5_000, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
    end()
})
