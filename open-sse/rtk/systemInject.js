// Shared system-prompt injector: appends an instruction into the system message of
// the final request body, dispatching by format so it works for translated and
// native-passthrough flows. Used by caveman.js and ponytail.js.
//
// Every entry point returns a status object (additive — callers may ignore it):
//   { injected: boolean, promptChars: number, reason?: "deduped"|"noop"|"error"|"empty" }
// `promptChars` is the length of the injected prompt segment (stable across
// formats), not of the resulting system field.

import { FORMATS } from "../translator/formats.js";
import { CLAUDE_SYSTEM_PROMPT } from "../config/appConstants.js";
import { OPENAI_BLOCK, CLAUDE_BLOCK, RESPONSES_ITEM } from "../translator/schema/blocks.js";
import { ROLE } from "../translator/schema/roles.js";

const SEP = "\n\n";

const appliedStatus = (prompt) => ({ injected: true, promptChars: prompt.length });
const dedupedStatus = (prompt) => ({ injected: false, promptChars: prompt.length, reason: "deduped" });
const noopStatus = (prompt) => ({ injected: false, promptChars: prompt.length, reason: "noop" });

export function injectSystemPrompt(body, format, prompt) {
  try {
    if (!body || !prompt) return { injected: false, promptChars: 0, reason: "empty" };
    if (typeof body !== "object") return { injected: false, promptChars: 0, reason: "noop" };

    // Kiro wire shape is unique (conversationState) — handle directly.
    if (isKiroBody(body) || format === FORMATS.KIRO) {
      return injectKiroSystem(body, prompt);
    }

    // Claude/Gemini own a dedicated system field, yet their bodies also carry
    // messages[]/contents[] — decide by format label before the shape sniff below.
    // Anthropic rejects a "system" role inside messages[] (no such input role).
    if (format === FORMATS.CLAUDE) {
      return injectClaudeSystem(body, prompt);
    }
    if (format === FORMATS.GEMINI || format === FORMATS.GEMINI_CLI
      || format === FORMATS.VERTEX || format === FORMATS.ANTIGRAVITY) {
      // Antigravity wraps Gemini shape in body.request → injectGeminiSystem handles it
      return injectGeminiSystem(body, prompt);
    }

    // Dispatch by actual wire shape for OpenAI-shaped formats.
    // instructions string takes precedence; messages[] means Chat; input[] means Responses.
    if (typeof body.instructions === "string") {
      return injectInstructionsSystem(body, prompt);
    }
    if (Array.isArray(body.messages)) {
      return injectChatSystem(body, prompt);
    }
    if (Array.isArray(body.input)) {
      // Responses input[]: empty array already normalized elsewhere; string stays untouched here
      return injectResponsesInputSystem(body, prompt);
    }
    if (typeof body.input === "string") {
      // string input must stay untouched
      return noopStatus(prompt);
    }

    // OpenAI-shaped but no array (e.g. empty body) — no-op
    return noopStatus(prompt);
  } catch (_) {
    // fail-open
    return { injected: false, promptChars: 0, reason: "error" };
  }
}

function isKiroBody(body) {
  if (!body || typeof body !== "object") return false;
  const cs = body.conversationState;
  if (!cs || typeof cs !== "object") return false;
  // A top-level `systemPrompt` used to be the marker, but the Kiro translator no
  // longer emits it (kiro.dev rejects the field), so gate on the turn shape.
  const historyTurn = Array.isArray(cs.history)
    && cs.history.some(it => it && (it.userInputMessage || it.assistantResponseMessage));
  return historyTurn || !!(cs.currentMessage && cs.currentMessage.userInputMessage);
}

// Exact idempotency: prompt present as its own SEP-delimited segment (or the
// whole string), not as a substring of unrelated text.
function hasPrompt(haystack, prompt) {
  if (!haystack || typeof haystack !== "string") return false;
  if (haystack === prompt) return true;
  return haystack.split(SEP).includes(prompt);
}

function dedupStringAppend(curr, prompt) {
  if (!curr) return prompt;
  if (hasPrompt(curr, prompt)) return curr;
  return `${curr}${SEP}${prompt}`;
}

// ---- OpenAI instructions string ----
function injectInstructionsSystem(body, prompt) {
  try {
    const curr = body.instructions;
    if (typeof curr !== "string") return noopStatus(prompt);
    if (hasPrompt(curr, prompt)) return dedupedStatus(prompt);
    const next = curr ? `${curr}${SEP}${prompt}` : prompt;
    try { body.instructions = next; } catch (_) { /* frozen/proxy fail-open */ return noopStatus(prompt); }
    return appliedStatus(prompt);
  } catch (_) { return noopStatus(prompt); }
}

// ---- Chat messages[] ----
function injectChatSystem(body, prompt) {
  try {
    const arr = body.messages;
    if (!Array.isArray(arr)) return noopStatus(prompt);
    // Exact idempotency: scan existing system/developer content for full prompt
    if (containsPromptInMessages(arr, prompt)) return dedupedStatus(prompt);
    let idx = -1;
    try { idx = arr.findIndex(m => m && (m.role === ROLE.SYSTEM || m.role === ROLE.DEVELOPER)); } catch (_) { return noopStatus(prompt); }
    if (idx >= 0) {
      return appendToChatMessage(arr[idx], prompt);
    }
    // create typed system message at index 0; fail-open on frozen/proxy
    try { arr.unshift({ role: ROLE.SYSTEM, content: prompt }); } catch (_) { return noopStatus(prompt); }
    return appliedStatus(prompt);
  } catch (_) { return noopStatus(prompt); }
}

function containsPromptInMessages(arr, prompt) {
  try {
    for (const m of arr) {
      if (!m || (m.role !== ROLE.SYSTEM && m.role !== ROLE.DEVELOPER)) continue;
      const c = m.content;
      if (typeof c === "string" && hasPrompt(c, prompt)) return true;
      if (Array.isArray(c)) {
        for (const part of c) {
          if (part && typeof part.text === "string" && hasPrompt(part.text, prompt)) return true;
        }
      }
    }
  } catch (_) {}
  return false;
}

function appendToChatMessage(msg, prompt) {
  try {
    if (!msg || typeof msg !== "object") return noopStatus(prompt);
    const c = msg.content;
    if (typeof c === "string") {
      const next = dedupStringAppend(c, prompt);
      if (next === c) return dedupedStatus(prompt);
      // avoid partial mutation: try assignment, bail if setter throws
      try { msg.content = next; } catch (_) { return noopStatus(prompt); }
      return appliedStatus(prompt);
    }
    if (Array.isArray(c)) {
      // already deduped at message level; but guard block-level too
      try {
        if (c.some(b => b && b.text === prompt)) return dedupedStatus(prompt);
      } catch (_) { /* fall through to push, as before */ }
      try { c.push({ type: OPENAI_BLOCK.TEXT, text: prompt }); } catch (_) { return noopStatus(prompt); }
      return appliedStatus(prompt);
    }
    try { msg.content = prompt; } catch (_) { return noopStatus(prompt); }
    return appliedStatus(prompt);
  } catch (_) { return noopStatus(prompt); }
}

// ---- Responses input[] ----
function injectResponsesInputSystem(body, prompt) {
  try {
    const arr = body.input;
    if (!Array.isArray(arr)) return noopStatus(prompt);
    // instructions already handled above
    if (containsPromptInResponsesInput(arr, prompt)) return dedupedStatus(prompt);
    // find system/developer message items only (type === message)
    let idx = -1;
    try {
      idx = arr.findIndex(m => m && m.type === RESPONSES_ITEM.MESSAGE && (m.role === ROLE.SYSTEM || m.role === ROLE.DEVELOPER));
    } catch (_) { return noopStatus(prompt); }
    if (idx >= 0) {
      return appendToResponsesMessage(arr[idx], prompt);
    }
    const msg = { type: RESPONSES_ITEM.MESSAGE, role: ROLE.SYSTEM, content: [{ type: RESPONSES_ITEM.INPUT_TEXT, text: prompt }] };
    try { arr.unshift(msg); } catch (_) { return noopStatus(prompt); }
    return appliedStatus(prompt);
  } catch (_) { return noopStatus(prompt); }
}

function containsPromptInResponsesInput(arr, prompt) {
  try {
    for (const item of arr) {
      if (!item || item.type !== RESPONSES_ITEM.MESSAGE) continue;
      if (item.role !== ROLE.SYSTEM && item.role !== ROLE.DEVELOPER) continue;
      const c = item.content;
      if (typeof c === "string" && hasPrompt(c, prompt)) return true;
      if (Array.isArray(c)) {
        for (const part of c) {
          if (part && typeof part.text === "string" && hasPrompt(part.text, prompt)) return true;
        }
      }
    }
  } catch (_) {}
  return false;
}

function appendToResponsesMessage(msg, prompt) {
  try {
    if (!msg || typeof msg !== "object") return noopStatus(prompt);
    const c = msg.content;
    if (typeof c === "string") {
      const next = dedupStringAppend(c, prompt);
      if (next === c) return dedupedStatus(prompt);
      try { msg.content = next; } catch (_) { return noopStatus(prompt); }
      return appliedStatus(prompt);
    }
    if (Array.isArray(c)) {
      try { if (c.some(b => b && b.text === prompt)) return dedupedStatus(prompt); } catch (_) { /* fall through to push, as before */ }
      try { c.push({ type: RESPONSES_ITEM.INPUT_TEXT, text: prompt }); } catch (_) { return noopStatus(prompt); }
      return appliedStatus(prompt);
    }
    try { msg.content = [{ type: RESPONSES_ITEM.INPUT_TEXT, text: prompt }]; } catch (_) { return noopStatus(prompt); }
    return appliedStatus(prompt);
  } catch (_) { return noopStatus(prompt); }
}

// ---- Claude ----
function injectClaudeSystem(body, prompt) {
  try {
    const sys = body.system;
    if (typeof sys === "string") {
      if (hasPrompt(sys, prompt)) return dedupedStatus(prompt);
      const next = sys.length > 0 ? `${sys}${SEP}${prompt}` : prompt;
      try { body.system = next; } catch (_) { return noopStatus(prompt); }
      return appliedStatus(prompt);
    }
    if (Array.isArray(sys)) {
      try { if (sys.some(b => b && b.text === prompt)) return dedupedStatus(prompt); } catch (_) { /* fall through to splice, as before */ }
      const block = { type: CLAUDE_BLOCK.TEXT, text: prompt };
      let lastCacheIdx = -1;
      try {
        for (let i = sys.length - 1; i >= 0; i--) {
          if (sys[i]?.cache_control) { lastCacheIdx = i; break; }
        }
      } catch (_) {}
      let insertAt = lastCacheIdx >= 0 ? lastCacheIdx : sys.length;
      // OAuth-backed Anthropic nodes reject Opus/Sonnet unless system[0] is the
      // Claude Code identity line. With a single cached block the splice index
      // is 0, so inserting there moves the identity to system[1] and yields a
      // bare 429 (#5756). Keep the identity first.
      try {
        if (typeof sys[insertAt]?.text === "string"
          && sys[insertAt].text.startsWith(CLAUDE_SYSTEM_PROMPT)) insertAt += 1;
      } catch (_) {}
      try { sys.splice(insertAt, 0, block); } catch (_) { return noopStatus(prompt); }
      return appliedStatus(prompt);
    }
    // absent/null
    try { body.system = prompt; } catch (_) { return noopStatus(prompt); }
    return appliedStatus(prompt);
  } catch (_) { return noopStatus(prompt); }
}

// ---- Gemini ----
function injectGeminiSystem(body, prompt) {
  try {
    let target = body;
    try {
      if (body.request && typeof body.request === "object") target = body.request;
    } catch (_) {}
    let useSnake = false;
    try { useSnake = Object.prototype.hasOwnProperty.call(target, "system_instruction"); } catch (_) {}
    const key = useSnake ? "system_instruction" : "systemInstruction";
    let sys;
    try { sys = target[key]; } catch (_) { sys = undefined; }
    if (sys && Array.isArray(sys.parts)) {
      try { if (sys.parts.some(p => p && p.text === prompt)) return dedupedStatus(prompt); } catch (_) { /* fall through to push, as before */ }
      try { sys.parts.push({ text: prompt }); } catch (_) { return noopStatus(prompt); }
      return appliedStatus(prompt);
    }
    try { target[key] = { parts: [{ text: prompt }] }; } catch (_) { return noopStatus(prompt); }
    return appliedStatus(prompt);
  } catch (_) { return noopStatus(prompt); }
}

// ---- Kiro ----
// The prompt is appended to the first user turn's content — the same place the
// Kiro translator already mirrors the system text via its contentPrefix.
//
// A top-level `systemPrompt` is deliberately NOT written: the kiro.dev gateway
// answers any body carrying that field with
//   400 {"message":"Improperly formed request.","reason":"REQUEST_BODY_INVALID"}
// The translator stopped emitting it in v0.5.59, but this injector kept adding
// it back, so every kr/ model failed whenever an RTK prompt (caveman, ponytail)
// was active.
function injectKiroSystem(body, prompt) {
  try {
    const cs = body.conversationState;
    let targetMsg = null;
    const hist = Array.isArray(cs?.history) ? cs.history : null;
    if (hist) {
      for (const item of hist) {
        if (item && item.userInputMessage) { targetMsg = item.userInputMessage; break; }
      }
    }
    if (!targetMsg && cs?.currentMessage?.userInputMessage) {
      targetMsg = cs.currentMessage.userInputMessage;
    }
    if (!targetMsg) return noopStatus(prompt);

    const content = typeof targetMsg.content === "string" ? targetMsg.content : "";
    const next = dedupStringAppend(content, prompt);
    if (next === content) return dedupedStatus(prompt); // already injected — idempotent across retries
    try { targetMsg.content = next; } catch (_) { /* frozen/proxy fail-open */ return noopStatus(prompt); }
    return appliedStatus(prompt);
  } catch (_) { return noopStatus(prompt); }
}
