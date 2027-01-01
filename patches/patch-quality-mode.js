// Vane: make "quality" (Beta) mode return more sources, stay bounded, and stop padding.
// All targets are in the research/writer chunk. Upstream behaviour being fixed:
//  1. Each quality web_search scrapes <=3 picked results and drops every other
//     search snippet, so quality ends up with fewer sources than speed.
//     -> also return the top 8 unpicked snippets, ranked by their per-query position.
//  2. Writer must produce >=2000 words whatever the question.
//     -> length matches the question.
//  3. A page that fails to scrape (bot walls) or yields no facts vanishes.
//     -> fall back to its search snippet.
//  4. Every 4000-char chunk of every scraped page is a parallel LLM call (unbounded),
//     and facts are concatenated in completion order.
//     -> max 4 chunks per page, facts kept in page order, pages kept in pick order.
//  5. Quality loop allows 25 iterations while the prompt says "up to 10 tools", and
//     re-sends full tool results every iteration.
//     -> 10 iterations; in Balanced and Quality the researcher sees results trimmed to
//        1500 chars each, 2500 for a page Balanced's reader added facts to
//        (the writer still gets the full findings).
//  6. The researcher prompt says "Do not call done early—exhaust your research budget first"
//     and also "Aim for 4-7 information-gathering calls", so models were told to run every
//     iteration, each reading up to 3 pages at 4 chunks.
//     -> the budget line now agrees with 4-7 calls.
//  7. Nothing stops a loop whose searches keep returning pages it already has.
//     -> STALE_ROUNDS rounds in a row with no new page (URL) end the research:
//        2 in Balanced and in Quality, none in Speed (cli/core/effort.mjs).
//  8. Reading pages takes up to 12 model calls a round; freellmapi's free models allow about 24 a minute in all.
//     -> on a freellmapi key a page is its own text (FREE_PAGE_CHARS), with no model call.
//     The pool can still run dry, so Quality waits for it (patch-free-limits) and the research panel says so.
const { run } = require('./lib/apply-targets');
const { FILES, RESEARCH_ROUNDS, STALE_ROUNDS, RESEARCHER_CHARS } = require('./lib/vane');

// Page text per source for the writer on free models; the answer check reads as much of a source (SOURCE_MAX).
const FREE_PAGE_CHARS = 8000;

// Runs at the end of each research round, where `r` is the round's tool results and `b` the research input.
// STOP_V1 (Quality only, two stale rounds) stays as it was written: containers patched with it are upgraded in place.
const STOP_V1 = String.raw`;if("quality"===b.config.mode){let N=0;r.forEach(x=>{x&&"search_results"===x.type&&(x.results||[]).forEach(y=>{let u=y.metadata?.url;u&&!faneSeen.has(u)&&(faneSeen.add(u),N++)})});faneStale=faneSeen.size&&!N?faneStale+1:0;if(faneStale>=2){console.log("fane: quality research stopped after round "+(g+1)+", two rounds found no new page");break}}`;
// The stop for a table of stale rounds; the marker names the version, so a changed table upgrades in place.
const stopFor = (rounds, marker) => String.raw`;{let L=${JSON.stringify(rounds)}[b.config.mode];if(L){let N=0;r.forEach(x=>{x&&"search_results"===x.type&&(x.results||[]).forEach(y=>{let u=y.metadata?.url;u&&!faneSeen.has(u)&&(faneSeen.add(u),N++)})});faneStale=faneSeen.size&&!N?faneStale+1:0;if(faneStale>=L){console.log("fane: "+b.config.mode+" research stopped after round "+(g+1)+", "+L+" round(s) found no new page");break}}}${marker}`;
// STOP_V2: Balanced stopped after one stale round, which cut its sources by a third in the bench (2026-10-31).
const STOP_V2 = stopFor({ balanced: 1, quality: 2 }, '/*fane:stop-2*/');
const STOP = stopFor(STALE_ROUNDS, '/*fane:stop-3*/');
const LOOP_END = '}let l=c.filter(a=>"search_results"===a.type).flatMap(a=>a.results),m=new Map,n=l.map(';

// Called by patch-free-limits with the seconds of a wait; `a` is the session and `j` the research block's id.
const TELL = String.raw`/*fane:tell*/if("quality"===b.config.mode)b.config.llm.faneTell=S=>{let T="The free models have reached their rate limit. Waiting about "+Math.ceil(S)+" seconds.",B=a.getBlock(j);console.log("fane: "+T);B&&"research"===B.type&&(B.data.subSteps.push({id:crypto.randomUUID(),type:"reasoning",reasoning:T}),a.updateBlock(j,[{op:"replace",path:"/data/subSteps",value:B.data.subSteps}]))};`;

const COMPACT_FROM = 'r.forEach((a,b)=>{k.push({role:"tool",id:q[b].id,name:q[b].name,content:JSON.stringify(a)})})';
// Quality only, 1500 characters each.
const COMPACT_V1 = 'r.forEach((a,B)=>{k.push({role:"tool",id:q[B].id,name:q[B].name,content:JSON.stringify("quality"===b.config.mode&&a&&"search_results"===a.type?{...a,results:a.results.map(x=>({title:x.metadata?.title,url:x.metadata?.url,content:String(x.content||"").slice(0,1500)}))}:a)})})';
const COMPACT = `r.forEach((a,B)=>{k.push({role:"tool",id:q[B].id,name:q[B].name,content:JSON.stringify("speed"!==b.config.mode&&a&&"search_results"===a.type?{...a,results:a.results.map(x=>({title:x.metadata?.title,url:x.metadata?.url,content:String(x.content||"").slice(0,x.fane_read?${RESEARCHER_CHARS.read}:${RESEARCHER_CHARS.snippet})}))}:a)})})`;

const TARGETS = [
  {
    name: 'rank snippets',
    from: 'h=g.results.map(a=>({content:a.content||a.title,metadata:{title:a.title,url:a.url,similarity:1,embedding:[]}}))',
    to: 'h=g.results.map((a,R)=>({content:a.content||a.title,metadata:{title:a.title,url:a.url,similarity:1,embedding:[],rank:R}}))',
  },
  {
    name: 'keep pick order',
    from: 'return await Promise.all(o.map(async(b,c)=>{try{let c=await g.A.scrape(',
    to: 'return await Promise.all(o.map(async(b,P)=>{try{let c=await g.A.scrape(',
  },
  {
    name: 'scrape fallback + chunk cap',
    from: 'if(!c)return;let d="",e=(0,h.A)(c.content,4e3,500);await Promise.all(e.map(async b=>{try{let c=await a.llm.generateObject({schema:r,',
    to: 'if(!c){p[P]=b;return}let d="",F=[],e=(0,h.A)(c.content,4e3,500).slice(0,4);await Promise.all(e.map(async(b,x)=>{try{let c=await a.llm.generateObject({schema:r,',
    // patch-scholarly-sources edits the start of `to`; this part stays as written
    marker: 'F=[],e=(0,h.A)(c.content,4e3,500).slice(0,4)',
  },
  {
    name: 'ordered facts + snippets in result',
    from: 'd+=c.extracted_facts+"\\n"}catch(a){console.log("Error extracting information from chunk",a)}})),p.push({...b,content:d})}catch(a){console.log("Error scraping or extracting information from",b.metadata.url,a)}})),p}',
    to: 'F[x]=c.extracted_facts}catch(a){console.log("Error extracting information from chunk",a)}})),d=F.filter(Boolean).join("\\n"),p[P]={...b,content:d||b.content}}catch(a){console.log("Error scraping or extracting information from",b.metadata.url,a),p[P]=b}})),[...p.filter(Boolean),...i.filter(x=>!p.some(y=>y&&y.metadata.url===x.metadata.url)).sort((x,y)=>x.metadata.rank-y.metadata.rank).slice(0,8)]}',
    // patch-web-search replaces the snippet ranking at the end of `to`
    marker: 'd=F.filter(Boolean).join(',
  },
  {
    name: 'writer length',
    from: "ASSISTANT'S RESPONSES SHALL NOT BE LESS THAN AT LEAST 2000 WORDS, COVER EVERYTHING AND FRAME IT LIKE A RESEARCH REPORT.",
    to: 'MATCH THE LENGTH TO THE QUESTION: A NARROW QUESTION GETS A FOCUSED ANSWER OF A FEW HUNDRED WORDS, A BROAD OR MULTI-PART TOPIC CAN RUN TO 2000+ WORDS. NEVER PAD OR REPEAT; EVERY PARAGRAPH MUST ADD INFORMATION FROM THE CONTEXT. FRAME BROAD TOPICS LIKE A RESEARCH REPORT.',
  },
  {
    name: 'iteration budget',
    from: '"balanced"===b.config.mode?6:25',
    // Speed's count is Vane's own. A new number needs this target to become `alts` (the previous `to` as a `from`).
    to: `"balanced"===b.config.mode?${RESEARCH_ROUNDS.balanced}:${RESEARCH_ROUNDS.quality}`,
  },
  {
    name: 'free models read pages without model calls',
    from: '.slice(0,4);await Promise.all(e.map(async(b,x)=>{try{',
    to: `.slice(0,4);if(String(a.llm.config?.apiKey).startsWith("freellmapi-")){p[P]={...b,content:String(e[0]||"").slice(0,${FREE_PAGE_CHARS})||b.content};return}await Promise.all(e.map(async(b,x)=>{try{`,
  },
  {
    name: 'compact researcher context',
    alts: [{ from: COMPACT_V1, to: COMPACT }, { from: COMPACT_FROM, to: COMPACT }],
    ladder: ['V1', 'fresh'],
    marker: '"speed"!==b.config.mode&&a&&"search_results"===a.type',
  },
  {
    name: 'budget line agrees with 4-7 calls',
    from: 'Do not call done early—exhaust your research budget first.',
    to: 'Most questions are covered in 4-7 information-gathering calls; call done once more searches would only repeat what you already have.',
  },
  {
    name: 'pages seen across rounds',
    from: 'for(let g=0;g<d;g++){let l=(0,f.b)(i,b.config.mode,g,d,b.config.fileIds)',
    to: 'let faneSeen=new Set,faneStale=0;for(let g=0;g<d;g++){let l=(0,f.b)(i,b.config.mode,g,d,b.config.fileIds)',
    marker: 'let faneSeen=new Set',
  },
  {
    name: 'Quality says when it waits for the free models',
    from: 'let faneSeen=new Set,faneStale=0;',
    to: `let faneSeen=new Set,faneStale=0;${TELL}`,
    marker: '/*fane:tell*/',
  },
  {
    name: 'stop after rounds without a new page',
    // The upgrade first: LOOP_END also follows STOP_V1, so the plain insertion would add a second stop.
    alts: [{ from: STOP_V2 + LOOP_END, to: STOP + LOOP_END }, { from: STOP_V1 + LOOP_END, to: STOP + LOOP_END }, { from: LOOP_END, to: STOP + LOOP_END }],
    ladder: ['V2', 'V1', 'fresh'],
    marker: '/*fane:stop-3*/',
  },
].map(t => ({ file: FILES.research, ...t }));

module.exports = { TARGETS, STOP, STOP_V1, STOP_V2, TELL, COMPACT, COMPACT_V1 };
if (require.main === module) run('patch-quality-mode', TARGETS);
