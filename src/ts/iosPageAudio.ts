// While the app plays its own silent audio, WebKit keeps a page that plays audio
// running in the background. Without it the page is suspended within seconds.
const TONE_HZ = 20;
const TONE_GAIN = 0.002;

type AudioContextConstructor = new () => AudioContext;

let context: AudioContext | null = null;
let holders = 0;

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

/** Whether some work holds the page audio now. */
export const pageAudioHeld = () => context !== null;

/** Keeps the page playing near-silent audio until every holder releases it. */
export function holdPageAudio(): () => void {
  const Context = audioContextConstructor();
  if (!Context) return () => {};
  if (holders++ === 0) start(Context);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--holders > 0) return;
    const current = context;
    context = null;
    void current?.close().catch(() => {});
  };
}
