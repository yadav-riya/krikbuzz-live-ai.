'use strict';

const { chatCompletion } = require('./llm');

const SYSTEM_PROMPT = [
  'You write a single short cricket commentary line for exactly one delivery.',
  'Use only the fields in the supplied JSON; treat them as the complete source of truth.',
  'Do not invent a score, statistics, player, venue, crowd reaction, or match context.',
  'Describe extras accurately: totalRuns includes extras, batterRuns does not.',
  'For a wicket, use the supplied batter, bowler, and dismissal only.',
  'Do not include digits or numeric statistics. Output one plain-text line only.',
].join(' ');

function validateLine(raw) {
  if (typeof raw !== 'string' || /[\r\n\d\x00-\x1f]/.test(raw)) return null;
  const line = raw.trim().replace(/^['"“”]+|['"“”]+$/g, '').replace(/\s+/g, ' ');
  if (!line || line.length > 180) return null;
  // Reject structured output and multi-line/model-prefixed responses; the UI expects one sentence.
  if (/[{}<>]/.test(line) || /^(commentary|answer)\s*:/i.test(line)) return null;
  return line;
}

async function generateCommentary(ball) {
  if (!process.env.GROQ_API_KEY || !ball) return null;
  const source = {
    batter: ball.batter,
    bowler: ball.bowler,
    batterRuns: ball.batterRuns,
    totalRuns: ball.totalRuns,
    wicket: ball.wicket,
    dismissal: ball.dismissal,
    extraType: ball.extraType,
  };
  const raw = await chatCompletion({
    system: SYSTEM_PROMPT,
    user: JSON.stringify(source),
    maxTokens: 55,
  });
  return validateLine(raw);
}

module.exports = { generateCommentary, validateLine, SYSTEM_PROMPT };
