'use strict';

// Minimal OpenAI-compatible chat client (Groq by default). Every failure returns null, so
// callers can always fall back to deterministic behaviour. Reads env on each call.
async function chatCompletion({ system, user, maxTokens = 60 }) {
  const key = process.env.GROQ_API_KEY;
  if (!key) return null;
  const base = (process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1').replace(/\/$/, '');
  const timeoutMs = Number(process.env.LLM_TIMEOUT_MS || 1500);
  try {
    const r = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: process.env.GROQ_MODEL || 'llama-3.1-8b-instant',
        temperature: 0,
        max_tokens: maxTokens,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
    });
    if (!r.ok) return null;
    const j = await r.json();
    const content = j.choices?.[0]?.message?.content;
    return typeof content === 'string' ? content : null;
  } catch {
    return null;
  }
}

module.exports = { chatCompletion };
