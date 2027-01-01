// patch-free-limits: freellmapi calls are paced, and its long waits become an error instead of a silent stall.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { planPatch } = require('../../patches/lib/apply-targets.js');
const { FILES } = require('../../patches/lib/vane.js');
const { TARGETS, FREE_GATE, FREE_PACE } = require('../../patches/patch-free-limits.js');

const free = { apiKey: 'freellmapi-test', baseURL: 'http://free.test/v1' };
const tick = () => new Promise(r => setImmediate(r));

test('the patched chat client paces a freellmapi key and leaves every other key alone', () => {
  const F = FILES.llmParse;
  const r = planPatch({ [F]: `class q{constructor(a){this.config=a,${TARGETS[0].from}}}` }, [TARGETS[0]]);
  assert.deepEqual([r.errors, r.applied.length, planPatch(r.next, [TARGETS[0]]).applied], [[], 1, []]);
  const q = new Function('e', `${r.next[F]};return q`)({ Ay: class { constructor(o) { this.o = o; } } });
  assert.deepEqual(new q({ apiKey: 'sk-test' }).openAIClient.o, { apiKey: 'sk-test', baseURL: 'https://api.openai.com/v1' });
  assert.deepEqual(new q({}).openAIClient.o, { apiKey: undefined, baseURL: 'https://api.openai.com/v1' });
  const o = new q(free).openAIClient.o;
  assert.deepEqual([o.apiKey, o.baseURL, typeof o.fetch], [free.apiKey, free.baseURL, 'function']);
});

test('scrape_url makes no model call on a free model and shares three pieces among its pages', async () => {
  const F = FILES.research, scrape = TARGETS.slice(1);
  const r = planPatch({ [F]: `const run=async(a,b)=>{let j=[];${scrape[0].from}let l=split(k.content),${scrape[1].from}let c=await b.llm.generateObject(a);m+=c.extracted_facts+"\\n"}))}catch(a){m=l[0]}else m=k.content;j.push(m)}catch(x){j.push("failed "+x)}})),j}` }, scrape);
  assert.deepEqual([r.errors, r.applied.length, planPatch(r.next, scrape).applied], [[], 2, []]);
  const pages = { long: 'a|b|c|d', two: 'e|f', short: 'g' };
  const run = new Function('e', 'split', `${r.next[F]};return run`)({ A: { scrape: async u => ({ content: pages[u] }) } }, s => s.split('|'));
  const asked = [];
  const llm = apiKey => ({ config: { apiKey }, generateObject: async piece => { asked.push(piece); return { extracted_facts: `facts ${piece}` }; } });
  const free = { llm: llm('freellmapi-test') };
  assert.deepEqual(await run({ urls: ['long'] }, free), ['a\nb\nc']);
  assert.deepEqual(await run({ urls: ['long', 'two', 'short'] }, free), ['a', 'e', 'g']);
  assert.deepEqual(asked, []);
  assert.deepEqual(await run({ urls: ['two'] }, { llm: llm('sk-test') }), ['facts e\nfacts f\n']);
  assert.deepEqual(await run({ urls: ['two'] }, { llm: { ...llm(), config: undefined } }), ['facts e\nfacts f\n']);
});

test('two calls at a time across clients, in order, and a failed call gives its place back', async () => {
  const open = [];
  const root = { fetch: url => new Promise((ok, no) => open.push({ url, ok: () => ok(new Response('{}')), no })) };
  const a = FREE_GATE(free, FREE_PACE, root).fetch, b = FREE_GATE(free, FREE_PACE, root).fetch;
  const calls = [a('1'), b('2'), a('3'), b('4')];
  await tick();
  assert.deepEqual(open.map(c => c.url), ['1', '2']);
  open[0].no(new Error('network'));
  await assert.rejects(calls[0], /network/);
  await tick();
  assert.deepEqual(open.map(c => c.url), ['1', '2', '3']);
  open[1].ok(); open[2].ok();
  await tick(); await tick();
  open[3].ok();
  await Promise.all(calls.slice(1));
  assert.deepEqual([root.faneFreeGate.busy, root.faneFreeGate.queue.length], [0, 0]);
});

test('a long Retry-After is an error the client does not retry; a short one and other answers pass unchanged', async () => {
  const answer = async (status, headers) => {
    const res = new Response('{"from":"gateway"}', { status, headers });
    return [res, await FREE_GATE(free, FREE_PACE, { fetch: async () => res }).fetch('u')];
  };
  const [, long] = await answer(429, { 'retry-after': '77' });
  assert.deepEqual([long.status, long.headers.get('x-should-retry'), long.headers.get('retry-after')], [429, 'false', null]);
  assert.match((await long.json()).error.message, /rate limit\. Try again in about 77 seconds/);
  for (const [status, headers] of [[429, { 'retry-after': '20' }], [429, {}], [502, { 'retry-after': '77' }], [200, {}]]) {
    const [sent, got] = await answer(status, headers);
    assert.equal(got, sent, `${status} ${JSON.stringify(headers)}`);
  }
});
