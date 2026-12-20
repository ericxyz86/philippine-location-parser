/**
 * Shared OpenAI model settings for every LLM call in the app.
 *
 * GPT-4.1 mini is retired by OpenAI on 2027-01-14. GPT-6 Luna is OpenAI's
 * named replacement. It is a reasoning model (default effort "medium"), so we
 * run it with reasoning effort "none" to keep the old latency, cost and token
 * budgets for these short JSON classification/extraction calls.
 *
 * Overrides (no code change needed to roll back or tune):
 *   OPENAI_MODEL             e.g. gpt-5.6-luna
 *   OPENAI_REASONING_EFFORT  none | low | medium | high
 */

const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-6-luna';
const OPENAI_REASONING_EFFORT = process.env.OPENAI_REASONING_EFFORT || 'none';

// Older non-reasoning models (gpt-4o*, gpt-4.1*) reject reasoning_effort.
const isReasoningModel = (model) => !/^gpt-4/.test(model);

/**
 * Build the model-specific part of a chat.completions request.
 * @param {number} maxOutputTokens  visible output budget for the call
 * @param {number} [temperature]    applied only when the model accepts it
 */
function chatModelParams(maxOutputTokens, temperature = 0.1) {
  const params = {
    model: OPENAI_MODEL,
    // max_tokens is rejected by reasoning models; max_completion_tokens works for all.
    max_completion_tokens: maxOutputTokens
  };

  if (isReasoningModel(OPENAI_MODEL)) {
    params.reasoning_effort = OPENAI_REASONING_EFFORT;
    // Reasoning models accept a custom temperature only with reasoning off.
    if (OPENAI_REASONING_EFFORT === 'none') params.temperature = temperature;
  } else {
    params.temperature = temperature;
  }

  return params;
}

module.exports = { OPENAI_MODEL, OPENAI_REASONING_EFFORT, chatModelParams };
