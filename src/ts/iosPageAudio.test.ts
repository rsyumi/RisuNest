import { afterEach, expect, it, vi } from "vitest";
import { holdPageAudio } from "./iosPageAudio";
import { FakeAudioContext } from "./iosPageAudio.testSupport";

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

it("plays on for a moment after the last holder leaves while hidden, so work that starts then takes the loop over", async () => {
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.useFakeTimers();
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
  try {
    const task = holdPageAudio();
    const [context] = FakeAudioContext.created;
    await vi.advanceTimersByTimeAsync(0);
    task();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(context.state).toBe("running");
    const next = holdPageAudio();
    expect(FakeAudioContext.created).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(context.state).toBe("running");
    next();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(context.state).toBe("running");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(context.state).toBe("closed");
  } finally {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    vi.useRealTimers();
  }
});

it("resumes a loop that could not resume away from the screen once the page is back", async () => {
  vi.stubGlobal("AudioContext", FakeAudioContext);
  const release = holdPageAudio();
  const [context] = FakeAudioContext.created;
  await vi.waitFor(() => expect(context.state).toBe("running"));
  const setVisibility = (value: string) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value });
    document.dispatchEvent(new Event("visibilitychange"));
  };
  // WebKit refuses to resume a context while the page is hidden.
  context.resume = async () => {
    if (document.visibilityState === "hidden") throw new DOMException("Not allowed", "NotAllowedError");
    context.state = "running";
  };
  try {
    setVisibility("hidden");
    context.interrupt();
    await Promise.resolve();
    expect(context.state).toBe("interrupted");

    setVisibility("visible");
    await vi.waitFor(() => expect(context.state).toBe("running"));
  } finally {
    setVisibility("visible");
    release();
  }
});

it("does nothing where the page has no Web Audio", () => {
  vi.stubGlobal("AudioContext", undefined);
  vi.stubGlobal("webkitAudioContext", undefined);
  expect(() => holdPageAudio()()).not.toThrow();
});
