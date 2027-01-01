// Vane sends one model call per piece of every page it reads, all at once. freellmapi's free models then run out, and it
// answers 429 with a Retry-After of 60 to 90 seconds, which the OpenAI client waits out in silence, up to twice.
// For a freellmapi key only: two calls at a time for the whole process, a long wait becomes an error at once, and
// `scrape_url` passes page text on without model calls, because a long page alone used up the calls the answer needed.
// A server file: Vane needs a restart.
const { run } = require('./lib/apply-targets');
const { FILES } = require('./lib/vane');

// Measured against freellmapi: 12 calls two at a time all answered in 4 s, a question's burst of 12 emptied the pool.
// maxWaitS: the longest silent wait. toldWaitS: the longest one when the model object can tell the user (`faneTell`, set by
// patch-quality-mode: a Quality run has minutes of research to lose, so it waits and says so).
const FREE_PACE_V1 = { atOnce: 2, maxWaitS: 20 };
const FREE_PACE = { ...FREE_PACE_V1, toldWaitS: 120 };

// Pieces of page text (4000 tokens each) one scrape_url call passes on, shared by its pages (3 at most), 1 each at least.
const PAGE_PIECES = 3;

// freellmapi sends no Retry-After when it refuses a call with tools, only "Soonest reset ~68s" in the message, so
// a wait the client may sit out is always handed to it as a header (without one it retries within two seconds and gives up).
// Injected as source text: ASCII and closure-free. Returns the client's options, with a paced fetch for a freellmapi key.
function FREE_GATE(options, pace, root, llm) {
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
    var wait = Number(res.headers.get('retry-after') || (res.status === 429 && (function (t) { return t[1] * { s: 1, m: 60, h: 3600 }[t[2]]; })(/Soonest reset ~(\d+)([smh])/.exec(await res.clone().text()) || [])));
    if (res.status === 429 && wait <= (llm.faneTell ? pace.toldWaitS : pace.maxWaitS)) { if (wait > pace.maxWaitS) llm.faneTell(wait); return new Response(res.body, { status: 429, headers: { 'content-type': 'application/json', 'retry-after': String(wait) } }); }
    if (res.status !== 429 || !(wait > pace.maxWaitS)) return res;
    if (res.body) res.body.cancel().catch(function () {});
    return new Response(
      JSON.stringify({ error: { message: 'The free models have reached their rate limit. Try again in about ' + Math.ceil(wait) + ' seconds, or choose another model.' } }),
      { status: 429, headers: { 'content-type': 'application/json', 'x-should-retry': 'false' } },
    );
  } });
}

const OPTIONS = '{apiKey:this.config.apiKey,baseURL:this.config.baseURL||"https://api.openai.com/v1"}';
const CLIENT = `this.openAIClient=new e.Ay(${OPTIONS})`;
const TO = `this.openAIClient=new e.Ay((${FREE_GATE})(${OPTIONS},${JSON.stringify(FREE_PACE)},globalThis,this))`;
// V1 never waited over 20 seconds, for anyone. It is in containers, so a change to FREE_GATE must leave this text as it is.
const TO_V1 = `this.openAIClient=new e.Ay((${String(FREE_GATE)
  .replace('root, llm) {', 'root) {')
  .replace(/(get\('retry-after'\)) .*/, '$1);')
  .replace(/\n {4}if \(res\.status === 429 && wait.*/, '')
})(${OPTIONS},${JSON.stringify(FREE_PACE_V1)},globalThis))`;
const TARGETS = [
  {
    name: 'free models: two calls at a time, no long silent wait',
    file: FILES.llmParse,
    alts: [{ from: TO_V1, to: TO }, { from: CLIENT, to: TO }],
    ladder: ['V1', 'fresh'],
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
