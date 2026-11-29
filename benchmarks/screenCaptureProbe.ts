import { invoke } from "@tauri-apps/api/core";
import { getIdentifier } from "@tauri-apps/api/app";
import { platform } from "@tauri-apps/plugin-os";

// Runs the native screen capture command on a synthetic scene in an isolated harness WebView.

type Platform = "macos" | "ios" | "linux";
type Rgba = [number, number, number, number];
type Rect = { x: number; y: number; width: number; height: number };
type Image = { width: number; height: number; data: Uint8ClampedArray; canvas: HTMLCanvasElement };

// Well separated colors: Apple snapshots are color managed, so samples are matched to the nearest entry.
const palette = {
  background: [128, 128, 128],
  red: [200, 40, 40],
  green: [40, 160, 60],
  blue: [40, 70, 200],
  yellow: [230, 200, 40],
  magenta: [190, 50, 170],
  cyan: [40, 190, 200],
  orange: [240, 140, 30],
  white: [255, 255, 255],
  black: [0, 0, 0],
} satisfies Record<string, [number, number, number]>;
type ColorName = keyof typeof palette;
const MAX_CHANNEL_DIFFERENCE = 64;
const CAPTURE_TIMEOUT_MS = 20_000;
const SAMPLE_FRACTIONS = [[0.5, 0.5], [0.2, 0.2], [0.8, 0.2], [0.2, 0.8], [0.8, 0.8]] as const;
const css = (name: ColorName) => `rgb(${palette[name].join(",")})`;

type Check = { name: string; passed: boolean; detail?: unknown };
type Target = { name: string; expected: ColorName; rect: () => Rect };

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const frames = (count = 2) => new Promise<void>(resolve => {
  const step = (left: number) => requestAnimationFrame(() => left > 1 ? step(left - 1) : resolve());
  step(count);
});
const describe = (error: unknown) =>
  typeof error === "string" ? error : error instanceof Error ? error.message : JSON.stringify(error);

function withTimeout<T>(promise: Promise<T>, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), CAPTURE_TIMEOUT_MS); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function guard(expected: Platform) {
  const os = platform();
  if (os !== expected) throw new Error(`Screen capture probe: expected ${expected}, running on ${os}`);
  if (await getIdentifier() !== `io.github.rsyumi.risunest.${os}.bench`)
    throw new Error("Screen capture probe: isolated identifier required");
}

function rectOf(element: Element): Rect {
  const { x, y, width, height } = element.getBoundingClientRect();
  return { x, y, width, height };
}

function nearest(rgba: Rgba): ColorName {
  let best: ColorName = "black";
  let distance = Infinity;
  for (const [name, color] of Object.entries(palette) as [ColorName, number[]][]) {
    const next = color.reduce((sum, channel, index) => sum + (channel - rgba[index]) ** 2, 0);
    if (next < distance) { best = name; distance = next; }
  }
  return best;
}

function matches(rgba: Rgba, expected: ColorName) {
  return nearest(rgba) === expected && palette[expected].every((channel, index) =>
    Math.abs(channel - rgba[index]) <= MAX_CHANNEL_DIFFERENCE);
}

// Averages a 3x3 block so one antialiased or dithered pixel does not decide a sample.
function sample(image: Image, x: number, y: number): Rgba {
  const total = [0, 0, 0, 0];
  let count = 0;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const px = Math.min(image.width - 1, Math.max(0, Math.floor(x) + dx));
      const py = Math.min(image.height - 1, Math.max(0, Math.floor(y) + dy));
      const offset = (py * image.width + px) * 4;
      for (let channel = 0; channel < 4; channel++) total[channel] += image.data[offset + channel];
      count++;
    }
  }
  return total.map(value => Math.round(value / count)) as Rgba;
}

function samplePoints(image: Image, expected: ColorName, points: [number, number][]) {
  const samples = points.map(([x, y]) => sample(image, x, y));
  const passed = samples.every(rgba => matches(rgba, expected));
  return {
    passed,
    detail: {
      expected,
      points: points.map(([x, y]) => [Math.floor(x), Math.floor(y)]),
      samples,
      nearest: samples.map(nearest),
    },
  };
}

// A CSS rectangle mapped into an image whose top-left is at `origin` and that has `scale` pixels per CSS pixel.
function sampleRect(image: Image, rect: Rect, expected: ColorName, origin: { x: number; y: number }, scale: number) {
  return samplePoints(image, expected, SAMPLE_FRACTIONS.map(([fx, fy]) => [
    (rect.x + rect.width * fx - origin.x) * scale,
    (rect.y + rect.height * fy - origin.y) * scale,
  ] as [number, number]));
}

async function decode(blob: Blob): Promise<Image> {
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("2D canvas unavailable for decoding");
  context.drawImage(bitmap, 0, 0);
  bitmap.close();
  const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
  return { width: canvas.width, height: canvas.height, data, canvas };
}

function release(image: Image | null) {
  if (image) image.canvas.width = image.canvas.height = 0;
}

function thumbnail(image: Image) {
  const edge = 160;
  const ratio = edge / Math.max(image.width, image.height);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.width * ratio));
  canvas.height = Math.max(1, Math.round(image.height * ratio));
  canvas.getContext("2d")?.drawImage(image.canvas, 0, 0, canvas.width, canvas.height);
  const url = canvas.toDataURL("image/png");
  canvas.width = canvas.height = 0;
  return url;
}

function solidPng(color: ColorName) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 32;
  const context = canvas.getContext("2d")!;
  context.fillStyle = css(color);
  context.fillRect(0, 0, 32, 32);
  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("Synthetic PNG encoding failed")), "image/png"));
}

// Integer CSS pixel boxes on an opaque full-viewport layer, so the page underneath never shows.
async function mountScene() {
  // No scrollbar may cover the layer's edge.
  const scrolling = [document.documentElement.style.overflow, document.body.style.overflow];
  document.documentElement.style.overflow = document.body.style.overflow = "hidden";
  window.scrollTo(0, 0);
  const width = innerWidth;
  const height = innerHeight;
  const overlay = document.createElement("div");
  overlay.style.cssText = `position:fixed;left:0;top:0;width:${width}px;height:${height}px;margin:0;padding:0;`
    + `border:0;overflow:hidden;z-index:2147483000;background:${css("background")}`;
  const place = <T extends HTMLElement>(element: T, left: number, top: number, boxWidth: number, boxHeight: number) => {
    // The style-change check allows two frames, so no product rule may animate a box.
    element.style.cssText = `position:absolute;display:block;margin:0;padding:0;border:0;left:${left}px;top:${top}px;`
      + `width:${boxWidth}px;height:${boxHeight}px;max-width:none;max-height:none;transition:none;animation:none`;
    overlay.append(element);
    return element;
  };
  const box = (color: ColorName, left: number, top: number, boxWidth: number, boxHeight: number) => {
    const element = place(document.createElement("div"), left, top, boxWidth, boxHeight);
    element.style.background = css(color);
    return element;
  };
  const px = (fraction: number, of: number) => Math.round(fraction * of);
  const blockA = box("red", px(0.06, width), px(0.08, height), px(0.22, width), px(0.16, height));
  const blockB = box("green", px(0.39, width), px(0.42, height), px(0.22, width), px(0.16, height));
  const edgeWidth = px(0.18, width);
  const edgeHeight = px(0.12, height);
  const edge = box("blue", width - edgeWidth, height - edgeHeight, edgeWidth, edgeHeight);
  const canvasWidth = px(0.26, width);
  const canvasHeight = px(0.16, height);
  const canvas = place(document.createElement("canvas"), px(0.06, width), px(0.6, height), canvasWidth, canvasHeight);
  canvas.width = Math.round(canvasWidth * devicePixelRatio);
  canvas.height = Math.round(canvasHeight * devicePixelRatio);
  const drawing = canvas.getContext("2d")!;
  drawing.fillStyle = css("yellow");
  drawing.fillRect(0, 0, canvas.width / 2, canvas.height);
  drawing.fillStyle = css("magenta");
  drawing.fillRect(canvas.width / 2, 0, canvas.width - canvas.width / 2, canvas.height);
  const imageUrl = URL.createObjectURL(await solidPng("cyan"));
  const image = place(document.createElement("img"), px(0.66, width), px(0.08, height), px(0.24, width), px(0.16, height));
  image.alt = "";
  image.src = imageUrl;
  document.body.append(overlay);
  await image.decode();
  const canvasHalf = (side: 0 | 1) => () => {
    const rect = rectOf(canvas);
    return { x: rect.x + side * rect.width / 2, y: rect.y, width: rect.width / 2, height: rect.height };
  };
  // Between block A and the image, where nothing is drawn.
  const backgroundRect = { x: px(0.34, width), y: px(0.1, height), width: px(0.26, width), height: px(0.12, height) };
  const blockATarget: Target = { name: "block-a", expected: "red", rect: () => rectOf(blockA) };
  const targets: Target[] = [
    blockATarget,
    { name: "block-b", expected: "green", rect: () => rectOf(blockB) },
    { name: "block-edge", expected: "blue", rect: () => rectOf(edge) },
    { name: "canvas-left", expected: "yellow", rect: canvasHalf(0) },
    { name: "canvas-right", expected: "magenta", rect: canvasHalf(1) },
    { name: "image", expected: "cyan", rect: () => rectOf(image) },
    { name: "background", expected: "background", rect: () => backgroundRect },
  ];
  return {
    overlay, targets, blockB, edge,
    recolorBlockA(color: ColorName) {
      blockA.style.background = css(color);
      blockATarget.expected = color;
      return blockATarget;
    },
    remove() {
      overlay.remove();
      URL.revokeObjectURL(imageUrl);
      [document.documentElement.style.overflow, document.body.style.overflow] = scrolling;
    },
  };
}

export async function runScreenCaptureProbe(expectedPlatform: Platform) {
  await guard(expectedPlatform);
  const checks: Check[] = [];
  const captures: Record<string, unknown>[] = [];
  const record = (name: string, passed: boolean, detail?: unknown) =>
    checks.push(detail === undefined ? { name, passed } : { name, passed, detail });
  const visual = window.visualViewport;
  const viewport = {
    width: innerWidth, height: innerHeight, devicePixelRatio,
    visualViewport: visual ? { width: visual.width, height: visual.height, scale: visual.scale } : null,
    visibilityState: document.visibilityState,
  };

  async function capture(name: string, region: Rect | null) {
    const started = performance.now();
    const response: unknown = await withTimeout(invoke("screen_capture_snapshot", { region, pixelRatio: devicePixelRatio }),
      `${name}: capture did not finish within ${CAPTURE_TIMEOUT_MS} ms`);
    const elapsedMs = performance.now() - started;
    const responseType = response instanceof ArrayBuffer ? "ArrayBuffer"
      : ArrayBuffer.isView(response) ? response.constructor.name : Array.isArray(response) ? "Array" : typeof response;
    const entry: Record<string, unknown> = { name, region, elapsedMs, responseType };
    captures.push(entry);
    // The host wraps the response in a Blob, which needs binary data.
    if (!(response instanceof ArrayBuffer) && !ArrayBuffer.isView(response))
      throw new Error(`${name}: capture returned ${responseType}, not binary data`);
    const bytes = response instanceof ArrayBuffer ? new Uint8Array(response)
      : new Uint8Array(response.buffer, response.byteOffset, response.byteLength).slice();
    entry.bytes = bytes.byteLength;
    const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (!signature.every((value, index) => bytes[index] === value)) throw new Error(`${name}: capture is not a PNG`);
    const image = await decode(new Blob([bytes], { type: "image/png" }));
    entry.width = image.width;
    entry.height = image.height;
    return image;
  }

  async function attempt(name: string, region: Rect | null) {
    try {
      const image = await capture(name, region);
      record(`${name}/capture`, true);
      return image;
    } catch (error) {
      record(`${name}/capture`, false, { error: describe(error) });
      return null;
    }
  }

  const scene = await mountScene();
  let preview: string | null = null;
  let host: Record<string, unknown> = { status: "skipped", reason: "the native full capture failed" };
  let video: Record<string, unknown> = { status: "skipped", reason: "the native full capture failed" };
  try {
    await frames();
    await pause(100);
    const full = await attempt("full", null);
    if (full) {
      const scale = full.width / innerWidth;
      const imageAspect = full.width / full.height;
      const viewportAspect = innerWidth / innerHeight;
      record("full/aspect", Math.abs(imageAspect - viewportAspect) / viewportAspect <= 0.01,
        { image: [full.width, full.height], viewport: [innerWidth, innerHeight] });
      record("full/device-pixels", Math.abs(scale - devicePixelRatio) / devicePixelRatio <= 0.02,
        { scale, devicePixelRatio });
      for (const target of scene.targets) {
        const result = sampleRect(full, target.rect(), target.expected, { x: 0, y: 0 }, scale);
        record(`full/${target.name}`, result.passed, result.detail);
      }
      preview = thumbnail(full);
      release(full);

      for (const [name, element, expected] of [
        ["region-center", scene.blockB, "green"],
        ["region-edge", scene.edge, "blue"],
      ] as const) {
        const rect = rectOf(element);
        const image = await attempt(name, rect);
        if (!image) continue;
        const expectedSize = [rect.width * scale, rect.height * scale];
        record(`${name}/size`, Math.abs(image.width - expectedSize[0]) <= 2 && Math.abs(image.height - expectedSize[1]) <= 2,
          { image: [image.width, image.height], expected: expectedSize });
        // Corners against the gray surround show a shifted or oversized crop that the center alone would pass.
        const inset = (size: number) => Math.max(3, Math.round(size * 0.04));
        const [left, top] = [inset(image.width), inset(image.height)];
        const [right, bottom] = [image.width - 1 - left, image.height - 1 - top];
        const result = samplePoints(image, expected, [
          [image.width / 2, image.height / 2], [left, top], [right, top], [left, bottom], [right, bottom],
        ]);
        record(`${name}/content`, result.passed, result.detail);
        release(image);
      }

      const recolored = scene.recolorBlockA("cyan");
      await frames();
      const changed = await attempt("style-change", null);
      if (changed) {
        const result = sampleRect(changed, recolored.rect(), "cyan", { x: 0, y: 0 }, changed.width / innerWidth);
        record("style-change/block-a", result.passed, result.detail);
        release(changed);
      }

      host = await hostPath(scene.targets, record);
    }

    for (const [name, region, reason] of [
      ["invalid-region/left", { x: -1, y: 0, width: 10, height: 10 }, "capture-invalid-region"],
      ["invalid-region/empty", { x: 0, y: 0, width: 0, height: 10 }, "capture-invalid-region"],
      // Past the far edge, where a page whose viewport size rounds up can place a target.
      ["outside", { x: innerWidth + 1, y: 0, width: 10, height: 10 }, "capture-outside"],
    ] as const) {
      try {
        await withTimeout(invoke("screen_capture_snapshot", { region, pixelRatio: devicePixelRatio }), `${name}: no answer`);
        record(name, false, { resolved: true });
      } catch (error) {
        record(name, describe(error) === reason, { error: describe(error) });
      }
    }
    // Last, since it is the only step that plays media.
    if (full) video = await videoDiagnostic(scene.overlay, capture);
  } finally {
    scene.remove();
  }
  return {
    schema: "synthetic-screen-capture-v1",
    platform: expectedPlatform,
    passed: checks.every(check => check.passed),
    failed: checks.filter(check => !check.passed).map(check => check.name),
    viewport,
    captures,
    checks,
    host,
    video,
    preview,
  };
}

// The product host path with a stub plugin context; the image is checked against the live boxes.
async function hostPath(targets: Target[], record: (name: string, passed: boolean, detail?: unknown) => void) {
  let module: typeof import("../src/ts/plugins/risunestScreenCapture");
  try {
    module = await import("../src/ts/plugins/risunestScreenCapture");
  } catch (error) {
    record("host/import", false, { error: describe(error) });
    return { status: "failed" };
  }
  const iframe = document.createElement("iframe");
  iframe.style.display = "none";
  document.body.append(iframe);
  const lifetime = new AbortController();
  const started = performance.now();
  try {
    const capture = module.createRisunestScreenCapture({
      pluginName: "synthetic-screen-capture-probe",
      iframe,
      resolveElement: value => value instanceof HTMLElement ? value : null,
      hasMainDomPermission: async () => true,
      hasScreenCapturePermission: async () => true,
      hasFetchLogsPermission: async () => false,
      lifetimeSignal: lifetime.signal,
    });
    let answer: {
      mimeType: string; base64: string; width: number; height: number; region: Rect; scale: number;
      clipped: boolean; settled: boolean; callerWindow: Rect | null;
    } | null;
    try {
      answer = await withTimeout(capture.captureScreen(null, { format: "png" }) as Promise<typeof answer>,
        "host: captureScreen did not finish");
    } catch (error) {
      // The host module may still be the unimplemented stub in this build.
      if (/not implemented yet/.test(describe(error))) return { status: "not-implemented" };
      record("host/capture", false, { error: describe(error) });
      return { status: "failed" };
    }
    const elapsedMs = performance.now() - started;
    if (!answer || answer.mimeType !== "image/png" || typeof answer.base64 !== "string") {
      record("host/capture", false, { answer: answer && { ...answer, base64: typeof answer.base64 } });
      return { status: "failed", elapsedMs };
    }
    const { base64, ...summary } = answer;
    const bytes = Uint8Array.from(atob(base64), character => character.charCodeAt(0));
    const image = await decode(new Blob([bytes], { type: answer.mimeType }));
    record("host/capture", true);
    record("host/size", image.width === answer.width && image.height === answer.height
      && Math.abs(answer.region.width * answer.scale - answer.width) <= 2
      && Math.abs(answer.region.height * answer.scale - answer.height) <= 2,
      { image: [image.width, image.height], answer: summary });
    for (const target of targets) {
      const result = sampleRect(image, target.rect(), target.expected, answer.region, answer.scale);
      record(`host/${target.name}`, result.passed, result.detail);
    }
    release(image);
    return { status: "checked", elapsedMs, bytes: bytes.byteLength, ...summary };
  } catch (error) {
    record("host/capture", false, { error: describe(error) });
    return { status: "failed" };
  } finally {
    lifetime.abort();
    iframe.remove();
  }
}

// Whether a playing video frame is in the snapshot. Diagnostic only: it records what each WebView draws.
async function videoDiagnostic(overlay: HTMLElement, capture: (name: string, region: Rect | null) => Promise<Image>) {
  const source = document.createElement("canvas");
  if (typeof source.captureStream !== "function") return { status: "unavailable", reason: "canvas captureStream" };
  source.width = source.height = 64;
  const context = source.getContext("2d")!;
  let running = true;
  const paint = () => {
    if (!running) return;
    context.fillStyle = css("orange");
    context.fillRect(0, 0, 64, 64);
    requestAnimationFrame(paint);
  };
  paint();
  const stream = source.captureStream(30);
  const element = document.createElement("video");
  element.muted = true;
  element.playsInline = true;
  element.setAttribute("playsinline", "");
  element.style.cssText = `position:absolute;display:block;max-width:none;margin:0;padding:0;border:0;left:${Math.round(innerWidth * 0.4)}px;`
    + `top:${Math.round(innerHeight * 0.72)}px;width:${Math.round(innerWidth * 0.2)}px;height:${Math.round(innerHeight * 0.12)}px;`
    + "object-fit:fill;background:black";
  element.srcObject = stream;
  overlay.append(element);
  try {
    const played = await Promise.race([
      element.play().then(() => "playing", error => `play rejected: ${describe(error)}`),
      pause(3000).then(() => "play timed out"),
    ]);
    const deadline = performance.now() + 3000;
    while (element.readyState < 2 && performance.now() < deadline) await pause(50);
    await frames();
    const image = await capture("video", null);
    const rect = rectOf(element);
    const result = sampleRect(image, rect, "orange", { x: 0, y: 0 }, image.width / innerWidth);
    release(image);
    return { status: "checked", played, readyState: element.readyState, drawn: result.passed, ...result.detail };
  } catch (error) {
    return { status: "failed", error: describe(error) };
  } finally {
    running = false;
    stream.getTracks().forEach(track => track.stop());
    element.remove();
  }
}
