import assert from 'node:assert/strict';
import test from 'node:test';

process.env.AI_PROVIDER = 'none'; // unit tests never call out
const { extractSixCharCode, getAiCredentials } = await import('./extractor.js');

test('AI_PROVIDER=none -> nincs hitelesítő, csak regex', () => {
  assert.equal(getAiCredentials({ AI_PROVIDER: 'none', AI_API_KEY: 'x' }), null);
});

test('AI_PROVIDER nélkül sosem választ szolgáltatót (opt-in)', () => {
  assert.equal(getAiCredentials({ AI_API_KEY: 'k' }), null);
  assert.equal(getAiCredentials({ COPILOT_TOKEN: 't' }), null);
});

test('szolgáltató-feloldás', () => {
  assert.equal(getAiCredentials({ AI_PROVIDER: 'openai', AI_API_KEY: 'k' }).baseUrl, 'https://api.openai.com/v1');
  const gh = getAiCredentials({ AI_PROVIDER: 'github-models', GITHUB_TOKEN: 't' });
  assert.equal(gh.baseUrl, 'https://models.github.ai/inference');
  assert.equal(gh.isCopilot, false);
  // az opencode-token átvétele csak engedélyezéssel megy
  assert.equal(getAiCredentials({ AI_PROVIDER: 'copilot' }), null);
});

test('regex kinyerés', async () => {
  assert.equal(await extractSixCharCode('X7B9K2'), 'X7B9K2');
  assert.equal(await extractSixCharCode('a mai kód: ab12cd'), 'ab12cd');
  assert.equal(await extractSixCharCode('beírták táblára: 9k4m2p'), '9k4m2p');
  assert.equal(await extractSixCharCode('sziasztok valaki küldte már?'), null);
  assert.equal(await extractSixCharCode('https://example.com/abc123'), null);
});
