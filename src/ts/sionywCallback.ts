/** The login that waits for the browser's answer; nothing else may read a callback address. */
let receiver: ((response: URLSearchParams) => void) | null = null

export function onSionywCallback(receive: (response: URLSearchParams) => void): () => void {
    receiver = receive
    return () => {
        if (receiver === receive) receiver = null
    }
}

/** An address that arrives while no login waits, as after a restart, has nothing left to finish. */
export function receiveSionywCallback(response: URLSearchParams): void {
    receiver?.(response)
}
