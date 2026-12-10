import { afterEach, expect, it, vi } from "vitest";
import { holdPageAudio } from "./iosPageAudio";

class FakeAudioContext extends EventTarget {
  static created: FakeAudioContext[] = [];
  state = "suspended";
  sampleRate = 8000;
  destination = {};
  samples: Float32Array | null = null;
  looping = false;
  constructor() {
    super();
    FakeAudioContext.created.push(this);
  }
  createBuffer(_channels: number, length: number) {
    const data = new Float32Array(length);
    return { getChannelData: () => data };
  }
  createBufferSource() {
    const context = this;
    return {
      buffer: null as { getChannelData(): Float32Array } | null,
      loop: false,
      connect() {},
      start() {
        context.samples = this.buffer!.getChannelData();
        context.looping = this.loop;
      },
    };
  }
  async resume() {
    if (this.state !== "closed") this.state = "running";
  }
  async close() {
    this.state = "closed";
  }
  interrupt() {
    this.state = "interrupted";
    this.dispatchEvent(new Event("statechange"));
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  FakeAudioContext.created = [];
});

it("plays one near-silent loop for every holder and resumes it when interrupted until the last release", async () => {
  vi.stubGlobal("AudioContext", FakeAudioContext);
  const first = holdPageAudio();
  const second = holdPageAudio();
  expect(FakeAudioContext.created).toHaveLength(1);
  const [context] = FakeAudioContext.created;
  await vi.waitFor(() => expect(context.state).toBe("running"));
  expect(context.looping).toBe(true);
  const peak = Math.max(...context.samples!.map(Math.abs));
  expect(peak).toBeGreaterThan(0);
  expect(peak).toBeLessThan(0.01);

  context.interrupt();
  await vi.waitFor(() => expect(context.state).toBe("running"));
  first();
  first();
  context.interrupt();
  await vi.waitFor(() => expect(context.state).toBe("running"));
  second();
  await vi.waitFor(() => expect(context.state).toBe("closed"));
  context.interrupt();
  await Promise.resolve();
  expect(context.state).toBe("interrupted");

  const next = holdPageAudio();
  expect(FakeAudioContext.created).toHaveLength(2);
  next();
});

it("does nothing where the page has no Web Audio", () => {
  vi.stubGlobal("AudioContext", undefined);
  vi.stubGlobal("webkitAudioContext", undefined);
  expect(() => holdPageAudio()()).not.toThrow();
});
