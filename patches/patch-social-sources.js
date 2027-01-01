// Vane: make the Social ("discussions") source return anything at all.
// Targets are in chunks/641.js. Runs after patch-scholarly-sources.js (file order) and
// builds on it when present; every target that depends on it has a fallback.
//  1. social_search only searched the "reddit" engine, which SearXNG ships disabled and
//     Reddit blocks (JSON API 403, "access denied"): every Social-only answer had 0 sources.
//     -> search Hacker News, Lemmy posts/comments, Stack Overflow, Super User, Ask Ubuntu.
//  2. Reddit itself through web engines: each query also runs as "site:reddit.com ..."
//     on the Brave Search API, Tavily and Yandex (REDDIT_ENGINES; Bing ignores site: and is
//     left out), and only reddit.com results are kept. X (Twitter) the same way: "site:x.com ...",
//     keeping only post URLs (x.com or twitter.com /<handle>/status/<id>).
//  3. The tool also needed the classifier's discussionSearch flag. -> the Social toggle
//     alone enables it.
//  4. Tool description taught sentence queries; forum engines return 0 for those.
//     -> ask for 2-6 key terms.
//  5. Platform and date were dropped. -> prefix "[Hacker News | 2025-03-14]"; ranking
//     keeps using the original text.
//  6. Writer: community posts are opinions; report consensus, disagreement and dates.
//  7. The writer saw that prefix as a citation and wrote "[X | 2026-12-30]" instead of the source's number, so the answer
//     had no chips. -> in the writer's prompt only (both routes) it becomes attributes of the <result> tag (RESULT_TAG);
//     the stored source keeps the prefix, which the source cards and the page reader use.
const { run } = require('./lib/apply-targets');
const { FILES, RANK_ON_ORIGINAL_TEXT } = require('./lib/vane');

// Injected code below must contain no backticks; ${...} is only used to splice these constants.
// A reddit.com URL (any subdomain), as a JS regex literal.
const REDDIT_URL = String.raw`/^https?:\/\/(?:[\w-]+\.)*reddit\.com(?:[\/?#]|$)/`;
// An X post (profiles, searches and hashtag pages say little on their own), as a JS regex literal.
const X_URL = String.raw`/^https?:\/\/(?:(?:www|mobile)\.)?(?:x|twitter)\.com\/\w+\/status\/\d+/`;

// Platform/date prefix for forum, Reddit and X results; `byHost` labels a web engine's result by its URL.
const social = (byHost) => String.raw`r=>{let N={hackernews:"Hacker News","lemmy posts":"Lemmy","lemmy comments":"Lemmy comment",stackoverflow:"Stack Overflow",superuser:"Super User",askubuntu:"Ask Ubuntu"}[String(r.engine||"")]||${byHost};if(!N)return r;let D=r.publishedDate?String(r.publishedDate).slice(0,10):"";return{...r,fane_text:r.fane_text||r.content||r.title,content:"["+[N,D].filter(Boolean).join(" | ")+"] "+(r.content||r.title)}}`;
const SOCIAL = social(String.raw`(${REDDIT_URL}.test(String(r.url||""))?"Reddit":${X_URL}.test(String(r.url||""))?"X":"")`);
const SOCIAL_V1 = social(String.raw`(${REDDIT_URL}.test(String(r.url||""))?"Reddit":"")`); // before X

// Engines for the site:reddit.com and site:x.com searches. The two keyed ones (searxng/settings.yml) are not loaded
// without their key, and SearXNG then drops their names, so Yandex alone is left. Google, DuckDuckGo, Brave and
// Startpage, named by the first version, are blocked from this network and only added waiting time.
const REDDIT_ENGINES = ['brave api', 'tavily', 'yandex'];
// One site search per entry, in parallel with the forum engines; `v` names its results, `re` keeps that site's URLs.
const REDDIT = { v: 'R', site: 'reddit.com', re: REDDIT_URL };
const X = { v: 'X', site: 'x.com', re: X_URL };
const search = (engines, sites) => String.raw`return{type:"search_results",results:await(async()=>{let o={llm:b.llm,embedding:b.embedding,mode:b.mode,researchBlock:c,session:b.session},[F,${sites.map(s => s.v)}]=await Promise.all([(0,e.k)({...o,queries:a.queries,searchConfig:{engines:["hackernews","lemmy posts","lemmy comments","stackoverflow","superuser","askubuntu"]}}),${sites.map(s => String.raw`(0,e.k)({...o,queries:a.queries.map(x=>"site:${s.site} "+x),searchConfig:{engines:${JSON.stringify(engines)}}})`)}]);return[...F,${sites.map(s => String.raw`...${s.v}.filter(x=>${s.re}.test(String(x.metadata&&x.metadata.url)))`)}]})()}`;
const SEARCH = search(REDDIT_ENGINES, [REDDIT, X]);
const SEARCH_V2 = search(REDDIT_ENGINES, [REDDIT]); // before X
const SEARCH_V1 = search(['yandex', 'google', 'duckduckgo', 'brave', 'startpage'], [REDDIT]);

// Rest of a <result ...> tag and its text, for a result's content. A page found by several queries has its chunks joined, so
// the same prefix can come again at the start of a later line. Injected as source text: no closure, ASCII, no backticks.
function RESULT_TAG(content) {
  var text = String(content), m = /^\[(Reddit|Hacker News|Lemmy(?: comment)?|Stack Overflow|Super User|Ask Ubuntu|X)(?: \| (\d{4}-\d{2}-\d{2}))?\] /.exec(text);
  if (!m) return '>' + text;
  return ' platform="' + m[1] + '"' + (m[2] ? ' date="' + m[2] + '"' : '') + '>' + text.split('\n').map(function (l) { return l.indexOf(m[0]) === 0 ? l.slice(m[0].length) : l; }).join('\n');
}
const RESULT_FROM = 'title=${a.metadata.title}>${a.content}</result>';
const RESULT_TO = `title=\${a.metadata.title}\${(${RESULT_TAG})(a.content)}</result>`;

const POSTS_RULE_V1 = '    - Some sources start with a bracket such as [Reddit], [Hacker News | 2025-03-14] or [Stack Overflow]. These are posts by individuals: opinions, anecdotes and advice, not established facts.';
const POSTS_RULE = '    - Some sources carry platform="Reddit", "Hacker News", "X" or the like, often with a date. These are posts by individuals: opinions, anecdotes and advice, not established facts. Cite a post like any other source, by its result index in brackets, never by its platform or date.';

// A target may list alternative from/to pairs (with and without the scholarly patch).
const TARGETS = [
  {
    name: 'social toggle enables the tool',
    from: 'enabled:a=>a.sources.includes("discussions")&&!1===a.classification.classification.skipSearch&&!0===a.classification.classification.discussionSearch',
    to: 'enabled:a=>a.sources.includes("discussions")&&!1===a.classification.classification.skipSearch/*fane:social-toggle*/',
  },
  {
    name: 'forum engines + Reddit via site search',
    alts: [
      { from: 'return{type:"search_results",results:await (0,e.k)({llm:b.llm,embedding:b.embedding,mode:b.mode,queries:a.queries,researchBlock:c,session:b.session,searchConfig:{engines:["reddit"]}})}', to: SEARCH },
      { from: SEARCH_V1, to: SEARCH }, // a container patched with the first engine list
      { from: SEARCH_V2, to: SEARCH }, // a container patched before X was searched
    ],
    ladder: ['fresh', 'V1', 'V2'],
    // patch-x-search edits the text this target writes; only SEARCH (not V1/V2) has the X site search
    marker: '"site:x.com "+x',
  },
  {
    name: 'keyword-style social queries',
    from: 'You can provide up to 3 queries at a time. Make sure the queries are specific and relevant to the user\'s needs.\n\nFor example, if the user is interested in public opinion on electric vehicles, your queries could be:\n1. "Electric vehicles public opinion 2024"\n2. "Social media discussions on EV adoption"\n3. "Trends in electric vehicle usage"',
    to: 'You can provide up to 3 queries at a time. Forum search engines (Hacker News, Lemmy, Stack Exchange, Reddit) match keywords and return nothing for long sentences: write each query as 2-6 key terms, with no filler words, no years and no question phrasing. Do not add words like "reddit", "opinion" or "discussion"; the tool already searches discussion sites.\n\nFor example, if the user is interested in public opinion on electric vehicles, your queries could be:\n1. "electric car ownership"\n2. "EV charging problems"\n3. "EV battery degradation"',
  },
  {
    name: 'platform and date in results',
    alts: [
      { from: 'c=(b.results||[]).map(r=>{let A=', to: `c=(b.results||[]).map(${SOCIAL}).map(r=>{let A=` },
      { from: 'let b=await a.json(),c=b.results,d=b.suggestions;', to: `let b=await a.json(),c=(b.results||[]).map(${SOCIAL}),d=b.suggestions;` },
      // a container patched before X results were labelled
      { from: `c=(b.results||[]).map(${SOCIAL_V1}).map(r=>{let A=`, to: `c=(b.results||[]).map(${SOCIAL}).map(r=>{let A=` },
      { from: `c=(b.results||[]).map(${SOCIAL_V1}),d=b.suggestions;`, to: `c=(b.results||[]).map(${SOCIAL}),d=b.suggestions;` },
    ],
    // the first pair is a fresh Vane with and without patch-scholarly-sources' .map() in front
    ladder: ['fresh+scholarly', 'fresh', 'V1+scholarly', 'V1'],
  },
  RANK_ON_ORIGINAL_TEXT, // shared with patch-scholarly-sources; a no-op when that ran first
  {
    name: 'writer treats posts as opinions',
    ladder: ['V1', 'fresh'],
    alts: [{ from: POSTS_RULE_V1, to: POSTS_RULE }, { from: '\n\n    ### Citation Requirements', to: `\n\n    ### Community sources\n${POSTS_RULE}` + '\n    - Report what most posters agree on and where they disagree, attribute claims ("several Hacker News commenters report ..."), and give dates when opinions may be outdated.\n    - Never present a single post as fact, and say so when the discussion sources are few or one-sided.\n\n    ### Citation Requirements' }],
    marker: 'never by its platform or date',
  },
  { name: 'writer sees the platform as an attribute (chat)', file: FILES.chatRoute, from: RESULT_FROM, to: RESULT_TO },
  { name: 'writer sees the platform as an attribute (search)', file: FILES.searchRoute, from: RESULT_FROM, to: RESULT_TO },
].map(t => ({ file: FILES.research, ...t }));

module.exports = { TARGETS, SOCIAL, REDDIT_URL, X_URL, RESULT_TAG };
if (require.main === module) run('patch-social-sources', TARGETS);
