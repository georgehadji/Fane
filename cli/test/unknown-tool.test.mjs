// patch-toolcall-empty-args: a tool call written into the tool's name is run; an unknown name does not end the question.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { planPatch } = require('../../patches/lib/apply-targets.js');
const { FILES } = require('../../patches/lib/vane.js');
const t = require('../../patches/patch-toolcall-empty-args.js').TARGETS.filter(x => x.name === 'unknown tool name');

test('unknown tool names: a whole call in the name runs, anything else becomes an error result', async () => {
  const F = FILES.research;
  const r = planPatch({ [F]: `class d{static{this.actions=new Map}static async execute(a,b,c){let d=this.actions.get(a);${t[0].from}}}` }, t);
  assert.deepEqual([r.errors, r.applied.length, planPatch(r.next, t).applied], [[], 1, []]);
  const d = new Function(`${r.next[F]};return d`)();
  // Like zod: unknown keys are dropped, queries must be a list.
  const schema = { safeParse: x => (Array.isArray(x?.queries) ? { success: true, data: { queries: x.queries } } : { success: false }) };
  d.actions.set('web_search', { schema, execute: async (args, config) => ({ type: 'search_results', args, config }) });
  const ran = { type: 'search_results', args: { queries: ['a'] }, config: 'cfg' };
  assert.deepEqual(await d.execute('web_search', { queries: ['a'] }, 'cfg'), ran);
  for (const call of [{ type: 'web_search', queries: ['a'] }, { name: 'web_search', arguments: { queries: ['a'] } }, { name: 'web_search', parameters: { queries: ['a'] } }]) {
    assert.deepEqual(await d.execute(JSON.stringify(call), {}, 'cfg'), ran);
  }
  for (const name of ['search_web', '{"type":"web_search"}', '{"type":"nope","queries":["a"]}', 'null', '[]', '{broken', '', undefined]) {
    const out = await d.execute(name, {}, 'cfg');
    assert.equal(out.type, 'error', String(name));
    assert.match(out.error, /The tools are: web_search/);
  }
});
