// While the app plays its own silent audio, WebKit keeps a page that plays audio
// running in the background. Without it the page is suspended within seconds.
const TONE_HZ = 20;
const TONE_GAIN = 0.002;
// A hidden page cannot start audio again, so work that the end of a task starts has this long to take it over.
const LINGER_MS = 5_000;

type AudioContextConstructor = new () => AudioContext;

let context: AudioContext | null = null;
let holders = 0;
let lingering: ReturnType<typeof setTimeout> | undefined;
let resumesOnReturn = false;

function audioContextConstructor(): AudioContextConstructor | undefined {
  const scope = globalThis as { AudioContext?: AudioContextConstructor; webkitAudioContext?: AudioContextConstructor };
  return scope.AudioContext ?? scope.webkitAudioContext;
}

function start(Context: AudioContextConstructor) {
  let current: AudioContext;
  try {
    current = new Context();
  } catch {
    return;
  }
  context = current;
  if (!resumesOnReturn) {
    resumesOnReturn = true;
    // A context that could not resume away from the screen resumes once the page is back.
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && context && context.state !== "running" && context.state !== "closed")
        void context.resume().catch(() => {});
    });
  }
  // Entering the background interrupts the context; resume it for as long as work holds it.
  current.addEventListener("statechange", () => {
    if (context === current && current.state !== "running" && current.state !== "closed")
      void current.resume().catch(() => {});
  });
  const buffer = current.createBuffer(1, current.sampleRate, current.sampleRate);
  const samples = buffer.getChannelData(0);
  for (let index = 0; index < samples.length; index++)
    samples[index] = Math.sin((2 * Math.PI * TONE_HZ * index) / current.sampleRate) * TONE_GAIN;
  const source = current.createBufferSource();
  source.buffer = buffer;
  source.loop = true;
  source.connect(current.destination);
  source.start();
  void current.resume().catch(() => {});
}

/** Whether the page audio is playing now. */
export const pageAudioHeld = () => context !== null;

function close() {
  lingering = undefined;
  const current = context;
  context = null;
  void current?.close().catch(() => {});
}

/** Keeps the page playing near-silent audio until every holder releases it. */
export function holdPageAudio(): () => void {
  const Context = audioContextConstructor();
  if (!Context) return () => {};
  if (holders++ === 0) {
    clearTimeout(lingering);
    lingering = undefined;
    if (!context) start(Context);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--holders > 0) return;
    if (document.visibilityState === "hidden") lingering = setTimeout(close, LINGER_MS);
    else close();
  };
}
