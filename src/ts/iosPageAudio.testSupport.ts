/** A Web Audio context that records the loop the page plays, for pages tested without WebKit. */
export class FakeAudioContext extends EventTarget {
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
