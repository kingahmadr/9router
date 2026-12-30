import { describe, it, expect, vi, beforeEach } from "vitest";
import "../translator/registerAll.js";

// chatCore → onSaverEvent emission (token-saver stats Phase 1).
// Harness mirrors headroom-chat-core.test.js (mocked executor/logger/stream/usageDb).

const { executeMock } = vi.hoisted(() => ({ executeMock: vi.fn() }));

vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: () => ({ noAuth: true, execute: executeMock }),
}));

vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: async () => ({
    logClientRawRequest: vi.fn(), logRawRequest: vi.fn(), logTargetRequest: vi.fn(),
    logProviderResponse: vi.fn(), logConvertedResponse: vi.fn(), logError: vi.fn(),
  }),
}));

vi.mock("../../open-sse/utils/stream.js", () => ({
  COLORS: { red: "", reset: "" },
  createPassthroughStreamWithLogger: vi.fn(() => new TransformStream()),
  createSSETransformStreamWithLogger: vi.fn(() => new TransformStream()),
}));

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
}));

const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
const { TOKEN_SAVER_HEADER } = await import("../../open-sse/config/runtimeConfig.js");
const { CAVEMAN_PROMPTS } = await import("../../open-sse/rtk/cavemanPrompts.js");

function makeBuildNoise() {
  const lines = [];
  for (let i = 0; i < 200; i++) lines.push(`   Compiling crate_${i} v0.1.${i}`);
  lines.push("    Finished dev [unoptimized] target(s) in 12.3s");
  return lines.join("\n");
}

const toolBody = () => ({
  model: "gpt-4o",
  stream: false,
  messages: [
    { role: "user", content: "run the build" },
    { role: "assistant", tool_calls: [{ id: "call_1", type: "function", function: { name: "build", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "call_1", content: makeBuildNoise() },
  ],
});

const baseOpts = (overrides = {}) => ({
  body: toolBody(),
  modelInfo: { provider: "openai", model: "gpt-4o" },
  credentials: { apiKey: "test-key", providerSpecificData: {} },
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
  connectionId: "test-conn",
  clientRawRequest: { endpoint: "/v1/chat/completions", body: {}, headers: {} },
  rtkEnabled: false,
  headroomEnabled: false,
  cavemanEnabled: false,
  ponytailEnabled: false,
  customPromptEnabled: false,
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  global.fetch = vi.fn(async () => { throw new Error("unexpected fetch"); });
  executeMock.mockResolvedValue({
    response: new Response(JSON.stringify({
      id: "chatcmpl-test",
      object: "chat.completion",
      choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop", index: 0 }],
    }), { status: 200, headers: { "content-type": "application/json" } }),
    url: "https://api.openai.com/v1/chat/completions",
    headers: {},
    transformedBody: null,
  });
});

describe("handleChatCore token-saver stats emission", () => {
  it("emits an rtk event with exact byte deltas when tool output compresses", async () => {
    const onSaverEvent = vi.fn();
    await handleChatCore(baseOpts({ rtkEnabled: true, onSaverEvent }));
    const rtk = onSaverEvent.mock.calls.map((c) => c[0]).find((e) => e.saver === "rtk");
    expect(rtk).toBeDefined();
    expect(rtk.bytesBefore).toBeGreaterThan(rtk.bytesAfter);
    expect(rtk.hits).toBeGreaterThan(0);
    expect(Array.isArray(rtk.filters)).toBe(true);
    expect(rtk.model).toBe("gpt-4o");
    expect(rtk.provider).toBe("openai");
    expect(executeMock).toHaveBeenCalled(); // request completed normally
  });

  it("emits nothing for rtk when disabled", async () => {
    const onSaverEvent = vi.fn();
    await handleChatCore(baseOpts({ rtkEnabled: false, onSaverEvent }));
    expect(onSaverEvent.mock.calls.map((c) => c[0]).find((e) => e.saver === "rtk")).toBeUndefined();
  });

  it.each([
    ["on", { rtkDedupEnabled: true }, true],
    ["off by default", {}, false],
    ["opted out by header", { rtkDedupEnabled: true, clientRawRequest: { endpoint: "/v1/chat/completions", body: {}, headers: { [TOKEN_SAVER_HEADER]: "off" } } }, false],
  ])("duplicate tool results: %s", async (_, overrides, expected) => {
    const onSaverEvent = vi.fn();
    const body = toolBody();
    const content = JSON.stringify({ output: "unique text ".repeat(80), exit_code: 0 });
    body.messages[2].content = content;
    body.messages.push(
      { role: "assistant", tool_calls: [{ id: "call_2", type: "function", function: { name: "build", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_2", content },
    );
    await handleChatCore(baseOpts({ body, rtkEnabled: true, onSaverEvent, ...overrides }));
    const sent = executeMock.mock.calls[0][0].body.messages.filter((m) => m.role === "tool");
    expect(sent[0].content).toBe(content);
    expect(sent[1].content.startsWith("[Duplicate tool result")).toBe(expected);
    const filters = onSaverEvent.mock.calls.flatMap((c) => c[0].filters || []);
    expect(filters.includes("duplicate-result")).toBe(expected);
  });

  it("emits a caveman event with level and promptChars", async () => {
    const onSaverEvent = vi.fn();
    await handleChatCore(baseOpts({ cavemanEnabled: true, cavemanLevel: "lite", onSaverEvent }));
    const ev = onSaverEvent.mock.calls.map((c) => c[0]).find((e) => e.saver === "caveman");
    expect(ev).toBeDefined();
    expect(ev.injected).toBe(true);
    expect(ev.level).toBe("lite");
    expect(ev.promptChars).toBe(CAVEMAN_PROMPTS.lite.length);
    expect(ev.promptTokensEst).toBe(Math.round(CAVEMAN_PROMPTS.lite.length / 4));
  });

  it("emits a customPrompt event with chars and pairs", async () => {
    const onSaverEvent = vi.fn();
    await handleChatCore(baseOpts({
      customPromptEnabled: true,
      customPrompt: "Be terse",
      customPromptPairs: [{ user: "u1", assistant: "a1" }],
      onSaverEvent,
    }));
    const ev = onSaverEvent.mock.calls.map((c) => c[0]).find((e) => e.saver === "customPrompt");
    expect(ev).toBeDefined();
    expect(ev.injected).toBe(true);
    expect(ev.promptChars).toBe("Be terse".length);
    expect(ev.pairs).toBe(1);
  });

  it("respects the per-request opt-out header", async () => {
    const onSaverEvent = vi.fn();
    await handleChatCore(baseOpts({
      rtkEnabled: true,
      cavemanEnabled: true,
      cavemanLevel: "lite",
      clientRawRequest: { endpoint: "/v1/chat/completions", body: {}, headers: { [TOKEN_SAVER_HEADER]: "off" } },
      onSaverEvent,
    }));
    expect(onSaverEvent).not.toHaveBeenCalled();
  });

  it("a throwing onSaverEvent never breaks the request", async () => {
    let threw = false;
    try {
      await handleChatCore(baseOpts({
        rtkEnabled: true,
        cavemanEnabled: true,
        cavemanLevel: "lite",
        onSaverEvent: () => { throw new Error("stats boom"); },
      }));
    } catch {
      threw = true;
    }
    expect(threw).toBe(false);
    expect(executeMock).toHaveBeenCalled();
  });
});
