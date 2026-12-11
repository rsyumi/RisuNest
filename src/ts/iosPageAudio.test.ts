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

it("does nothing where the page has no Web Audio", () => {
  vi.stubGlobal("AudioContext", undefined);
  vi.stubGlobal("webkitAudioContext", undefined);
  expect(() => holdPageAudio()()).not.toThrow();
});
