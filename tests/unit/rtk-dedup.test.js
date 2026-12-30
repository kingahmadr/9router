import { describe, it, expect } from "vitest";
import { compressMessages } from "../../open-sse/rtk/index.js";

const text = Array.from({ length: 60 }, (_, i) => `svc-${i} ok $& é ${i * 7919}`).join("\n");
const wrapped = (over = {}) => JSON.stringify({ output: text, exit_code: 0, error: null, ...over });
const POINTER = /^\[Duplicate tool result: identical to the earlier \w+ result \(call c1\)/;

const openai = (...contents) => ({
  messages: contents.flatMap((content, i) => [
    { role: "assistant", content: "", tool_calls: [{ id: `c${i + 1}`, type: "function", function: { name: "terminal", arguments: "{}" } }] },
    { role: "tool", tool_call_id: `c${i + 1}`, content },
  ]),
});
const results = (body) => body.messages.filter((m) => m.role === "tool").map((m) => m.content);
const run = (body, dedupe = true) => compressMessages(body, true, { dedupe });

describe("RTK duplicate tool results", () => {
  it("is off unless asked for", () => {
    const body = openai(wrapped(), wrapped());
    compressMessages(body, true);
    expect(results(body)).toEqual([wrapped(), wrapped()]);
  });

  it("does nothing when RTK is disabled", () => {
    const body = openai(wrapped(), wrapped());
    expect(compressMessages(body, false, { dedupe: true })).toBeNull();
    expect(results(body)).toEqual([wrapped(), wrapped()]);
  });

  it("keeps the first copy, points later ones to it, and reports exact stats", () => {
    const body = openai(wrapped(), "short", wrapped(), wrapped());
    const before = results(body).join("").length;
    const stats = run(body);
    const out = results(body);
    expect(out[0]).toBe(wrapped());
    expect(out[1]).toBe("short");
    expect(out[2]).toMatch(POINTER);
    expect(out[3]).toBe(out[2]);
    expect(stats.bytesBefore).toBe(before);
    expect(stats.bytesAfter).toBe(out.join("").length);
    expect(stats.hits.map((h) => h.filter)).toEqual(["duplicate-result", "duplicate-result"]);
  });

  it("a second pass changes nothing", () => {
    const body = openai(wrapped(), wrapped(), wrapped());
    run(body);
    const once = JSON.stringify(body);
    run(body);
    expect(JSON.stringify(body)).toBe(once);
  });

  it("appending a turn never changes earlier results", () => {
    const short = openai(wrapped(), wrapped());
    const long = openai(wrapped(), wrapped(), wrapped());
    run(short);
    run(long);
    expect(results(long).slice(0, 2)).toEqual(results(short));
  });

  it("keeps the remaining copy when the client dropped the first", () => {
    const body = openai(wrapped(), wrapped());
    body.messages.splice(0, 2);
    run(body);
    expect(results(body)).toEqual([wrapped()]);
  });

  it.each([
    ["one character differs", wrapped(), wrapped({ exit_code: 0, note: "x" })],
    ["exit_code is not 0", wrapped({ exit_code: 1 }), wrapped({ exit_code: 1 })],
    ["error is set", wrapped({ error: "boom" }), wrapped({ error: "boom" })],
    ["text is short", "x".repeat(499), "x".repeat(499)],
  ])("leaves results alone when %s", (_, a, b) => {
    const body = openai(a, b);
    run(body);
    expect(results(body)).toEqual([a, b]);
  });

  it("names the tool that produced the first copy", () => {
    const body = openai(wrapped(), wrapped());
    body.messages[2].tool_calls[0].function.name = "process_log";
    run(body);
    expect(results(body)[1]).toContain("earlier terminal result (call c1)");
  });

  it("skips results without a call id", () => {
    const body = openai(text, text);
    for (const m of body.messages) delete m.tool_call_id;
    run(body);
    expect(results(body)).toEqual([text, text]);
  });

  it("Claude: string and array content, is_error skipped", () => {
    const block = (id, content, extra) => ({ type: "tool_result", tool_use_id: id, content, ...extra });
    const body = { messages: [{ role: "user", content: [
      block("c1", text), block("c2", [{ type: "text", text }]), block("c3", text, { is_error: true }),
    ] }] };
    run(body);
    const [a, b, c] = body.messages[0].content;
    expect(a.content).toBe(text);
    expect(b.content[0].text).toMatch(POINTER);
    expect(c.content).toBe(text);
  });

  it("identical parts inside one result are not self-referenced", () => {
    const body = { messages: [{ role: "tool", tool_call_id: "c1", content: [{ type: "text", text }, { type: "text", text }] }] };
    run(body);
    expect(body.messages[0].content.map((p) => p.text)).toEqual([text, text]);
  });

  it("OpenAI Responses: string and array output", () => {
    const body = { input: [
      { type: "function_call_output", call_id: "c1", output: text },
      { type: "function_call_output", call_id: "c2", output: text },
      { type: "function_call_output", call_id: "c3", output: [{ type: "input_text", text }] },
    ] };
    run(body);
    expect(body.input[0].output).toBe(text);
    expect(body.input[1].output).toMatch(POINTER);
    expect(body.input[2].output[0].text).toMatch(POINTER);
  });

  it("Kiro: history and current message, error status skipped", () => {
    const msg = (id, status = "success") => ({ userInputMessage: { userInputMessageContext: {
      toolResults: [{ toolUseId: id, status, content: [{ text }] }],
    } } });
    const body = { conversationState: { history: [msg("c1"), msg("c2", "error")], currentMessage: msg("c3") } };
    const at = (m) => m.userInputMessage.userInputMessageContext.toolResults[0].content[0].text;
    run(body);
    expect(at(body.conversationState.history[0])).toBe(text);
    expect(at(body.conversationState.history[1])).toBe(text);
    expect(at(body.conversationState.currentMessage)).toMatch(POINTER);
  });
});
