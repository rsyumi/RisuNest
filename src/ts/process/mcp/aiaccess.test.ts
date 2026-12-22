import { expect, it, vi } from 'vitest'
import type { requestDataArgument, requestDataResponse } from '../request/request'

vi.mock('../request/request', () => ({
    // Like the provider route, a caller that does not ask for one reply can get a list of choices.
    requestChatData: async (arg: requestDataArgument): Promise<requestDataResponse> => arg.noMultiGen
        ? { type: 'success', result: 'one reply' }
        : { type: 'multiline', result: [['char', 'one reply'], ['char', 'other reply']] },
}))

import { AIAccessClient } from './aiaccess'

it('answers the runLLM tool with one reply', async () => {
    const [content] = await new AIAccessClient().callTool('runLLM', {
        model: 'normal', messages: [{ role: 'user', content: 'synthetic' }],
    })

    expect(JSON.parse((content as { text: string }).text)).toEqual({ success: true, message: 'one reply' })
})
