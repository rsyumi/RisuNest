# Lua Worker asset

Use the repository's Node and pnpm versions and install with `pnpm install --frozen-lockfile`.

Run `pnpm lua:build-worker` to generate `src/ts/process/lua/worker.wasm` from the pinned Wasmoon 1.16.0 WASM using Binaryen 123.0.0. Run `pnpm lua:check-worker` to verify the checked-in asset without changing it. The build checks the input SHA-256 and prints the output size and SHA-256. After Asyncify, it keeps the suspension state in a local of each function and reads it again after each call. Without that step, the optimizing compiler of some WebKit versions takes gigabytes of memory for the interpreter.

The Worker requires the Wasmoon patch in `patches/wasmoon@1.16.0.patch`. The asset supports Lua 5.4 and suspends synchronous host calls with Asyncify, including calls inside Lua C-library callbacks. It uses ordinary Worker messages and does not require shared memory or cross-origin isolation. Each retained engine has separate Lua globals and WASM memory; engines share a Worker.

The Worker fetches and compiles its WASM once, then instantiates separate engine memories from that module. If Worker creation, loading or preparation times out or fails, the application uses its packaged main-thread Lua runtime for the rest of the session. Preparation interrupted by a shared Worker failure retries once in a fresh Worker. A repeated interruption fails that request without disabling Workers for later requests. Script failures do not retry through the fallback or replay user source.

Cancelling an in-flight display request waits for its Lua invocation to finish and discards the result, preserving retained globals. Synchronous execution segments retain their CPU/host-work budget and have an elapsed-time ceiling of four times that budget, including message round trips. Both clocks exclude other engines' native execution. Genuine handler awaits start a new segment when resumed; source initialization retains its five-second limit across awaits. Ordinary timeouts preserve engine globals.

A watchdog can still terminate a stalled Worker; other engines in that Worker are invalidated without being marked as the source of the timeout. Before termination it requests a fresh response and allows one second for queued messages to arrive. Object-table iteration follows Lua's unspecified `pairs` order.

Run the scripting, Lua runtime, JSON and Worker tests after changing the patch, transform or host protocol. Run `pnpm check:production-bundle` after changing Worker entries or asset paths. Pure computation and frequent small host calls can take longer than the main-thread runtime; compare execution time and UI responsiveness separately.

The distributed Wasmoon and Lua notices are in `public/licenses/lua-worker.txt`.
