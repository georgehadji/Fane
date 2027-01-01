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
  const r = planPatch({ [F]: `class q{constructor(a){this.config=a,${TARGETS[0].alts.at(-1).from}}}` }, [TARGETS[0]]);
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

test('Quality reads a page as text, with no model call, on a free model only', async () => {
  const t = require('../../patches/patch-quality-mode.js').TARGETS.filter(x => x.name === 'free models read pages without model calls');
  const F = FILES.research;
  const src = `const run=async(a,pages)=>{let p=[];await Promise.all(pages.map(async(b,P)=>{let F=[],e=b.pieces${t[0].from}F[x]=(await a.llm.generateObject(b)).extracted_facts}catch(z){}}));p[P]={...b,content:F.join("+")}}));return p.map(x=>x.content)}`;
  const r = planPatch({ [F]: src }, t);
  assert.deepEqual([r.errors, r.applied.length, planPatch(r.next, t).applied], [[], 1, []]);
  const run = new Function(`${r.next[F]};return run`)();
  const asked = [];
  const llm = apiKey => ({ llm: { config: { apiKey }, generateObject: async x => { asked.push(x); return { extracted_facts: `facts ${x}` }; } } });
  const pages = [{ content: 'snippet 1', pieces: ['a'.repeat(9000), 'b'] }, { content: 'snippet 2', pieces: [] }];
  assert.deepEqual(await run(llm('freellmapi-test'), pages), ['a'.repeat(8000), 'snippet 2']);
  assert.deepEqual(asked, []);
  assert.deepEqual(await run(llm('sk-test'), [{ content: 's', pieces: ['a', 'b'] }]), ['facts a+facts b']);
});

test('a Quality run shows the wait in its research panel; other modes get no faneTell', () => {
  const { TELL } = require('../../patches/patch-quality-mode.js');
  const start = new Function('a', 'b', 'j', 'console', TELL);
  const block = { type: 'research', data: { subSteps: [] } }, updates = [];
  const session = { getBlock: id => (id === 'r1' ? block : null), updateBlock: (...u) => updates.push(u) };
  for (const mode of ['speed', 'balanced']) {
    const config = { mode, llm: {} };
    start(session, { config }, 'r1', { log() {} });
    assert.equal(config.llm.faneTell, undefined, mode);
  }
  const config = { mode: 'quality', llm: {} };
  start(session, { config }, 'r1', { log() {} });
  config.llm.faneTell(62.4);
  assert.match(block.data.subSteps[0].reasoning, /Waiting about 63 seconds/);
  assert.deepEqual([block.data.subSteps[0].type, updates.length, updates[0][0]], ['reasoning', 1, 'r1']);
});

test('two calls at a time across clients, in order, and a failed call gives its place back', async () => {
  const open = [];
  const root = { fetch: url => new Promise((ok, no) => open.push({ url, ok: () => ok(new Response('{}')), no })) };
  const a = FREE_GATE(free, FREE_PACE, root, {}).fetch, b = FREE_GATE(free, FREE_PACE, root, {}).fetch;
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

test('a long Retry-After is an error the client does not retry; a short one is the client\'s to wait out, other answers pass unchanged', async () => {
  const answer = async (status, headers, llm = {}, body = '{"from":"gateway"}') => {
    const res = new Response(body, { status, headers });
    return [res, await FREE_GATE(free, FREE_PACE, { fetch: async () => res }, llm).fetch('u')];
  };
  const [, long] = await answer(429, { 'retry-after': '77' });
  assert.deepEqual([long.status, long.headers.get('x-should-retry'), long.headers.get('retry-after')], [429, 'false', null]);
  assert.match((await long.json()).error.message, /rate limit\. Try again in about 77 seconds/);
  for (const [status, headers] of [[429, {}], [502, { 'retry-after': '77' }], [200, {}]]) {
    const [sent, got] = await answer(status, headers);
    assert.equal(got, sent, `${status} ${JSON.stringify(headers)}`);
  }
  // Quality can tell the user, so the client waits; not for longer than two minutes.
  const told = [], llm = { faneTell: s => told.push(s) };
  const [, got] = await answer(429, { 'retry-after': '77' }, llm);
  assert.deepEqual([got.status, got.headers.get('retry-after'), got.headers.get('x-should-retry'), await got.text()], [429, '77', null, '{"from":"gateway"}']);
  await answer(429, { 'retry-after': '5' }, llm);
  assert.equal((await answer(429, { 'retry-after': '900' }, llm))[1].headers.get('x-should-retry'), 'false');
  assert.deepEqual(told, [77]);
  // A refused tool call names the wait only in its message.
  const text = '{"error":{"message":"All models exhausted: 19 routes checked. Soonest reset ~68s. 419 models skipped."}}';
  assert.match((await (await answer(429, {}, {}, text))[1].json()).error.message, /about 68 seconds/);
  assert.equal((await answer(429, {}, llm, text))[1].headers.get('retry-after'), '68');
  assert.equal((await answer(429, {}, llm, text.replace('68s', '2m')))[1].headers.get('retry-after'), '120');
  assert.match((await (await answer(429, {}, llm, text.replace('68s', '3h')))[1].json()).error.message, /about 10800 seconds/);
  // A short wait is the client's to sit out, unannounced, in every mode.
  for (const llm of [{}, { faneTell: () => assert.fail('a short wait is not announced') }]) {
    for (const [headers, body, wait] of [[{}, text.replace('68s', '9s'), '9'], [{ 'retry-after': '20' }, text, '20']]) {
      const [, got] = await answer(429, headers, llm, body);
      assert.deepEqual([got.status, got.headers.get('retry-after'), got.headers.get('x-should-retry'), await got.text()], [429, wait, null, body]);
    }
  }
});
