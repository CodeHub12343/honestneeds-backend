/**
 * What people get when Gemini is overloaded, over its limit or broken.
 */
const mockGenerate = jest.fn();
jest.mock('@google/genai', () => ({
  GoogleGenAI: jest.fn(() => ({ models: { generateContent: mockGenerate } })),
}));
jest.mock('../../src/utils/winstonLogger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() }));
jest.mock('../../src/models/AIGenerationLog', () => ({ create: jest.fn(() => Promise.resolve()) }));

process.env.AI_PROVIDER = 'gemini';
process.env.GEMINI_API_KEY = 'practice';
process.env.GEMINI_MODEL = 'gemini-main';
process.env.GEMINI_FAST_MODEL = 'gemini-lite';
delete process.env.AI_DISABLED;

const Gemini = require('../../src/services/GeminiProviderService');
const Assistant = require('../../src/services/AICampaignAssistantService');

const refuse = (status, words = 'This model is currently experiencing high demand.') =>
  Object.assign(new Error(JSON.stringify({ error: { code: status, message: words } })), { status });
const answer = (value) => ({ text: JSON.stringify(value), candidates: [{ finishReason: 'STOP' }] });
const askJson = () => Gemini.completeJSON({ prompt: 'hello', schema: { type: 'object', properties: {} } });
const modelsAsked = () => mockGenerate.mock.calls.map(([request]) => request.model);

beforeEach(() => mockGenerate.mockReset());

test('a busy moment is retried without anyone noticing', async () => {
  mockGenerate.mockRejectedValueOnce(refuse(503)).mockResolvedValueOnce(answer({ ok: 1 }));
  await expect(askJson()).resolves.toMatchObject({ data: { ok: 1 }, model: 'gemini-main' });
  expect(modelsAsked()).toEqual(['gemini-main', 'gemini-main']);
});

test('if it stays busy, the other model answers', async () => {
  mockGenerate.mockRejectedValueOnce(refuse(503)).mockRejectedValueOnce(refuse(503)).mockResolvedValueOnce(answer({ ok: 2 }));
  await expect(askJson()).resolves.toMatchObject({ data: { ok: 2 }, model: 'gemini-lite' });
});

test('a used-up limit goes straight to the other model', async () => {
  mockGenerate.mockRejectedValueOnce(refuse(429)).mockResolvedValueOnce(answer({ ok: 3 }));
  await askJson();
  expect(modelsAsked()).toEqual(['gemini-main', 'gemini-lite']);
});

test('a dropped connection is retried', async () => {
  mockGenerate.mockRejectedValueOnce(new TypeError('fetch failed')).mockResolvedValueOnce(answer({ ok: 4 }));
  await expect(askJson()).resolves.toMatchObject({ data: { ok: 4 } });
});

test('when everything is busy, it stops after four tries and says so plainly', async () => {
  mockGenerate.mockRejectedValue(refuse(503));
  await expect(askJson()).rejects.toMatchObject({ code: 'AI_UNAVAILABLE', statusCode: 503, busy: true, message: 'The AI is busy right now. Please try again in a minute.' });
  expect(mockGenerate).toHaveBeenCalledTimes(4);
}, 15000);

test('a real mistake is not retried, and Google’s words are not shown', async () => {
  mockGenerate.mockRejectedValue(refuse(400, 'API key not valid: abc'));
  const error = await askJson().catch((e) => e);
  expect(mockGenerate).toHaveBeenCalledTimes(1);
  expect(error).toBeInstanceOf(Gemini.AIProviderError);
  expect(error.message).not.toMatch(/API key|\{/);
});

test('the campaign writer still gives a simple draft when the AI is busy', async () => {
  mockGenerate.mockRejectedValue(refuse(503));
  const draft = await Assistant.draft({ needType: 'other', brief: 'We need help with a deposit after a fire.' });
  expect(draft).toMatchObject({ ai_unavailable: true, description: 'We need help with a deposit after a fire.' });
}, 15000);
