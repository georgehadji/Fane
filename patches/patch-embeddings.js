// Vane: "SearXNG search timed out" while SearXNG had answered in under two seconds.
// The local (Transformers) embedding model runs on the main thread, and Vane gave it all the results of a search as one
// batch: every text is padded to the longest one and all cores are used, so 60 forum posts froze the process for 7 to 10
// seconds. Nothing else runs in that time. The replies of the other searches sat unread in their sockets, and when the
// freeze passed Vane's ten-second limit its timer fired before they were read. One text at a time, on half the cores
// and 8 at most, gives the same vectors in a ninth of the time (74 texts: 8.8 s to 1.0 s, the longest freeze 7.2 s to
// 0.04 s), and the model yields to the event loop between texts.
// A server file: Vane must be restarted.
const { run } = require('./lib/apply-targets');
const { FILES } = require('./lib/vane');

const TARGETS = [
  {
    name: 'texts are embedded one at a time',
    file: FILES.llmParse, // the model providers' chunk
    from: 'this.config.model,{dtype:"fp32"})})());let b=await this.pipelinePromise;return(await b(a,{pooling:"mean",normalize:!0})).tolist()}',
    to: 'this.config.model,{dtype:"fp32",session_options:{intraOpNumThreads:Math.min(8,Math.ceil(navigator.hardwareConcurrency/2))}})})());let b=await this.pipelinePromise,d=[];for(let e of a)d.push((await b(e,{pooling:"mean",normalize:!0})).tolist()[0]);return d}',
  },
];

module.exports = { TARGETS };
if (require.main === module) run('patch-embeddings', TARGETS);
