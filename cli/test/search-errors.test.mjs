// patch-search-errors: a failed query or a failed answer ends the question instead of leaving it waiting.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { planPatch } = require('../../patches/lib/apply-targets.js');
const { FILES } = require('../../patches/lib/vane.js');
const { TARGETS } = require('../../patches/patch-search-errors.js');

const patched = (file, code) => {
  const targets = TARGETS.filter(t => t.file === file);
  const r = planPatch({ [file]: code }, targets);
  assert.deepEqual([r.errors, r.applied.length], [[], targets.length]);
  assert.deepEqual(planPatch(r.next, targets).applied, [], 'a second run changes nothing');
  return r.next[file];
};
const quiet = { log() {}, error() {} };
const session = () => {
  const events = [];
  return { events, emitter: new EventEmitter(), getAllBlocks: () => ['so far'], emit(name, data) { this.emitter.emit(name, data); events.push([name, data]); } };
};

test('a query that times out counts as no results and the others still count, in every mode', async () => {
  const code = patched(FILES.research, `
    const speed=async h=>{let i=await (0,d.n)(h,{...a.searchConfig?a.searchConfig:{}}),j=[];j=i.results;return j};
    const quality=async f=>{let g=await (0,d.n)(f,{...a.searchConfig?a.searchConfig:{}}),h=[];h=g.results;return h};`);
  const { speed, quality } = new Function('a', 'd', 'console', `${code};return{speed,quality}`)(
    {}, { n: async q => { if (q === 'slow') throw new Error('SearXNG search timed out'); return { results: [q] }; } }, quiet);
  for (const run of [speed, quality]) assert.deepEqual(await Promise.all(['one', 'slow', 'two'].map(run)), [['one'], [], ['two']]);
});

test('/api/chat: an error reaches the page and is stored, also when nobody listens any more', async () => {
  const code = patched(FILES.chatRoute, 'class m{async searchAsync(a,b){let c=await i.A.query.messages.findFirst({});return c}}');
  const stored = [];
  const i = { A: {
    query: { messages: { findFirst: async () => { throw new Error('Unauthorized'); } } },
    update: () => ({ set: v => ({ where: () => ({ execute: async () => { stored.push(v); } }) }) }),
  } };
  const C = new Function('i', 'j', 'k', 'console', `${code};return m`)(i, { messages: {} }, { Uo() {}, eq() {} }, quiet);
  for (const listening of [true, false]) {
    const s = session();
    if (listening) s.emitter.on('error', () => {});
    await new C().searchAsync(s, {});
    assert.deepEqual(s.events, [['error', { data: 'Unauthorized' }]]);
  }
  assert.deepEqual(stored[0], { status: 'error', responseBlocks: ['so far'] });
});

test('/api/search: an error is an answer with a message, with and without a stream', async () => {
  const code = patched(FILES.searchRoute, `
    class K{async searchAsync(a,b){let c=await (0,f.L)({});return c}}
    const plain=()=>new Promise((a,b)=>{const e="error",f={data:"Unauthorized"};"error"===e&&b(Response.json({message:"Search error",error:f},{status:500}))});
    const stream=(a,m,k,d)=>{const c="error";if("error"===c){if(m.aborted)return;a.error(d)}};`);
  const { K, plain, stream } = new Function('f', 'console', `${code};return{K,plain,stream}`)({ L: async () => { throw new Error('Unauthorized'); } }, quiet);
  const s = session();
  await new K().searchAsync(s, {});
  assert.deepEqual(s.events, [['error', { data: 'Unauthorized' }]]);
  const res = await plain();
  assert.deepEqual([res.status, await res.json()], [500, { message: 'Search error', error: { data: 'Unauthorized' } }]);
  const sent = [];
  stream({ enqueue: x => sent.push(new TextDecoder().decode(x)), close: () => sent.push('closed') }, {}, new TextEncoder(), { data: 'Unauthorized' });
  assert.deepEqual(sent, ['{"type":"error","data":"Unauthorized"}\n', 'closed']);
});
