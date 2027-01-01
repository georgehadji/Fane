// Vane: coding requests in the web UI. "write a Python script that ..." / «γράψε ένα πρόγραμμα που ...» got a
// short research answer. Before classification, next to the image and article hooks, the chat route now hands
// the message to Fane's coding pipeline (cli/code/vane-hook.mjs, mounted at FANE_CODE_DIR); for a coding request
// it answers with the files, the review and the tests and ends the turn, otherwise Vane continues as usual. If the
// hook is missing or throws, Vane continues as usual too. `research` is the article hook's: Vane's own research
// class on this chat's model and mode, used for documentation and for known vulnerabilities of the stack.
//
// The browser code that shows answers rewrites every "[x]" of the text: into citation chips when the answer has
// sources, and "[1]" into nothing when it has none. In code that breaks a[0], [a, b] and the like, so the third
// target leaves an answer alone when it contains CODE_ANSWER_MARKER (cli/code/present.mjs ends every answer of the
// hook with it), and in every other answer (an article, a search answer) rewrites only what OUTSIDE_CODE calls prose.
// That chunk is served with max-age=0: a normal reload picks the change up.
const { run } = require('./lib/apply-targets');
const { FILES, CONFIG_JSON, FANE_CODE_DIR, CODE_ANSWER_MARKER } = require('./lib/vane');
const { FINISH, LAST_ANSWER } = require('./patch-image-chat');
const { CLASSIFY, RESEARCH } = require('./patch-article-chat');

const HOOK = `if(await(async()=>{try{let H=await import(${JSON.stringify(`file://${FANE_CODE_DIR}/vane-hook.mjs`)});return await H.handleCodeRequest(b.followUp,{lastAnswer:${LAST_ANSWER},history:b.chatHistory,mode:b.config.mode,configPath:${JSON.stringify(CONFIG_JSON)},research:${RESEARCH},researchDone:()=>a.emit("data",{type:"researchComplete"}),emit:x=>{let B={id:crypto.randomUUID(),type:"text",data:x};a.emitBlock(B);return B.id},update:(I,x)=>{let B=a.getBlock(I);B&&(B.data=x,a.updateBlock(I,[{op:"replace",path:"/data",value:x}]))}})}catch(E){console.log("fane: code hook unavailable:",E&&E.message);return!1}})()){${FINISH};return}/*fane:code-chat*/`;

// In ChatProvider: `s` is a text block's data and `l` the answer's sources.
const CITATIONS = 's=l.length>0?s.replace(/\\[([^\\]]+)\\]/g,';
const KEEP = `s=s.includes(${JSON.stringify(CODE_ANSWER_MARKER)})?s:`;
const CITATIONS_V1 = KEEP + CITATIONS.slice(2); // before other answers' code was left alone

// Stands in for the text in both of Vane's rewrites: its .replace() skips fenced blocks (also one still streaming, and
// one indented in a list or quote) and inline code spans, which end at a blank line so that a stray backtick does not
// hide the citations of the next paragraphs. Injected as source text: no imports, no closure, ASCII, no backticks.
function OUTSIDE_CODE(text) {
  return {
    replace: function (pattern, by) {
      var code = /(?:^|\n)[ \t>]*(\x60{3,}(?=[^\x60\n]*(?:\n|$))|~{3,})[^\n]*(?=\n|$)[\s\S]*?(?:\n[ \t>]*\1[\x60~]*[ \t]*\r?(?=\n|$)|$)|(\x60+)(?!\x60)(?:(?!\n[ \t]*\r?\n)[\s\S])*?[^\x60]\2(?!\x60)/g;
      var out = '', from = 0, m;
      while ((m = code.exec(text))) {
        out += text.slice(from, m.index).replace(pattern, by) + m[0];
        from = code.lastIndex;
      }
      return out + text.slice(from).replace(pattern, by);
    },
  };
}
// The swap sits in the condition, so the branch for an answer without sources (s.replace(d,"")) gets it too.
const CITATIONS_TO = `${KEEP}(s=(${OUTSIDE_CODE})(s),l.length)>0?${CITATIONS.slice(CITATIONS.indexOf('s.replace'))}`;

const TARGETS = [
  {
    name: 'coding requests answered with code',
    file: FILES.chatRoute,
    from: CLASSIFY,
    to: HOOK + CLASSIFY,
    marker: '/*fane:code-chat*/',
  },
  {
    // Upgrade for a hook installed before follow-up edits: hand over the previous answer and the history. The second
    // form is what patch-pipeline-abort leaves (it put `signal` in front), the first the hook before that patch ran.
    name: 'code hook can read the previous answer',
    file: FILES.chatRoute,
    ladder: ['V1', 'V1+pipeline-abort'],
    alts: [
      { from: 'handleCodeRequest(b.followUp,{mode:b.config.mode,configPath:', to: `handleCodeRequest(b.followUp,{lastAnswer:${LAST_ANSWER},history:b.chatHistory,mode:b.config.mode,configPath:` },
      { from: 'handleCodeRequest(b.followUp,{signal:a.faneSignal,mode:b.config.mode,configPath:', to: `handleCodeRequest(b.followUp,{signal:a.faneSignal,lastAnswer:${LAST_ANSWER},history:b.chatHistory,mode:b.config.mode,configPath:` },
    ],
    // No marker: the article hook holds the same lastAnswer/history text, so a marker made from it counted this hook as
    // upgraded. Each alt's `to` starts with handleCodeRequest(, which is enough (and the second is what abort leaves).
  },
  {
    name: 'code answers keep their brackets',
    file: FILES.chatClient,
    ladder: ['fresh', 'V1'],
    alts: [
      { from: CITATIONS, to: CITATIONS_TO },
      { from: CITATIONS_V1, to: CITATIONS_TO },
    ],
  },
];

module.exports = { TARGETS };
if (require.main === module) run('patch-code-chat', TARGETS);
