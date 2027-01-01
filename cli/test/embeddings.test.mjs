// patch-embeddings: the local embedding model gets one text at a time, so a long batch cannot freeze Vane.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { planPatch } = require('../../patches/lib/apply-targets.js');
const { FILES } = require('../../patches/lib/vane.js');
const { TARGETS } = require('../../patches/patch-embeddings.js');

test('every text is embedded on its own, in order, by one model with a bounded number of threads', async () => {
  const F = FILES.llmParse;
  const r = planPatch({ [F]: 'class I{constructor(a){this.config=a,this.pipelinePromise=null}async embed(a){this.pipelinePromise||(this.pipelinePromise=(async()=>{return await load("feature-extraction",this.config.model,{dtype:"fp32"})})());let b=await this.pipelinePromise;return(await b(a,{pooling:"mean",normalize:!0})).tolist()}}' }, TARGETS);
  assert.deepEqual([r.errors, r.applied.length, planPatch(r.next, TARGETS).applied], [[], 1, []]);
  for (const [cores, threads] of [[24, 8], [4, 2], [1, 1]]) {
    const loads = [], calls = [];
    const load = async (task, model, options) => {
      loads.push([model, options]);
      return async (text, o) => { calls.push([text, o]); return { tolist: () => [[text.length]] }; };
    };
    const I = new Function('load', 'navigator', `${r.next[F]};return I`)(load, { hardwareConcurrency: cores });
    const e = new I({ model: 'm' });
    assert.deepEqual(await e.embed(['a', 'bbb', 'cc']), [[1], [3], [2]]);
    assert.deepEqual(await e.embed([]), []);
    assert.deepEqual(loads, [['m', { dtype: 'fp32', session_options: { intraOpNumThreads: threads } }]]);
    assert.deepEqual(calls.map(c => c[0]), ['a', 'bbb', 'cc']);
    assert.deepEqual(calls[0][1], { pooling: 'mean', normalize: true });
  }
});
