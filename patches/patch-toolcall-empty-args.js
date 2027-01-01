// Fix Vane bug: streamed tool-call continuation chunks with empty arguments
// crash with "Error:  is empty" (first chunk already falls back to "{}").
// Second bug: a tool name Vane does not know ended the whole question. Free models sometimes put the whole call into the
// name ({"type": "web_search", "queries": [...]}). Such a call is run if the tool's schema accepts it; any other unknown
// name goes back to the model as an error and the research goes on.
const { run } = require('./lib/apply-targets');
const { FILES } = require('./lib/vane');

// Injected as source text: ASCII and closure-free.
function UNKNOWN_TOOL(name, tools, config) {
  var call = null;
  try { call = JSON.parse(name); } catch (err) { /* an ordinary wrong name */ }
  var tool = call && tools.get(call.type || call.name);
  var args = tool && tool.schema.safeParse(call.arguments || call.parameters || call);
  if (args && args.success) return tool.execute(args.data, config);
  return { type: 'error', error: 'No tool is named ' + String(name).slice(0, 100) + '. The tools are: ' + Array.from(tools.keys()).join(', ') };
}

const TARGETS = [
  {
    name: 'empty tool-call arguments',
    file: FILES.llmParse,
    from: 'return b.arguments+=a.function?.arguments||"",{...b,arguments:(0,n.parse)(b.arguments)}',
    to: 'return b.arguments+=a.function?.arguments||"",{...b,arguments:(0,n.parse)(b.arguments.trim()||"{}")}',
  },
  {
    name: 'unknown tool name',
    file: FILES.research,
    from: 'if(!d)throw Error(`Action with name ${a} not found`);return d.execute(b,c)',
    to: `if(!d)return(${UNKNOWN_TOOL})(a,this.actions,c);return d.execute(b,c)`,
  },
];

module.exports = { TARGETS, UNKNOWN_TOOL };
if (require.main === module) run('patch-toolcall-empty-args', TARGETS);
