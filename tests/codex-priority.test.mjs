import assert from 'node:assert/strict';
import test from 'node:test';
import { BUNDLED } from '../src/core/catalog-data.mjs';
import { buildCatalog, requestCost, resolveModel } from '../src/core/catalog.mjs';
import { createCodexParser } from '../src/core/records.mjs';

test('Codex parser tracks thread_settings_applied service_tier=priority across state round-trips', () => {
  const line1 = JSON.stringify({
    timestamp: '2026-12-20T10:00:00.000Z',
    type: 'session_meta',
    payload: { id: 'sess-1', cwd: '/repo/app' },
  });
  const line2 = JSON.stringify({
    timestamp: '2026-12-20T10:00:01.000Z',
    type: 'turn_context',
    payload: { turn_id: 't-1', model: 'gpt-6.2-astra' },
  });
  const line3 = JSON.stringify({
    timestamp: '2026-12-20T10:00:02.000Z',
    type: 'event_msg',
    payload: { type: 'thread_settings_applied', thread_settings: { service_tier: 'priority' } },
  });
  const line4 = JSON.stringify({
    timestamp: '2026-12-20T10:00:03.000Z',
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        last_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 100, total_tokens: 1100 },
        total_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 100, total_tokens: 1100 },
      },
    },
  });

  const p1 = createCodexParser({ sessionId: 'sess-1' });
  p1.push(`${line1}\n${line2}\n${line3}\n${line4}\n`);
  const recs1 = p1.records();
  assert.equal(recs1.length, 1);
  assert.equal(recs1[0].model, 'gpt-6.2-astra:priority');

  const p2 = createCodexParser({ sessionId: 'sess-1' }, p1.state());
  const line5 = JSON.stringify({
    timestamp: '2026-12-20T10:00:04.000Z',
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        last_token_usage: { input_tokens: 500, cached_input_tokens: 0, output_tokens: 50, total_tokens: 550 },
        total_token_usage: { input_tokens: 1500, cached_input_tokens: 200, output_tokens: 150, total_tokens: 1650 },
      },
    },
  });
  p2.push(`${line5}\n`);
  const recs2 = p2.records();
  assert.equal(recs2.length, 2);
  assert.equal(recs2[1].model, 'gpt-6.2-astra:priority');

  const line6 = JSON.stringify({
    timestamp: '2026-12-20T10:00:05.000Z',
    type: 'event_msg',
    payload: { type: 'thread_settings_applied', thread_settings: { service_tier: 'default' } },
  });
  const line7 = JSON.stringify({
    timestamp: '2026-12-20T10:00:06.000Z',
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        last_token_usage: { input_tokens: 500, cached_input_tokens: 0, output_tokens: 50, total_tokens: 550 },
        total_token_usage: { input_tokens: 2000, cached_input_tokens: 200, output_tokens: 200, total_tokens: 2200 },
      },
    },
  });
  p2.push(`${line6}\n${line7}\n`);
  const recs3 = p2.records();
  assert.equal(recs3[2].model, 'gpt-6.2-astra');

  const catalog = buildCatalog(BUNDLED);
  const stdCost = requestCost({ model: 'gpt-6.2-astra', input: 1000, output: 100, cacheRead: 200, cacheWrite: 0, cacheWrite1h: 0 }, catalog);
  const prioCost = requestCost({ model: 'gpt-6.2-astra:priority', input: 1000, output: 100, cacheRead: 200, cacheWrite: 0, cacheWrite1h: 0 }, catalog);
  assert.equal(prioCost, stdCost * 2);
});

test('explicit :priority override wins over 2x fallback', () => {
  const overrides = {
    v: 1,
    asOf: '2026-12-20',
    models: {
      'gpt-5.5': { input: 5, output: 30, cacheRead: 0.5, cacheWrite: { default: 0 } },
      'gpt-5.5:priority': { input: 12.5, output: 75, cacheRead: 1.25, cacheWrite: { default: 0 } },
    },
  };
  const catalog = buildCatalog(BUNDLED, null, overrides);
  assert.deepEqual(catalog.problems, []);
  assert.equal(resolveModel('gpt-5.5:priority', catalog)?.input, 12.5);
  assert.equal(resolveModel('gpt-6.2-astra:priority', catalog)?.input, 16);
});

test('priority uses the listed multiplier for models that are not 2x', () => {
  const rate = { input: 10, output: 20, cacheRead: 1, cacheWrite: { default: 0 }, provider: 'openai' };
  const catalog = buildCatalog(BUNDLED, null, { v: 1, asOf: '2026-12-20', models: { 'gpt-5.5': rate, 'gpt-5-mini': rate } });
  assert.deepEqual(catalog.problems, []);
  assert.equal(resolveModel('gpt-5.5:priority', catalog)?.input, 25);
  assert.equal(resolveModel('gpt-5-mini:priority', catalog)?.output, 36);
  assert.equal(resolveModel('claude-opus-5-5:priority', catalog), null, 'only OpenAI models have this tier');
  assert.equal(resolveModel('gpt-5.5:priority:priority', catalog), null, 'priority suffix never stacks recursively');
});

test('thread_settings_applied clears priority on explicit null and preserves it when omitted', () => {
  const line = (type, payload, ts) => JSON.stringify({ timestamp: ts, type, payload });
  const usage = (input, total, ts) => line('event_msg', {
    type: 'token_count',
    info: {
      last_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: 10, total_tokens: input + 10 },
      total_token_usage: { input_tokens: total, cached_input_tokens: 0, output_tokens: 10, total_tokens: total + 10 },
    },
  }, ts);

  const p = createCodexParser({ sessionId: 'sess-null' });
  p.push([
    line('session_meta', { id: 'sess-null', cwd: '/repo/app' }, '2026-12-20T10:00:00.000Z'),
    line('turn_context', { turn_id: 't-1', model: 'gpt-6.2-astra' }, '2026-12-20T10:00:01.000Z'),
    line('event_msg', { type: 'thread_settings_applied', thread_settings: { service_tier: 'priority' } }, '2026-12-20T10:00:02.000Z'),
    line('event_msg', { type: 'thread_settings_applied', thread_settings: { model: 'gpt-6.2-astra' } }, '2026-12-20T10:00:03.000Z'),
    usage(100, 100, '2026-12-20T10:00:04.000Z'),
    line('event_msg', { type: 'thread_settings_applied', thread_settings: { service_tier: null } }, '2026-12-20T10:00:05.000Z'),
    usage(200, 300, '2026-12-20T10:00:06.000Z'),
  ].join('\n') + '\n');

  assert.deepEqual(p.records().map((r) => [r.input, r.model]), [
    [100, 'gpt-6.2-astra:priority'],
    [200, 'gpt-6.2-astra'],
  ]);
});
