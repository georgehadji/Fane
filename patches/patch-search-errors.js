// Vane: a failed search left the question waiting for ever.
// Two causes. (1) Each search of a round runs in one Promise.all, and Vane gives SearXNG ten seconds, so one slow
// query rejected the whole research and threw away what the other queries had found. A query that fails now counts as
// "no results" and is logged. When every query fails the answer is "nothing was found" (patch-sources-required), which
// already says to ask again. (2) Both routes start searchAsync() and nobody caught its rejection, so any other error
// (a model that refuses the key, a provider that is down) was an unhandledRejection in the log and no event for the
// client: the CLI waited until its timeout and the chat stayed at "answering". The error now reaches the client as the
// "error" event both routes already listen for, and the chat's message is stored as "error".
// Server files: Vane must be restarted.
const { run } = require('./lib/apply-targets');
const { FILES } = require('./lib/vane');

const NO_RESULTS = '.catch(E=>(console.log("fane: a search failed:",E&&E.message),{results:[]}))';
const call = (query) => `await (0,d.n)(${query},{...a.searchConfig?a.searchConfig:{}})`;

// `a` is the session. Its emitter throws an "error" event nobody listens for (the tab was closed), hence the listener.
const REPORT = 'console.error("fane: the answer failed:",E),a.emitter.once("error",()=>{}),a.emit("error",{data:String(E&&E.message||E).slice(0,300)})';
const caught = (after = '') => `async searchAsync(a,b){try{return await this.faneSearch(a,b)}catch(E){${REPORT}${after}}}async faneSearch(a,b){`;
const STORE = ';await i.A.update(j.messages).set({status:"error",responseBlocks:a.getAllBlocks()}).where((0,k.Uo)((0,k.eq)(j.messages.chatId,b.chatId),(0,k.eq)(j.messages.messageId,b.messageId))).execute().catch(E=>console.error("fane: could not store the error:",E))';

const TARGETS = [
  {
    name: 'a failed query does not end the research (speed, balanced)',
    file: FILES.research,
    from: `let i=${call('h')},j=[]`,
    to: `let i=${call('h')}${NO_RESULTS},j=[]`,
  },
  {
    name: 'a failed query does not end the research (quality)',
    file: FILES.research,
    from: `let g=${call('f')},h=[]`,
    to: `let g=${call('f')}${NO_RESULTS},h=[]`,
  },
  {
    name: 'an error reaches the client (/api/chat)',
    file: FILES.chatRoute,
    from: 'async searchAsync(a,b){let c=await i.A.query.messages.findFirst(',
    to: `${caught(STORE)}let c=await i.A.query.messages.findFirst(`,
  },
  {
    name: 'an error reaches the client (/api/search)',
    file: FILES.searchRoute,
    from: 'async searchAsync(a,b){let c=await (0,f.L)(',
    to: `${caught()}let c=await (0,f.L)(`,
  },
  {
    // The route rejected its promise with a Response, which Next.js answers with an empty 500.
    name: 'the error has a body (/api/search without stream)',
    file: FILES.searchRoute,
    from: '"error"===e&&b(Response.json({message:"Search error"',
    to: '"error"===e&&a(Response.json({message:"Search error"',
  },
  {
    // It cut the stream without a word; the CLI already reads an "error" line.
    name: 'the error is a line of the stream (/api/search with stream)',
    file: FILES.searchRoute,
    from: 'if("error"===c){if(m.aborted)return;a.error(d)}',
    to: 'if("error"===c){if(m.aborted)return;a.enqueue(k.encode(JSON.stringify({type:"error",data:d?.data||"Search error"})+"\\n")),a.close()}',
  },
];

module.exports = { TARGETS };
if (require.main === module) run('patch-search-errors', TARGETS);
