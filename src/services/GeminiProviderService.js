/**
 * Gemini Provider Service
 *
 * Drop-in alternative to AIProviderService (Claude), backed by Google Gemini
 * via @google/genai. It exposes the exact same public surface so every AI
 * feature (AI-01..AI-12) works against it unchanged:
 *   - isEnabled()
 *   - complete({ prompt, system, feature, effort, maxTokens, model })
 *       → { text, usage, model }
 *   - completeJSON({ prompt|messages, schema, system, feature, effort, maxTokens, model })
 *       → { data, usage, model }
 *   - AIUnavailableError / AIProviderError (same codes & statusCodes as Claude)
 *
 * The active provider is chosen at require-time by src/services/AIProvider.js
 * from the AI_PROVIDER env var. Because feature services import the facade and
 * the facade returns ONE provider, the AIUnavailableError they catch is always
 * the same class the active provider throws — so `instanceof` checks keep
 * working across either backend.
 *
 * Differences from Claude handled internally:
 *   - Claude roles user/assistant  → Gemini contents user/model
 *   - Claude effort levels         → Gemini 2.5 thinking budgets (config/gemini.js)
 *   - JSON Schema                  → Gemini responseSchema (utils/geminiSchema.js)
 *   - Claude model ids passed by callers (e.g. aiConfig.fastModel) are remapped
 *     to the equivalent Gemini model so callers need no changes.
 *   - usage is normalized to { input_tokens, output_tokens } for parity.
 */

const { GoogleGenAI } = require('@google/genai');
const geminiConfig = require('../config/gemini');
const aiConfig = require('../config/ai');
const { convertToGeminiSchema } = require('../utils/geminiSchema');
const winstonLogger = require('../utils/winstonLogger');

class AIUnavailableError extends Error {
  constructor(message = 'AI provider is not configured', { busy = false } = {}) {
    super(message);
    this.name = 'AIUnavailableError';
    this.statusCode = 503;
    this.code = 'AI_UNAVAILABLE';
    // Set up, but overloaded or over its limit just now
    this.busy = busy;
  }
}

class AIProviderError extends Error {
  constructor(message, statusCode = 502, code = 'AI_PROVIDER_ERROR') {
    super(message);
    this.name = 'AIProviderError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

let _client = null;

/**
 * Lazily construct (and cache) the Gemini client.
 * @returns {GoogleGenAI|null}
 */
function getClient() {
  if (!geminiConfig.isAIEnabled()) return null;
  if (!_client) {
    _client = new GoogleGenAI({ apiKey: geminiConfig.apiKey });
  }
  return _client;
}

/**
 * Resolve the model to use. Callers sometimes pass a Claude model id
 * (e.g. aiConfig.model = 'claude-opus-4-8', aiConfig.fastModel =
 * 'claude-haiku-4-5'); map anything that isn't already a Gemini model onto the
 * configured Gemini default / fast model so no caller changes are needed.
 * @private
 */
function resolveModel(requested) {
  if (requested && /^gemini/i.test(requested)) return requested;
  if (requested && /(haiku|flash|fast|mini|lite)/i.test(requested)) return geminiConfig.fastModel;
  return geminiConfig.model;
}

/** Map a shared effort level to a Gemini thinking budget. @private */
function thinkingBudgetFor(effort) {
  const map = geminiConfig.thinkingBudget;
  return map[effort] != null ? map[effort] : map.medium;
}

/**
 * Build the Gemini `config` block shared by complete()/completeJSON().
 *
 * Critical: Gemini counts "thinking" tokens against `maxOutputTokens`. If the
 * thinking budget is close to (or above) the caller's requested token ceiling,
 * reasoning consumes the whole budget and the visible answer is truncated
 * (finishReason MAX_TOKENS). To preserve Claude-like semantics — where
 * `maxTokens` is the size of the *answer* — we add the thinking budget on top of
 * the requested ceiling so the answer always has the headroom the caller asked
 * for.
 * @private
 */
function buildConfig({ system, effort, maxTokens, schema }) {
  const thinkingBudget = thinkingBudgetFor(effort);
  const config = {
    systemInstruction: system || undefined,
    maxOutputTokens: maxTokens + thinkingBudget,
    thinkingConfig: { thinkingBudget },
  };
  if (schema) {
    config.responseMimeType = 'application/json';
    config.responseSchema = convertToGeminiSchema(schema);
  }
  return config;
}

/**
 * Convert Claude-style turns into Gemini `contents`.
 * @private
 */
function toContents({ prompt, messages }) {
  const turns = Array.isArray(messages) && messages.length
    ? messages
    : [{ role: 'user', content: prompt }];
  return turns.map((m) => ({
    role: m.role === 'assistant' || m.role === 'model' ? 'model' : 'user',
    parts: [{ text: String(m.content == null ? '' : m.content) }],
  }));
}

/** Normalize Gemini usage metadata to the Claude-style shape. @private */
function usageFrom(response) {
  const u = (response && response.usageMetadata) || {};
  return {
    input_tokens: u.promptTokenCount || 0,
    output_tokens: u.candidatesTokenCount || 0,
  };
}

/**
 * Translate Gemini block/finish signals into the same errors Claude raises.
 * @private
 */
function assertNotBlocked(response) {
  const blockReason = response && response.promptFeedback && response.promptFeedback.blockReason;
  if (blockReason) {
    throw new AIProviderError('The AI declined to process this request', 422, 'AI_REFUSAL');
  }
  const candidate = response && Array.isArray(response.candidates) ? response.candidates[0] : null;
  const finish = candidate && candidate.finishReason;
  if (finish === 'SAFETY' || finish === 'PROHIBITED_CONTENT' || finish === 'BLOCKLIST' || finish === 'SPII') {
    throw new AIProviderError('The AI declined to process this request', 422, 'AI_REFUSAL');
  }
  if (finish === 'MAX_TOKENS') {
    throw new AIProviderError('AI response was truncated; try a smaller request', 502, 'AI_TRUNCATED');
  }
}

/**
 * Best-effort persistence of a generation record for audit / cost tracking.
 * Mirrors AIProviderService so logs are uniform regardless of provider.
 * @private
 */
function logGeneration(record) {
  try {
    const AIGenerationLog = require('../models/AIGenerationLog');
    AIGenerationLog.create(record).catch(() => {});
  } catch (_) {
    /* model not registered yet — ignore */
  }
}

// Gemini often answers "high demand, try again later" and works seconds later.
const BUSY_WORDS = 'The AI is busy right now. Please try again in a minute.';
const FAILED_WORDS = 'The AI couldn’t answer that. Please try again.';
const FIRST_WAIT_MS = 700;
// The app stops waiting after 30 seconds, so don't start another try after this.
const LAST_START_MS = 14000;

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

/** @private */
function troubleWith(error) {
  const status = Number(error && error.status) || 0;
  if (status === 429) return 'limit';
  if (status >= 500) return 'busy';
  // No answer at all: the connection dropped
  if (!status && /fetch failed|ECONN|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket|network/i.test(`${error && error.message} ${error && error.cause && error.cause.code}`)) return 'busy';
  return null;
}

/**
 * Ask Gemini, trying again when it's overloaded: twice on the model asked for,
 * then twice on the other one. Limits are counted per model, so a used-up model
 * is left straight away.
 * @returns {Promise<{ response: Object, model: string }>}
 * @private
 */
async function ask(client, { model, feature, ...request }) {
  const start = Date.now();
  const other = model === geminiConfig.fastModel ? geminiConfig.model : geminiConfig.fastModel;
  let wait = FIRST_WAIT_MS;
  let last;
  for (const name of new Set([model, other])) {
    for (let go = 1; go <= 2; go += 1) {
      try {
        return { response: await client.models.generateContent({ model: name, ...request }), model: name };
      } catch (error) {
        const trouble = troubleWith(error);
        if (!trouble) throw error;
        last = error;
        winstonLogger.warn('Gemini is busy', { feature, model: name, trouble, status: error.status || null });
        if (trouble === 'limit') break;
        const wasLast = go === 2 && (name === other || model === other);
        if (wasLast || Date.now() - start + wait > LAST_START_MS) throw last;
        await pause(wait + Math.random() * 300);
        wait *= 2;
      }
    }
  }
  throw last;
}

/** What callers see. Google's own words stay in our log. @private */
function plainError(error) {
  return troubleWith(error) ? new AIUnavailableError(BUSY_WORDS, { busy: true }) : new AIProviderError(FAILED_WORDS);
}

class GeminiProviderService {
  /**
   * @returns {boolean} true when a provider key is configured.
   */
  static isEnabled() {
    return geminiConfig.isAIEnabled();
  }

  /**
   * Free-text completion. Same signature/return shape as AIProviderService.complete.
   * @returns {Promise<{text: string, usage: Object, model: string}>}
   */
  static async complete({
    prompt,
    system,
    feature = 'generic',
    effort = 'medium',
    maxTokens = aiConfig.maxTokens.medium,
    model,
  }) {
    const client = getClient();
    if (!client) throw new AIUnavailableError();

    let useModel = resolveModel(model);
    const start = Date.now();
    try {
      const { response, model: answeredBy } = await ask(client, {
        model: useModel,
        feature,
        contents: toContents({ prompt }),
        config: buildConfig({ system, effort, maxTokens }),
      });
      useModel = answeredBy;

      assertNotBlocked(response);

      const text = (response.text || '').trim();
      const usage = usageFrom(response);
      const finish = response.candidates && response.candidates[0] && response.candidates[0].finishReason;

      logGeneration({
        feature,
        model: useModel,
        kind: 'text',
        success: true,
        latency_ms: Date.now() - start,
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        stop_reason: finish || null,
      });

      return { text, usage, model: response.modelVersion || useModel };
    } catch (error) {
      if (error instanceof AIProviderError) throw error;
      logGeneration({ feature, model: useModel, kind: 'text', success: false, error: error.message });
      winstonLogger.error('AI completion failed', { feature, provider: 'gemini', error: error.message });
      throw plainError(error);
    }
  }

  /**
   * Schema-constrained JSON completion. Same signature/return shape as
   * AIProviderService.completeJSON. Supply either a single `prompt` or a full
   * `messages` array for multi-turn conversations.
   * @returns {Promise<{data: Object, usage: Object, model: string}>}
   */
  static async completeJSON({
    prompt,
    messages,
    schema,
    system,
    feature = 'generic',
    effort = 'medium',
    maxTokens = aiConfig.maxTokens.medium,
    model,
  }) {
    const client = getClient();
    if (!client) throw new AIUnavailableError();

    let useModel = resolveModel(model);
    const start = Date.now();
    try {
      const { response, model: answeredBy } = await ask(client, {
        model: useModel,
        feature,
        contents: toContents({ prompt, messages }),
        config: buildConfig({ system, effort, maxTokens, schema }),
      });
      useModel = answeredBy;

      assertNotBlocked(response);

      const usage = usageFrom(response);
      const finish = response.candidates && response.candidates[0] && response.candidates[0].finishReason;

      logGeneration({
        feature,
        model: useModel,
        kind: 'json',
        success: true,
        latency_ms: Date.now() - start,
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        stop_reason: finish || null,
      });

      const text = (response.text || '').trim();
      let data;
      try {
        data = JSON.parse(text);
      } catch (parseErr) {
        throw new AIProviderError('AI returned malformed JSON', 502, 'AI_BAD_JSON');
      }

      return { data, usage, model: response.modelVersion || useModel };
    } catch (error) {
      if (error instanceof AIProviderError) throw error;
      logGeneration({ feature, model: useModel, kind: 'json', success: false, error: error.message });
      winstonLogger.error('AI JSON completion failed', { feature, provider: 'gemini', error: error.message });
      throw plainError(error);
    }
  }
}

module.exports = GeminiProviderService;
module.exports.AIUnavailableError = AIUnavailableError;
module.exports.AIProviderError = AIProviderError;
