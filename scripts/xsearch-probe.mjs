#!/usr/bin/env node
// What one x_search call costs and how long it takes, per setting (paid: about $0.53 for all rows).
// Sends the same question through cli/write/xsearch.mjs' own request builder and reader, once per row of CONFIGS (all at
// the same time), and prints time, posts kept, what xAI fetched, tokens and dollars. The defaults in xsearch.mjs come
// from this table. One call per row is a sample, not an average: run a row again before trusting a small difference.
//
//   node scripts/xsearch-probe.mjs [--only baseline,one-topic] [--budget 0.6] [--dry]
//
// The key is the one searchX uses: the Vane provider with Base URL api.x.ai. It is never printed.
import { parseArgs } from 'node:util';
import { DEFAULTS } from '../cli/client.mjs';
import { XAI_URL, findXaiKey, parseResponse, toResults, xRequest, xUsage } from '../cli/write/xsearch.mjs';

const QUERIES = ['AI coding assistants opinions', 'Claude Code vs Cursor developers', 'AI coding tools complaints'];
// USD per million tokens, input and output (docs.x.ai/developers/models), for a response that gives no total.
const PRICES = { 'grok-4.7': [2, 6], 'grok-4.3': [1.25, 2.5], 'grok-4.20-0309-non-reasoning': [1.25, 2.5] };
// `estimate`: what the row cost on 2026-12-31, for the budget check.
const CONFIGS = {
  baseline: { model: 'grok-4.7', topics: 3, maxTurns: 2, estimate: 0.133 },
  'one-topic': { model: 'grok-4.7', topics: 1, maxTurns: 2, estimate: 0.112 },
  'one-turn': { model: 'grok-4.7', topics: 1, maxTurns: 1, estimate: 0.136 },
  'grok-4.3': { model: 'grok-4.3', topics: 1, maxTurns: 2, estimate: 0.044 },
  'non-reasoning': { model: 'grok-4.20-0309-non-reasoning', topics: 1, maxTurns: 2, estimate: 0.102 },
};

const { values } = parseArgs({ options: { only: { type: 'string' }, budget: { type: 'string', default: '0.6' }, dry: { type: 'boolean' } } });
const budget = Number(values.budget);
if (!(budget >= 0)) throw new Error(`invalid --budget "${values.budget}"`);
const names = values.only ? values.only.split(',') : Object.keys(CONFIGS);
for (const n of names) if (!Object.hasOwn(CONFIGS, n)) throw new Error(`unknown row "${n}" (${Object.keys(CONFIGS).join(', ')})`);
const total = names.reduce((s, n) => s + CONFIGS[n].estimate, 0);
if (total > budget) throw new Error(`these rows cost about $${total.toFixed(2)}, over --budget ${budget}: pick some with --only`);
if (values.dry) { for (const n of names) console.log(n, JSON.stringify(CONFIGS[n])); process.exit(0); }

const config = await (await fetch(`${DEFAULTS.url}/api/config`)).json();
const key = findXaiKey(config.values?.modelProviders ?? config.modelProviders);
if (!key) throw new Error(`No Vane provider with Base URL api.x.ai and a key at ${DEFAULTS.url}.`);

const rows = await Promise.all(names.map(async (name) => {
  const { model, topics, maxTurns } = CONFIGS[name];
  const started = Date.now();
  const row = { name };
  try {
    const res = await fetch(XAI_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(xRequest(QUERIES, model, { topics, maxTurns })),
      signal: AbortSignal.timeout(90_000), // searchX's own limit
    });
    const body = await res.json();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${String(body.error?.message ?? body.error ?? '').slice(0, 160)}`);
    const u = xUsage(body), [inPrice, outPrice] = PRICES[model];
    const usd = u.usd ?? u.posts * 0.005 + u.users * 0.01 + (u.tokensIn * inPrice + u.tokensOut * outPrice) / 1e6;
    Object.assign(row, { kept: toResults(parseResponse(body)).length, ...u, usd: +usd.toFixed(4), total: u.usd === null ? 'estimated' : 'reported' });
  } catch (err) {
    row.error = err.name === 'TimeoutError' ? 'timed out' : err.message;
  }
  row.seconds = Math.round((Date.now() - started) / 100) / 10;
  return row;
}));
console.table(rows);
console.log(`spent about $${rows.reduce((s, r) => s + (r.usd ?? 0), 0).toFixed(3)}${rows.some(r => r.error) ? ' (a failed row may be billed too)' : ''}`);
