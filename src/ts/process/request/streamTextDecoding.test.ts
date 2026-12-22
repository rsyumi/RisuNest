import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { fetchNative, textifyReadableStream } from "src/ts/globalApi.svelte";
import { LLMFormat } from "src/ts/model/types";
import { requestClaude } from "./anthropic";
import { requestGoogleCloudVertex } from "./google";
import type { requestDataResponse } from "./request";

const mocks = vi.hoisted(() => ({
  db: { additionalParams: [], customModels: [], google: {}, antiServerOverloads: true, requestRetrys: 1 },
  slept: 0,
}));
vi.mock("src/ts/globalApi.svelte", () => ({
  addFetchLog: vi.fn(),
  fetchNative: vi.fn(),
  globalFetch: vi.fn(),
  textifyReadableStream: vi.fn(),
}));
vi.mock("src/ts/model/modellist", async () => ({
  ...(await import("src/ts/model/types")),
}));
vi.mock("src/ts/observer.svelte", () => ({ registerClaudeObserver: vi.fn() }));
vi.mock("src/ts/storage/database.svelte", () => ({
  getDatabase: () => mocks.db,
  setDatabase: vi.fn(),
}));
vi.mock("src/ts/stores.svelte", () => ({ bodyIntercepterStore: [] }));
vi.mock("src/ts/alert", () => ({ alertError: vi.fn() }));
vi.mock("src/ts/util", () => ({
  base64url: vi.fn(),
  replaceAsync: async (text: string) => text,
  simplifySchema: vi.fn(),
  sleep: async () => {
    if (++mocks.slept > 20) throw new Error("still waiting");
  },
}));
vi.mock("../files/inlays", () => ({
  newInlayMetadata: () => ({}),
  saveInlayedSignature: vi.fn(),
  setInlayAsset: vi.fn(),
  writeInlayImage: vi.fn(),
}));
vi.mock("../templates/jsonSchema", () => ({
  extractJSON: vi.fn(),
  getGeneralJSONSchema: vi.fn(),
}));
vi.mock("../mcp/mcp", () => ({
  callTool: vi.fn(),
  decodeToolCall: vi.fn(),
  encodeToolCall: vi.fn(),
}));

const text = "가나다";

beforeEach(() => {
  mocks.slept = 0;
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

const request = (format: LLMFormat) => ({
  formated: [{ role: "user", content: "synthetic" }],
  bias: {},
  aiModel: "synthetic",
  key: "synthetic-key",
  maxTokens: 16,
  mode: "model",
  useStreaming: true,
  modelInfo: {
    id: "synthetic",
    format,
    flags: [],
    parameters: [],
    internalID: "synthetic-model",
  },
});

async function streamedText(response: requestDataResponse) {
  if (response.type !== "streaming") throw new Error(`Unexpected ${response.type} response`);
  const reader = response.result.getReader();
  let last = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return last;
    last = value["0"];
  }
}

it.each([
  [
    "Anthropic",
    { type: "content_block_delta", delta: { type: "text_delta", text } },
    () => requestClaude(request(LLMFormat.Anthropic) as any),
  ],
  [
    "Google",
    { candidates: [{ content: { parts: [{ text }] } }] },
    () => requestGoogleCloudVertex(request(LLMFormat.GoogleCloud) as any),
  ],
])("keeps a character split across %s stream chunks intact", async (_name, event, send) => {
  const bytes = new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
  const split = bytes.indexOf(new TextEncoder().encode("나")[0]) + 1;
  vi.mocked(fetchNative).mockResolvedValue(new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.subarray(0, split));
      controller.enqueue(bytes.subarray(split));
      controller.close();
    },
  })));

  expect(await streamedText(await send())).toBe(text);
});

const claudeText = (value: string) =>
  `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: value } })}\n\n`;
const overloaded = `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })}\n\n`;

it("ends a Claude reply with the error when the connection drops", async () => {
  let pulls = 0;
  vi.mocked(fetchNative).mockResolvedValue(new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulls++ === 0) controller.enqueue(new TextEncoder().encode(claudeText("Low tide")));
      else controller.error(new Error("connection reset"));
    },
  })));

  await expect(streamedText(await requestClaude(request(LLMFormat.Anthropic) as any)))
    .rejects.toThrow("connection reset");
});

it("asks Claude again after an overload in the middle of a reply", async () => {
  vi.mocked(fetchNative)
    .mockResolvedValueOnce(new Response(claudeText("Low ") + claudeText("tide") + overloaded))
    .mockResolvedValueOnce(new Response(claudeText("High ") + claudeText("water ") + claudeText("mark")));

  expect(await streamedText(await requestClaude(request(LLMFormat.Anthropic) as any))).toBe("High water mark");
});

it("shows why the second request after an overload failed", async () => {
  vi.mocked(fetchNative)
    .mockResolvedValueOnce(new Response(overloaded))
    .mockResolvedValueOnce(new Response("synthetic refusal", { status: 529 }));
  vi.mocked(textifyReadableStream).mockImplementation((stream) => new Response(stream).text());

  expect(await streamedText(await requestClaude(request(LLMFormat.Anthropic) as any))).toBe("synthetic refusal");
});

it("stops asking Claude again while the server stays overloaded", async () => {
  vi.mocked(fetchNative).mockReset().mockImplementation(async () => new Response(overloaded));

  expect(await streamedText(await requestClaude(request(LLMFormat.Anthropic) as any))).toBe("Error:Overloaded");
  expect(fetchNative).toHaveBeenCalledTimes(3);
});

it("shows a Claude overload when overload prevention is off", async () => {
  mocks.db.antiServerOverloads = false;
  onTestFinished(() => { mocks.db.antiServerOverloads = true; });
  vi.mocked(fetchNative).mockResolvedValueOnce(new Response(claudeText("Low tide") + overloaded));

  expect(await streamedText(await requestClaude(request(LLMFormat.Anthropic) as any))).toBe("Low tideError:Overloaded");
});
