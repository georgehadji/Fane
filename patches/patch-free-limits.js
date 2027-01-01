// Vane sends one model call per piece of every page it reads, all at once. freellmapi's free models then run out, and it
// answers 429 with a Retry-After of 60 to 90 seconds, which the OpenAI client waits out in silence, up to twice.
// For a freellmapi key only: two calls at a time for the whole process, a long wait becomes an error at once, and
// `scrape_url` passes page text on without model calls, because a long page alone used up the calls the answer needed.
// A server file: Vane needs a restart.
const { run } = require('./lib/apply-targets');
const { FILES } = require('./lib/vane');

// Measured against freellmapi: 12 calls two at a time all answered in 4 s, a question's burst of 12 emptied the pool.
const FREE_PACE = { atOnce: 2, maxWaitS: 20 };

// Pieces of page text (4000 tokens each) one scrape_url call passes on, shared by its pages (3 at most), 1 each at least.
const PAGE_PIECES = 3;

// Injected as source text: ASCII and closure-free. Returns the client's options, with a paced fetch for a freellmapi key.
function FREE_GATE(options, pace, root) {
  if (!String(options.apiKey).startsWith('freellmapi-')) return options;
  var gate = root.faneFreeGate || (root.faneFreeGate = { busy: 0, queue: [] });
  return Object.assign({}, options, { fetch: async function (url, init) {
    if (gate.busy < pace.atOnce) gate.busy++;
    else await new Promise(function (go) { gate.queue.push(go); });
    var res;
    try { res = await root.fetch(url, init); }
    finally {
      // A waiting call takes this one's place, so `busy` does not change.
      var next = gate.queue.shift();
      if (next) next(); else gate.busy--;
    }
    var wait = Number(res.headers.get('retry-after'));
    if (res.status !== 429 || !(wait > pace.maxWaitS)) return res;
    if (res.body) res.body.cancel().catch(function () {});
    return new Response(
      JSON.stringify({ error: { message: 'The free models have reached their rate limit. Try again in about ' + Math.ceil(wait) + ' seconds, or choose another model.' } }),
      { status: 429, headers: { 'content-type': 'application/json', 'x-should-retry': 'false' } },
    );
  } });
}

const OPTIONS = '{apiKey:this.config.apiKey,baseURL:this.config.baseURL||"https://api.openai.com/v1"}';
const TARGETS = [
  {
    name: 'free models: two calls at a time, no long silent wait',
    file: FILES.llmParse,
    from: `this.openAIClient=new e.Ay(${OPTIONS})`,
    to: `this.openAIClient=new e.Ay((${FREE_GATE})(${OPTIONS},${JSON.stringify(FREE_PACE)},globalThis))`,
  },
  {
    name: 'scrape_url: how many pages',
    file: FILES.research,
    from: 'return await Promise.all(a.urls.map(async a=>{try{let k=await e.A.scrape(a);',
    to: 'return await Promise.all(a.urls.map(async(a,FANE_I,FANE_URLS)=>{try{let k=await e.A.scrape(a);',
  },
  {
    name: 'scrape_url: no model calls on free models',
    file: FILES.research,
    from: 'm="";if(l.length>1)try{await Promise.all(l.map(async a=>{',
    to: `m="";if(l.length>1&&String(b.llm.config?.apiKey).startsWith("freellmapi-"))m=l.slice(0,Math.floor(${PAGE_PIECES}/FANE_URLS.length)).join("\\n");else if(l.length>1)try{await Promise.all(l.map(async a=>{`,
  },
];

module.exports = { TARGETS, FREE_GATE, FREE_PACE };
if (require.main === module) run('patch-free-limits', TARGETS);
