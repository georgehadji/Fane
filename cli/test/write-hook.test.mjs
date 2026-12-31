import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { cleanMarkdown, renderArticleFailure, renderArticleProgress, renderArticleResult } from '../write/present.mjs';
import { handleArticleRequest } from '../write/vane-hook.mjs';
import { ANSWER_MARKER, tagged } from '../image/present.mjs';
import { sourcesSection } from '../write/checks.mjs';
import { isArticleEdit, needsNewFacts, parseArticleAnswer, targetLanguage } from '../write/edit.mjs';

const require = createRequire(import.meta.url);
const { planPatch } = require('../../patches/lib/apply-targets.js');
const { FILES, FANE_WRITE_DIR, CONFIG_JSON } = require('../../patches/lib/vane.js');

const SOURCES = [
  { title: 'Tidal energy in Orkney', url: 'https://example.org/a', content: 'The Orkney site supplied 1,200 homes.' },
  { title: 'Costs of marine power', url: 'https://example.org/b', content: 'Costs fell by 40%.' },
  { title: 'Wind versus tide', url: 'https://example.org/c', content: 'Tides are predictable.' },
];

// ---- presenters ----

test('cleanMarkdown removes HTML tags and keeps Markdown and plain angle brackets', () => {
  assert.equal(cleanMarkdown('# T\n\nA <img src=x onerror=alert(1)> b <script>x</script> and 3 < 4 > 2 **bold**'), '# T\n\nA  b x and 3 < 4 > 2 **bold**');
  assert.equal(cleanMarkdown('<!-- hidden -->text'), 'text');
  // nested tags do not rebuild a tag once the inner one is removed
  assert.doesNotMatch(cleanMarkdown('<<img src=x onerror=alert(1)>img src=x onerror=alert(1)>'), /<img/);
  assert.doesNotMatch(cleanMarkdown('<<iframe>iframe src="https://evil.example">'), /<iframe/);
});

test('cleanMarkdown leaves code alone: generics in spans, HTML in fences; tags around a span still go', () => {
  assert.equal(cleanMarkdown('Returns `Promise<string>` or `Array<T>` here'), 'Returns `Promise<string>` or `Array<T>` here');
  const fenced = 'Example:\n\n```html\n<div class="a"><img src="x.png"></div>\n```\n\nDone <b>now</b>.';
  assert.equal(cleanMarkdown(fenced), 'Example:\n\n```html\n<div class="a"><img src="x.png"></div>\n```\n\nDone now.');
  assert.doesNotMatch(cleanMarkdown('<img `x` onerror=alert(1)>'), /onerror/);
  assert.doesNotMatch(cleanMarkdown('<<img src=x onerror=alert(1)>img src=`y` onerror=alert(1)>'), /<img/);
  // the article body escapes what is left of an unclosed tag in prose, and shows code as written
  const article = ['# T', '', 'See `List<int>` and <iframe src=x', '', '```', '<p>kept</p>', '```', ''].join('\n');
  const html = renderArticleResult(RESULT({ article }));
  assert.match(html, /`List<int>`/);
  assert.match(html, /&lt;iframe src=x/);
  assert.match(html, /<p>kept<\/p>/);
});

test('progress without a draft is one status paragraph, in the language of the article', () => {
  const en = renderArticleProgress({ lang: 'en', phases: [{ phase: 'sources', status: 'done' }, { phase: 'outline', status: 'ok' }], running: 'draft', draft: null });
  assert.match(en, /^<p role="status"/);
  assert.match(en, /Writing the draft…/);
  assert.match(en, /Writing the draft…<br>2 steps done<\/p>$/); // a count, not a growing list of names
  const el = renderArticleProgress({ lang: 'el', phases: [], running: 'sources', draft: null });
  assert.match(el, /Αναζήτηση πηγών…/);
});

test('progress with a draft shows it numbered from 1 with its sources, above the status', () => {
  const html = renderArticleProgress({ lang: 'en', phases: [{ phase: 'draft', status: 'ok' }], running: 'factcheck', draft: { text: '# Tides\n\nCosts fell [3]. Homes [1].', sources: SOURCES } });
  assert.ok(html.startsWith('# Tides\n\nCosts fell [¹](https://example.org/c). Homes [²](https://example.org/a).')); // links, not "[n]": Vane would turn that into a chip for its own sources
  assert.match(html, /## Sources\n\n1\. <a href="https:\/\/example\.org\/c">Wind versus tide<\/a>\n2\. <a href="https:\/\/example\.org\/a">Tidal energy in Orkney<\/a>\n\n<p/);
  assert.match(html, /Draft\. Checking and editing next…/);
  assert.ok(html.indexOf('## Sources') < html.indexOf('<p role="status"'));
});

const RESULT = (over = {}) => ({
  ok: true, article: '# Tides\n\nCosts fell [1].\n\n## Sources\n\n1. [A](https://example.org/a)\n', language: 'en', mode: 'balanced', words: 412, sources: [{}],
  cost: 0.0123, ms: 47_000, degraded: [], checks: { ok: true, items: [{ name: 'length', level: 'ok', detail: '412 words' }] }, ...over,
});

test('the result is the article followed by one summary paragraph', () => {
  const html = renderArticleResult(RESULT());
  assert.ok(html.startsWith('# Tides'));
  assert.match(html, /412 words · 1 source · ≈ \$0\.012 · 47s · Balanced/);
  assert.equal((html.match(/<p role="status"/g) || []).length, 1);
  assert.match(renderArticleResult(RESULT({ language: 'el', sources: [{}, {}] })), /412 λέξεις · 2 πηγές/);
});

test('an unclosed tag at the end of an article is not closed by the sources list after it', () => {
  for (const tail of ['<iframe src="https://evil.example/" height="900"', '<!-- the rest is hidden']) {
    const article = `# Tides\n\nCosts fell [1].\n\n${tail}`;
    const html = [renderArticleResult(RESULT({ article, sources: SOURCES })), renderArticleProgress({ lang: 'en', phases: [], running: 'factcheck', draft: { text: article, sources: SOURCES } })];
    for (const h of html) {
      assert.doesNotMatch(h, /<iframe|<!--/);
      assert.match(h, /&lt;(?:iframe|!--)/);
    }
  }
});

test('a source title with a comma is written as an HTML link, and read back by the editor', () => {
  // Vane rewrites any "[...]" in an answer with sources, split at its commas: "[Earth, moon and sun](url)" showed as "[Earth]" + a link
  const html = renderArticleResult(RESULT({ sources: [{ title: 'The Earth, moon & sun', url: 'https://example.org/a?x=1&y="2"' }] }));
  assert.match(html, /\n1\. <a href="https:\/\/example\.org\/a\?x=1&y=%222%22">The Earth, moon &amp; sun<\/a>\n/);
  const back = parseArticleAnswer(html.replace('Costs fell', `${'Filler words for length. '.repeat(20)}Costs fell`));
  assert.deepEqual(back.sources, [{ title: 'The Earth, moon & sun', url: 'https://example.org/a?x=1&y=%222%22', content: '' }]);
});

test('citations in the finished article become superscript links; the sources list is written again from the sources', () => {
  const html = renderArticleResult(RESULT({
    article: '# T\n\nA claim [1]. Two [1, 2]. A third [12].\n\n## Sources\n\n1. [A](https://example.org/a)\n2. [B](https://example.org/b)\n',
    sources: [{ url: 'https://example.org/a' }, { url: 'https://example.org/b' }],
  }));
  assert.match(html, /A claim \[¹\]\(https:\/\/example\.org\/a\)\./);
  assert.match(html, /Two \[¹\]\(https:\/\/example\.org\/a\) \[²\]\(https:\/\/example\.org\/b\)\./);
  assert.match(html, /A third ¹²\./); // no source 12: a plain superscript
  assert.match(html, /## Sources\n\n1\. <a href="https:\/\/example\.org\/a">example\.org<\/a>\n2\. <a href="https:\/\/example\.org\/b">example\.org<\/a>\n\n<p/);
  assert.doesNotMatch(html, /\[\d+\]/);
});

test('degraded phases and weak checks are listed, escaped, at most six, without repeats', () => {
  const degraded = ['the critique failed: <b>x</b>', 'the critique failed: <b>x</b>', 'a', 'b', 'c', 'd', 'e'];
  const html = renderArticleResult(RESULT({ degraded, checks: { ok: false, items: [{ name: 'numbers', level: 'warn', detail: '1 sentence with numbers not in the cited source' }] } }));
  assert.match(html, /the critique failed: &lt;b&gt;x&lt;\/b&gt;/);
  assert.equal((html.match(/the critique failed/g) || []).length, 1);
  assert.equal((html.match(/<br>/g) || []).length, 6); // the summary plus at most six notes
  assert.doesNotMatch(renderArticleResult(RESULT({ degraded: ['x'], article: '# T <img src=x onerror=1>' })), /<img/);
});

test('failures explain credits, keys and other errors', () => {
  assert.match(renderArticleFailure({ status: 402, error: 'x' }), /no credits left/);
  assert.match(renderArticleFailure({ status: 401, error: 'x' }), /refused the API key/);
  assert.match(renderArticleFailure({ error: 'no sources found <b>' }), /no sources found &lt;b&gt;/);
  assert.match(renderArticleFailure({ error: 'x' }, 'el'), /Δεν μπόρεσα να γράψω το άρθρο/);
  // a failed run is the whole answer: body size with a bold lead, never the dimmed status line
  assert.match(renderArticleFailure({ error: 'x' }), /^<p role="status"><strong>The article could not be written\.<\/strong> x<\/p>$/);
});

// ---- the chat hook ----

const model = (id, pin, pout) => ({ id, name: id, created: 1_790_000_000, context_length: 200000, architecture: { output_modalities: ['text'] }, pricing: { prompt: String(pin), completion: String(pout) }, supported_parameters: ['response_format'] });
const MODELS = [model('alpha/m1', 1e-6, 4e-6), model('beta/m2', 2e-6, 8e-6), model('gamma/m3', 3e-6, 12e-6)];
const TRIAL = Object.fromEntries(MODELS.map(m => [m.id, { en: { ok: true, tellsPerThousand: 0 }, el: { ok: true, tellsPerThousand: 0 }, json: { ok: true } }]));
const reply = (content) => ({ choices: [{ message: { content }, finish_reason: 'stop' }], usage: { cost: 0.002 } });
const sentence = 'Tidal turbines in Orkney supplied about 1,200 homes last winter';
const draft = `# Tides at work\n\n## Case\n\n${Array.from({ length: 30 }, (_, i) => `${sentence} and the crews learned the work [${(i % 3) + 1}].`).join(' ')}`;

function fakeClient() {
  const calls = [];
  return {
    calls,
    models: async () => MODELS,
    chat: async (body) => {
      const sys = body.messages[0].content;
      const role = sys.includes('planning a researched article') ? 'outline' : sys.includes('senior journalist') ? 'draft' : sys.includes('web search queries') ? 'queries' : 'other';
      calls.push({ role, model: body.model });
      if (role === 'queries') return reply(JSON.stringify({ queries: ['tidal power', 'marine energy', 'ocean energy'] }));
      if (role === 'outline') return reply(JSON.stringify({ title: 'T', sections: [{ heading: 'h', points: [], sources: [1], words: 300 }] }));
      return reply(draft);
    },
  };
}

function ui() {
  const blocks = new Map(), events = [];
  return {
    events, blocks,
    emit: (x) => { blocks.set('b1', x); events.push(['emit', x]); return 'b1'; },
    update: (id, x) => { blocks.set(id, x); events.push(['update', x]); },
  };
}

test('the hook leaves other messages to Vane', async () => {
  const u = ui();
  assert.equal(await handleArticleRequest('what is the weather', { ...u, research: async () => SOURCES, client: fakeClient(), trial: TRIAL }), false);
  assert.deepEqual(u.events, []);
});

test('an article request in Speed mode: status, draft, then the finished article, with Vane\'s research and the mode\'s models', async () => {
  const u = ui(), client = fakeClient(), searched = [];
  let closed = 0;
  const handled = await handleArticleRequest('write an article about tidal power', {
    ...u, mode: 'speed', client, trial: TRIAL, researchDone: () => { closed++; },
    research: async (q) => { searched.push(q); return SOURCES; },
  });
  assert.equal(handled, true);
  assert.deepEqual(searched, ['tidal power']);
  assert.equal(closed, 1); // Vane's research display is closed once the sources are in
  assert.match(u.events[0][1], /Researching sources…/);
  assert.ok(u.events.some(([, x]) => x.startsWith('# Tides at work') && /Draft\. Checking and editing next/.test(x))); // the draft shows while checks would run
  const final = u.blocks.get('b1');
  assert.ok(final.startsWith('# Tides at work'));
  assert.match(final, /## Sources/);
  assert.match(final, /words · 3 sources · ≈ \$0\.00\d · \d+s · Speed/);
  assert.ok(final.endsWith(ANSWER_MARKER)); // the image/video search buttons stay hidden
  assert.deepEqual(client.calls.map(c => c.role), ['outline', 'draft']);
});

test('the Vane mode picks the price band; an unknown mode falls back to Balanced', async () => {
  const cheap = fakeClient(), dear = fakeClient();
  await handleArticleRequest('write an article about tidal power', { ...ui(), mode: 'speed', client: cheap, trial: TRIAL, research: async () => SOURCES });
  await handleArticleRequest('write an article about tidal power', { ...ui(), mode: 'quality', client: dear, trial: TRIAL, research: async () => SOURCES });
  assert.equal(cheap.calls.find(c => c.role === 'draft').model, 'alpha/m1');
  assert.equal(dear.calls.find(c => c.role === 'draft').model, 'gamma/m3');
  const odd = fakeClient();
  await handleArticleRequest('write an article about tidal power', { ...ui(), mode: 'turbo', client: odd, trial: TRIAL, research: async () => SOURCES });
  assert.ok(odd.calls.some(c => c.role === 'draft'));
});

test('a Greek request is researched in Greek and English and answered with Greek status words', async () => {
  const u = ui(), searched = [];
  await handleArticleRequest('γράψε ένα άρθρο για την παλιρροϊκή ενέργεια', { ...u, mode: 'speed', client: fakeClient(), trial: TRIAL, research: async (q) => { searched.push(q); return SOURCES; } });
  assert.deepEqual(searched.sort(), ['tidal power', 'την παλιρροϊκή ενέργεια']);
  assert.match(u.events[0][1], /Αναζήτηση πηγών…/);
});

test('a Greek request about a Latin-script name is still written in Greek', async () => {
  const u = ui();
  await handleArticleRequest('γράψε ένα άρθρο για το iPhone 17', { ...u, mode: 'speed', client: fakeClient(), trial: TRIAL, research: async () => SOURCES });
  assert.match(u.events[0][1], /Αναζήτηση πηγών…/);
});

test('research that finds nothing is tried twice, then reported as the reason', async () => {
  const u = ui();
  let n = 0;
  await handleArticleRequest('write an article about tidal power', { ...u, mode: 'speed', client: fakeClient(), trial: TRIAL, research: async () => { n++; return []; } });
  assert.equal(n, 2);
  assert.match(u.blocks.get('b1'), /The article could not be written\./);
  assert.match(u.blocks.get('b1'), /no sources found/);
});

test('no OpenRouter provider, or no model that passed the trial, is explained in the answer', async () => {
  const none = ui();
  assert.equal(await handleArticleRequest('write an article about tides', { ...none, research: async () => SOURCES, readConfig: async () => JSON.stringify({ modelProviders: [] }), trial: TRIAL }), true);
  assert.match(none.blocks.get('b1'), /needs an OpenRouter provider/);
  const noTrial = ui();
  await handleArticleRequest('write an article about tides', { ...noTrial, research: async () => SOURCES, client: fakeClient(), trial: {} });
  assert.match(noTrial.blocks.get('b1'), /No text model has passed the trial for English/);
});

test('a failing update or a crash inside the pipeline never throws into Vane', async () => {
  const u = ui();
  u.update = () => { throw new Error('block gone'); };
  assert.equal(await handleArticleRequest('write an article about tides', { ...u, mode: 'speed', client: fakeClient(), trial: TRIAL, research: async () => SOURCES, log: () => {} }), true);
  const v = ui();
  assert.equal(await handleArticleRequest('write an article about tides', { ...v, client: fakeClient(), trial: TRIAL, research: async () => SOURCES, pipeline: async () => { throw new Error('boom'); }, log: () => {} }), true);
  assert.match(v.blocks.get('b1'), /boom/);
});

// ---- the patch ----

const { TARGETS: ARTICLE } = require('../../patches/patch-article-chat.js');
const { TARGETS: IMAGE } = require('../../patches/patch-image-chat.js');
const CLASSIFY = IMAGE[0].from;
const ROUTE = `async function s(a,b){x;${CLASSIFY}{}).then(q=>q);m=null;y}`;

test('the article patch imports the hook from FANE_WRITE_DIR and hands over Vane\'s research', () => {
  assert.equal(ARTICLE.length, 2); // the hook, and the upgrade for a hook installed before follow-up edits
  const [t] = ARTICLE;
  assert.equal(t.file, FILES.chatRoute);
  assert.ok(t.to.includes(`file://${FANE_WRITE_DIR}/vane-hook.mjs`));
  assert.ok(t.to.includes(JSON.stringify(CONFIG_JSON)));
  for (const need of ['handleArticleRequest(b.followUp', 'mode:b.config.mode', 'new f.A().research(a,', 'C.classification.skipSearch=!1', 'researchDone:()=>a.emit("data",{type:"researchComplete"})', 'a.emit("end",{})']) assert.ok(t.to.includes(need), need);
  assert.ok(t.to.endsWith(CLASSIFY) && t.to.includes(t.marker)); // Vane's own step follows the hook
});

test('the article and image patches apply in either order, and again, to the same two hooks', () => {
  const all = [IMAGE[0], ARTICLE[0]];
  const apply = (order) => {
    let files = { [FILES.chatRoute]: ROUTE };
    for (const t of order) { const r = planPatch(files, [t]); assert.deepEqual(r.errors, [], t.name); files = r.next; }
    const again = planPatch(files, order);
    assert.deepEqual([again.errors, again.applied], [[], []]); // a second pass changes nothing
    return files[FILES.chatRoute];
  };
  for (const text of [apply(all), apply([...all].reverse())]) {
    assert.equal((text.match(/handleArticleRequest/g) || []).length, 1);
    assert.equal((text.match(/handleImageRequest/g) || []).length, 1);
    assert.ok(text.indexOf('fane:article-chat') < text.indexOf(CLASSIFY) && text.indexOf('fane:image-chat') < text.indexOf(CLASSIFY));
  }
});

// ---- follow-up edits ----

test('edit requests are recognised in English and Greek; questions and new topics are not', () => {
  for (const q of ['make it shorter', 'Please shorten the introduction', 'rewrite the conclusion', 'now translate it to English', 'add a paragraph about costs', 'more formal please', 'κάνε το πιο σύντομο', 'Ξαναγράψε την εισαγωγή', 'μετάφρασέ το στα αγγλικά', 'πιο απλά, παρακαλώ']) assert.equal(isArticleEdit(q), true, q);
  for (const q of ['what is tidal power', 'why did you cite source 2', 'explain the second section', 'ποια είναι η πηγή 3', 'tell me more']) assert.equal(isArticleEdit(q), false, q);
  // praise, thanks and questions after an article are for Vane to answer, not paid rewrites
  for (const q of ['Πολύ καλό, ευχαριστώ!', 'Πολύ ενδιαφέρον. Ποιος το χρηματοδοτεί;', 'Πολύ ενδιαφέρον. Ποιος το χρηματοδοτεί;', 'a bit confusing, why did costs fall?', 'less is more?', 'too good, thanks']) assert.equal(isArticleEdit(q), false, q);
  for (const q of ['shorten it; keep the title', 'too long', 'πολύ μεγάλο, κόψ\' το']) assert.equal(isArticleEdit(q), true, q);
  // a post made from the article is not an edit of it
  for (const q of ['make a LinkedIn post from it', 'κάνε το ανάρτηση για το LinkedIn', 'turn it into a Facebook post']) assert.equal(isArticleEdit(q), false, q);
  assert.equal(isArticleEdit('add a paragraph about LinkedIn'), true);
});

test('the language of an edit follows a translation request only when the language ends the sentence', () => {
  assert.equal(targetLanguage('translate it to English', 'el'), 'en');
  assert.equal(targetLanguage('μετάφρασέ το στα αγγλικά', 'el'), 'en');
  assert.equal(targetLanguage('translate this into Greek, please', 'en'), 'el');
  assert.equal(targetLanguage('add a line to Greek readers about costs', 'en'), 'en');
  assert.equal(targetLanguage('make it shorter', 'el'), 'el');
});

const previous = () => tagged(renderArticleResult(RESULT({ article: draft + sourcesSection(SOURCES, 'en'), sources: SOURCES, words: 450 })));

test('an earlier answer is read back as the article, with [n] citations and its sources', () => {
  const p = parseArticleAnswer(previous());
  assert.ok(p.body.startsWith('# Tides at work'));
  assert.match(p.body, /work \[1\]\./);
  assert.match(p.body, /work \[3\]\./);
  assert.doesNotMatch(p.body, /[¹²³]|<p|Sources/);
  assert.deepEqual(p.sources.map(s => [s.title, s.url]), SOURCES.map(s => [s.title, s.url]));
  assert.equal(p.lang, 'en');
  assert.equal(parseArticleAnswer('Just a short answer from Vane.'), null);
  assert.equal(parseArticleAnswer(''), null);
});

test('adjacent citation links come back as one group', () => {
  const a = tagged(renderArticleResult(RESULT({ article: draft.replace('work [1].', 'work [1, 3].') + sourcesSection(SOURCES, 'en'), sources: SOURCES })));
  assert.match(parseArticleAnswer(a).body, /work \[1, 3\]\./);
});

const shorter = draft.split('. ').slice(0, 12).join('. ') + '.';
function editClient(answer = shorter) {
  const calls = [];
  return { calls, models: async () => MODELS, chat: async (body) => { calls.push(body.messages[1].content); return reply(answer); } };
}

test('"make it shorter" after an article edits it in one call, without a new search', async () => {
  const u = ui(), client = editClient();
  let searched = 0;
  const handled = await handleArticleRequest('make it shorter', { ...u, mode: 'speed', client, trial: TRIAL, lastAnswer: async () => previous(), research: async () => { searched++; return SOURCES; } });
  assert.equal(handled, true);
  assert.equal(searched, 0);
  assert.equal(client.calls.length, 1);
  assert.match(client.calls[0], /Request from the author \(do exactly this and nothing else\): make it shorter/);
  assert.match(u.events[0][1], /Editing the article…/);
  const final = u.blocks.get('b1');
  assert.ok(final.startsWith('# Tides at work'));
  assert.match(final, /## Sources/);
  assert.match(final, /words · 3 sources · ≈ \$0\.00\d( · \d+s)? · Speed/); // the fake clock is instant
  assert.ok(final.endsWith(ANSWER_MARKER));
});

test('a throwing editor keeps its phases and cost in the summary line, and its updates run through the turn', async () => {
  const u = ui(), lines = [];
  const editor = async ({ onProgress }) => {
    onProgress({ phase: 'sources', status: 'ok', ms: 0 });
    onProgress({ phase: 'sources', status: 'done' });
    onProgress({ phase: 'edit', status: 'running' });
    onProgress({ phase: 'edit', status: 'ok', ms: 3, cost: 0.25 });
    throw new Error('boom');
  };
  let closed = 0;
  await handleArticleRequest('add a paragraph about costs', { ...u, mode: 'speed', client: editClient(), trial: TRIAL, lastAnswer: async () => previous(), research: async () => [], researchDone: () => { closed++; }, editor, log: (m) => lines.push(m) });
  assert.equal(closed, 1);
  assert.match(u.blocks.get('b1'), /boom/);
  const [s, ...more] = lines.filter(l => /"feature":"article-edit"/.test(l)).map(l => JSON.parse(l.slice(l.indexOf('{'))));
  assert.equal(more.length, 0);
  assert.deepEqual([s.ok, s.cost, s.phases], [false, 0.25, ['sources=ok/0ms', 'edit=ok/3ms']]);
  // the "Editing the article…" status was shown through the turn, once, before the failure replaced it
  assert.ok(u.events.some(([, x]) => /Editing the article…/.test(x)));
});

test('edits that ask for something new are told apart from rewording', () => {
  for (const q of ['add a paragraph about costs', 'expand the history section', 'say more about Orkney', 'πρόσθεσε μια παράγραφο για το κόστος', 'Επέκτεινε την εισαγωγή']) assert.equal(needsNewFacts(q), true, q);
  for (const q of ['make it shorter', 'more formal please', 'translate it to Greek', 'κάνε το πιο σύντομο', 'rewrite the conclusion']) assert.equal(needsNewFacts(q), false, q);
});

test('"add a paragraph about costs" searches first, and the new source can be cited', async () => {
  const u = ui();
  const NEW = { title: 'Tidal costs, 2026', url: 'https://example.org/costs', content: 'Tidal power costs about 300 euros per megawatt hour.' };
  const client = editClient(`${draft}\n\nTidal power costs about 300 euros per megawatt hour [4].`);
  const searched = [];
  let closed = 0;
  await handleArticleRequest('add a paragraph about costs', { ...u, mode: 'speed', client, trial: TRIAL, lastAnswer: async () => previous(), research: async (q) => { searched.push(q); return [SOURCES[0], NEW]; }, researchDone: () => { closed++; } });
  assert.deepEqual(searched, ['Tides at work: add a paragraph about costs']);
  assert.equal(closed, 1);
  assert.match(client.calls[0], /\[4\] Tidal costs, 2026 \(https:\/\/example\.org\/costs\)\nTidal power costs about 300 euros/); // only the page that is new
  assert.match(client.calls[0], /or in a source excerpt above/);
  const final = u.blocks.get('b1');
  assert.match(final, /megawatt hour \[⁴\]\(https:\/\/example\.org\/costs\)\./);
  assert.match(final, /4\. <a href="https:\/\/example\.org\/costs">Tidal costs, 2026<\/a>/);
  const nothing = ui();
  await handleArticleRequest('add a paragraph about costs', { ...nothing, mode: 'speed', client: editClient(), trial: TRIAL, lastAnswer: async () => previous(), research: async () => [] });
  assert.match(nothing.blocks.get('b1'), /found no new sources/);
});

test('an edit that loses the title or most of the text is refused and says so', async () => {
  for (const bad of ['Short answer without a title.', '# Tides\n\nVery short.']) {
    const u = ui();
    await handleArticleRequest('make it shorter', { ...u, mode: 'speed', client: editClient(bad), trial: TRIAL, lastAnswer: async () => previous(), research: async () => SOURCES });
    assert.match(u.blocks.get('b1'), /The article could not be changed\./);
    assert.match(u.blocks.get('b1'), /not changed/);
  }
});

test('an edit keeps Vane in charge when the previous answer is not an article, or the message is an image or code request', async () => {
  const client = editClient();
  const u = ui();
  assert.equal(await handleArticleRequest('make it shorter', { ...u, client, trial: TRIAL, lastAnswer: async () => 'Tidal power is a form of hydropower.', research: async () => SOURCES }), false);
  assert.equal(await handleArticleRequest('make an image of a tidal turbine', { ...u, client, trial: TRIAL, lastAnswer: async () => previous(), research: async () => SOURCES }), false);
  assert.equal(await handleArticleRequest('make a Python script that downloads these sources', { ...u, client, trial: TRIAL, lastAnswer: async () => previous(), research: async () => SOURCES }), false); // the code hook's

  assert.equal(await handleArticleRequest('make it shorter', { ...u, client, trial: TRIAL, research: async () => SOURCES }), false); // no previous answer at all
  // Vane's own answer: a "# " title and citations, but no sources list of ours
  const vaneAnswer = `# Tidal power\n\n${'Tidal turbines in Orkney supplied about 1,200 homes last winter [1]. Costs fell by 40% once the designs settled [2]. '.repeat(6)}`;
  assert.equal(await handleArticleRequest('make it shorter', { ...u, client, trial: TRIAL, lastAnswer: async () => vaneAnswer, research: async () => SOURCES }), false);
  assert.deepEqual([u.events, client.calls], [[], []]);
});

test('a citation the edit invents is removed and noted', async () => {
  const u = ui();
  await handleArticleRequest('make it shorter', { ...u, mode: 'speed', client: editClient(shorter.replace('work [1].', 'work [9].')), trial: TRIAL, lastAnswer: async () => previous(), research: async () => SOURCES });
  assert.match(u.blocks.get('b1'), /removed citations to sources that do not exist: \[9\]/);
  assert.doesNotMatch(u.blocks.get('b1'), /⁹/);
});

test('the patch can upgrade a hook installed before follow-up edits', () => {
  const old = 'async function s(a,b){return H.handleArticleRequest(b.followUp,{mode:b.config.mode,configPath:"/c"})}';
  const r = planPatch({ [FILES.chatRoute]: old }, [ARTICLE[1]]);
  assert.deepEqual(r.errors, []);
  assert.match(r.next[FILES.chatRoute], /handleArticleRequest\(b\.followUp,\{lastAnswer:async\(\)=>\{.*,history:b\.chatHistory,mode:b\.config\.mode,configPath:"\/c"\}\)/);
  assert.deepEqual(planPatch(r.next, [ARTICLE[1]]).applied, []); // and a second pass changes nothing
});

test('an upgrade is not taken as applied because the other hook passes the same parameters', () => {
  const C = JSON.stringify(CONFIG_JSON);
  const old = (first, call) => ({ [FILES.chatRoute]: planPatch({ [FILES.chatRoute]: ROUTE }, [first]).next[FILES.chatRoute].replace('m=null;', `m=await H.${call};`) });
  const image = planPatch(old(ARTICLE[0], `handleImageRequest(b.followUp,{configPath:${C},emit:x=>1})`), IMAGE.slice(1));
  assert.deepEqual([image.errors, image.applied.length], [[], 3]);
  const article = planPatch(old(IMAGE[0], `handleArticleRequest(b.followUp,{mode:b.config.mode,configPath:${C},research:1})`), [ARTICLE[1]]);
  assert.deepEqual([article.errors, article.applied.length], [[], 1]);
});

test('readTrial: a missing file is an empty trial; a corrupt or unreadable one surfaces; the three hooks use it', async () => {
  const { readTrial } = await import('../write/trial.mjs');
  const { readFile } = await import('node:fs/promises');
  const fail = (code, message = code) => async () => { throw Object.assign(new Error(message), { code }); };
  assert.deepEqual(await readTrial('x', async () => '{"models":{"a/b":{"en":{"ok":true}}}}'), { 'a/b': { en: { ok: true } } });
  assert.deepEqual(await readTrial('x', async () => '{}'), {});
  assert.deepEqual(await readTrial('x', fail('ENOENT')), {});
  await assert.rejects(readTrial('x', async () => '{"models": {'), /could not read the model trial \(.*JSON/);
  await assert.rejects(readTrial('x', fail('EACCES', 'permission denied')), /could not read the model trial \(permission denied\)/);
  // no hook turns a read error into an empty trial again
  for (const f of ['write', 'code', 'brainstorm']) {
    const src = await readFile(new URL(`../${f}/vane-hook.mjs`, import.meta.url), 'utf8');
    assert.ok(src.includes('await readTrial('), f);
    assert.ok(!/catch\s*\{\s*trial\s*=/.test(src), f);
  }
});

test('an article with its own "Sources" section keeps what follows it, in the answer and in an edit', () => {
  const article = '# Tides\n\n' + 'Filler words for length here. '.repeat(20) + '[1].\n\n## Sources\n\nTides come from the moon.\n\n## Costs\n\nThe last part [1].\n\n## Sources\n\n1. [A](https://example.org/a)\n';
  const html = renderArticleResult(RESULT({ article, sources: [{ title: 'Tide basics', url: 'https://example.org/a' }] }));
  assert.match(html, /The last part/);
  assert.equal(html.split('https://example.org/a">Tide basics</a>').length, 2); // one sources list
  for (const answer of [html, article]) {
    const back = parseArticleAnswer(answer);
    assert.match(back.body, /The last part \[1\]\.$/);
    assert.deepEqual(back.sources.map(s => s.url), ['https://example.org/a']);
  }
  // a list the model wrote itself is still replaced by ours
  const twice = renderArticleResult(RESULT({ article: '# T\n\nA [1].\n\n## Sources\n\n- made up https://evil.example\n\n## Sources\n\n1. [A](https://example.org/a)\n', sources: [{ title: 'Tide basics', url: 'https://example.org/a' }] }));
  assert.doesNotMatch(twice, /made up/);
});
