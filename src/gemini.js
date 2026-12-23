// Gemini fallback for the booking agent. The conversation is always stored in the Claude
// (Anthropic) message format; this module converts it to Gemini's format for one call and
// converts Gemini's answer back, so a chat can switch provider at any turn.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_MODEL = 'gemini-pro-latest';
// Gemini 3+ checks "thought signatures" on function calls. Calls that came from Claude have none;
// this documented placeholder tells Gemini to skip the check for them.
const SKIP_SIGNATURE = 'skip_thought_signature_validator';

function config() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'api.json'), 'utf8'));
  } catch (_) { return {}; }
}

function geminiKey() {
  return process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || config().googleKey || '';
}

function geminiModel() {
  return process.env.GEMINI_MODEL || config().geminiModel || DEFAULT_MODEL;
}

// Claude-format messages -> Gemini contents. `signatures` maps tool_use id -> thoughtSignature.
function toContents(messages, signatures) {
  const toolNames = {};
  const contents = [];
  for (const m of messages) {
    const role = m.role === 'assistant' ? 'model' : 'user';
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : (m.content || []);
    const parts = [];
    for (const b of blocks) {
      if (b.type === 'text' && b.text) parts.push({ text: b.text });
      else if (b.type === 'tool_use') {
        toolNames[b.id] = b.name;
        parts.push({ functionCall: { name: b.name, args: b.input || {} }, thoughtSignature: signatures[b.id] || SKIP_SIGNATURE });
      } else if (b.type === 'tool_result') {
        let response;
        const raw = typeof b.content === 'string' ? b.content
          : (b.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
        try { response = JSON.parse(raw); } catch (_) { response = { result: raw }; }
        if (!response || typeof response !== 'object' || Array.isArray(response)) response = { result: response };
        parts.push({ functionResponse: { name: toolNames[b.tool_use_id] || 'unknown', response } });
      }
      // thinking / redacted_thinking blocks are Claude-only and are dropped
    }
    if (!parts.length) continue;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts); // Gemini wants alternating roles
    else contents.push({ role, parts });
  }
  return contents;
}

// One Gemini call. Returns a Claude-shaped { content, stop_reason } so the agent loop treats both alike.
async function createMessage({ system, tools, messages, maxTokens, signatures }) {
  const key = geminiKey();
  if (!key) throw new Error('No Gemini API key (set GEMINI_API_KEY or "googleKey" in config/api.json)');

  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: toContents(messages, signatures),
    tools: [{
      functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.input_schema })),
    }],
    generationConfig: { maxOutputTokens: maxTokens },
  };

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiModel())}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`Gemini ${res.status}: ${(data.error && data.error.message) || res.statusText}`);
    err.status = res.status;
    throw err;
  }

  const cand = (data.candidates || [])[0];
  if (!cand) {
    const reason = data.promptFeedback && data.promptFeedback.blockReason;
    return { content: [], stop_reason: reason ? 'refusal' : 'end_turn' };
  }

  const content = [];
  for (const p of (cand.content && cand.content.parts) || []) {
    if (p.thought) continue; // thought summaries are not part of the reply
    if (p.functionCall) {
      const id = 'toolu_gm_' + crypto.randomBytes(9).toString('hex');
      if (p.thoughtSignature) signatures[id] = p.thoughtSignature;
      content.push({ type: 'tool_use', id, name: p.functionCall.name, input: p.functionCall.args || {} });
    } else if (p.text) {
      content.push({ type: 'text', text: p.text });
    }
  }

  let stop_reason = 'end_turn';
  if (content.some((b) => b.type === 'tool_use')) stop_reason = 'tool_use';
  else if (/SAFETY|PROHIBITED|BLOCKLIST|SPII/.test(cand.finishReason || '')) stop_reason = 'refusal';
  else if (cand.finishReason === 'MAX_TOKENS') stop_reason = 'max_tokens';
  return { content, stop_reason };
}

module.exports = { createMessage, geminiKey, geminiModel };
