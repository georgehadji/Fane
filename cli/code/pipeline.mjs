// Coding pipeline, after reasoner's coding method (src/reasoner/application/flows/coding.py, coding_phases.py):
//   docs -> spec -> generate (one call per file, CONCURRENCY at a time) -> syntax check -> CVE search -> review
//   -> fix -> tests, then a README written by code.
// Which phases run depends on the Vane mode (models.mjs CODE_PHASES). Documentation and vulnerability notes come
// from Vane's own research (`retrieve`, injected). Model calls go through write/llm.mjs, which rejects cut-off,
// empty and "thinking" answers and walks the role's fallback chain. `checkSyntax` (syntax.mjs) parses files without
// running them; nothing generated is ever executed. Failures are returned as values; a phase that fails after the
// files exist is skipped and listed in `degraded`, so a weakened run is never presented as a clean one. A provider
// refusal (402, the spend cap) after the first file ends the calls, not the run: the files so far come back with
// `stopped: { status, error }`; the user's own stop (499) returns nothing.
import { createRoleCaller, noteOf, statusOf } from '../write/llm.mjs';
import { PHASE, isStopped, phaseRecord } from '../core/outcome.mjs';
import { LANGUAGE_NAMES, detectLanguage } from '../core/language.mjs';
import { DEFAULT_MODE, MODES } from '../write/models.mjs';
import { pickTargets } from './edit.mjs';
import { MAX_FILE_CHARS, extractCode, fileChecks, parseFiles, safePath, sameFile } from './files.mjs';
import { CODE_JSON_ROLES, CODE_PHASES, CONCURRENCY, MAX_FILES, codeChainsFor, codeTokensFor } from './models.mjs';
import { resolveEffort } from '../core/effort.mjs';
import { codePrompts } from './prompts.mjs';

export const MAX_DOCS = 8;
export const MAX_ISSUES = 12;
// What became of a review finding (`fixState`, with the reason in `fixNote`; `fix` is already the reviewer's advice):
// pending until the fix step has judged it, then fixed, refused (the new file was not used), unparsed (a file that did
// not parse still does not), or notAttempted (medium, names no file, or the run stopped first). `open` = not fixed.
export const FIX = Object.freeze({ pending: 'pending', fixed: 'fixed', refused: 'refused', unparsed: 'unparsed', notAttempted: 'notAttempted' });

const strings = (a) => (Array.isArray(a) ? a.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()) : []);
const text = (s) => (typeof s === 'string' ? s.trim() : '');
const isFolderOf = (dir, path) => path.toLowerCase().startsWith(`${dir.toLowerCase()}/`);

// The model's spec, with every path checked: an unsafe or repeated path is dropped, the list is cut at MAX_FILES.
// -> { spec, dropped: [notes] } | { spec: null }
export function normalizeSpec(data) {
  const dropped = [];
  const files = [];
  for (const f of Array.isArray(data?.files) ? data.files : []) {
    const path = safePath(f?.path);
    if (!path) { dropped.push(`the spec named an unusable path (${String(f?.path ?? '').slice(0, 60)}): skipped`); continue; }
    if (files.some(x => sameFile(x.path, path)) || /^readme(?:\.md)?$/i.test(path)) continue;
    // "config" and "config/settings.py" cannot both be written: the second one fails after the run is paid for
    if (files.some(x => isFolderOf(x.path, path) || isFolderOf(path, x.path))) { dropped.push(`the spec named ${path.slice(0, 60)} next to a file or folder of the same name: skipped`); continue; }
    files.push({ path, purpose: text(f.purpose) || path, exports: strings(f.exports), imports: strings(f.imports) });
  }
  if (!files.length) return { spec: null, dropped };
  if (files.length > MAX_FILES) dropped.push(`the spec listed ${files.length} files: the first ${MAX_FILES} were written`);
  return {
    spec: {
      language: text(data.language) || 'unknown',
      framework: text(data.framework) && !/^(?:null|none|n\/a)$/i.test(text(data.framework)) ? text(data.framework) : '',
      summary: text(data.summary),
      files: files.slice(0, MAX_FILES),
      dependencies: strings(data.dependencies),
      error_strategy: text(data.error_strategy),
      security_notes: strings(data.security_notes),
      test_strategy: text(data.test_strategy),
      test_command: text(data.test_command),
      setup: text(data.setup),
      run: text(data.run),
    },
    dropped,
  };
}

// The review's findings, each pinned to a file of the project where it names one.
export function normalizeReview(data, files) {
  const known = new Set(files.map(f => f.path));
  const list = (key, severity) => (Array.isArray(data?.[key]) ? data[key] : [])
    .filter(i => text(i?.issue))
    .slice(0, MAX_ISSUES)
    .map(i => { const p = safePath(i.file); return { severity, file: p && known.has(p) ? p : null, named: text(i.file), issue: text(i.issue), fix: text(i.fix), fixState: FIX.pending }; });
  const critical = list('critical', 'critical'), high = list('high', 'high'), medium = list('medium', 'medium');
  const verdict = /approved/i.test(text(data?.verdict)) && !critical.length && !high.length ? 'approved' : 'needs_fixes';
  return { critical, high, medium, verdict, posture: text(data?.security_posture) };
}

// After one item throws (a 402 Stop), the other workers take no new item: they would only make more paid calls.
// The throw waits for the items already running: they are paid for, and their late progress would overwrite the answer.
export async function mapLimited(items, n, fn) {
  const out = new Array(items.length);
  let next = 0, failed = false;
  const settled = await Promise.allSettled(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try { out[i] = await fn(items[i], i); } catch (err) { failed = true; throw err; }
    }
  }));
  const rejected = settled.find(s => s.status === 'rejected');
  if (rejected) throw rejected.reason;
  return out;
}

const README_WORDS = {
  en: { files: 'Files', tests: 'Tests', setup: 'Setup', run: 'Run', review: 'Review', fixed: 'Fixed after the review', open: 'Not fixed', approved: 'The review found no critical or high issue.', unreviewed: 'Not reviewed (Speed mode).', stopped: 'The run was stopped before it finished: the review and the fixes may be incomplete.', from: 'Written by Fane (`vane --code`, %s) from this request:', test: 'test' },
  el: { files: 'Αρχεία', tests: 'Έλεγχοι', setup: 'Εγκατάσταση', run: 'Χρήση', review: 'Αξιολόγηση', fixed: 'Διορθώθηκαν μετά την αξιολόγηση', open: 'Δεν διορθώθηκαν', approved: 'Η αξιολόγηση δεν βρήκε σοβαρό πρόβλημα.', unreviewed: 'Χωρίς αξιολόγηση (λειτουργία Speed).', stopped: 'Η εκτέλεση διακόπηκε πριν ολοκληρωθεί: η αξιολόγηση και οι διορθώσεις μπορεί να είναι ελλιπείς.', from: 'Γράφτηκε από το Fane (`vane --code`, %s) με αυτό το αίτημα:', test: 'έλεγχος' },
};

// README.md, written by code from the spec and the review: no extra model call, and nothing in it is invented.
export function buildReadme({ request, spec, files, tests, review, fixes, open, mode, lang, stopped = false }) {
  const W = README_WORDS[lang] || README_WORDS.en;
  const title = request.length > 90 ? `${request.slice(0, 87).trimEnd()}…` : request;
  const purpose = new Map(spec.files.map(f => [f.path, f.purpose]));
  const out = [`# ${title.replace(/\n/g, ' ')}`, '', spec.summary, '', `## ${W.files}`, ''];
  for (const f of files) out.push(`- \`${f.path}\`: ${purpose.get(f.path) || ''}`);
  for (const t of tests) out.push(`- \`${t.path}\`: ${W.test}`);
  if (spec.dependencies.length || spec.setup) out.push('', `## ${W.setup}`, '', spec.setup || spec.dependencies.join(', '));
  if (spec.run) out.push('', `## ${W.run}`, '', spec.run);
  if (tests.length && spec.test_command) out.push('', `## ${W.tests}`, '', '```', spec.test_command, '```');
  out.push('', `## ${W.review}`, '');
  if (!review) out.push(stopped ? W.stopped : W.unreviewed);
  else {
    if (review.posture) out.push(review.posture, '');
    if (fixes.length) out.push(`${W.fixed}:`, '', ...fixes.flatMap(f => f.issues.map(i => `- \`${f.path}\` (${i.severity}): ${i.issue}`)), '');
    if (open.length) out.push(`${W.open}:`, '', ...open.map(i => `- ${i.file ? `\`${i.file}\`` : i.named || '?'} (${i.severity}): ${i.issue}${i.fixNote ? ` — ${i.fixNote}` : ''}`), '');
    if (!fixes.length && !open.length) out.push(W.approved);
    if (stopped) out.push('', W.stopped);
  }
  out.push('', '---', '', W.from.replace('%s', mode), '', ...request.split('\n').map(l => `> ${l}`));
  return `${out.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;
}

const notChecked = async (files) => files.map(f => ({ path: f.path, status: 'unchecked' }));
// A fix is kept only when it is plausibly the whole file again.
function refuse(prev, next) {
  if (!next.trim()) return 'empty';
  if (next.length > MAX_FILE_CHARS) return 'too long';
  if (next.split('\n').length < prev.split('\n').length * 0.5) return 'much shorter than the file it fixes';
  return null;
}

class Stop extends Error {}

export function createCodePipeline({ client, retrieve, checkSyntax = notChecked, log = () => {}, now = Date.now, maxCost }) {
  const call = createRoleCaller({ client, log, maxCost });

  return async function writeCode({ request, mode = DEFAULT_MODE, effort, lang, models, chains, prices, onProgress = () => {} }) {
    if (!MODES.includes(mode)) throw new Error(`unknown mode "${mode}"`);
    effort ??= resolveEffort(mode);
    const t0 = now();
    const today = new Date(t0).toISOString().slice(0, 10);
    lang = LANGUAGE_NAMES[lang] ? lang : detectLanguage(request);
    chains ||= codeChainsFor(models);
    const plan = CODE_PHASES[mode];
    const phases = [], degraded = [];
    let cost = 0, calls = 0;
    const emit = (e) => { try { onProgress(e); } catch { /* a throwing listener must not stop the run */ } };
    const fail = (error) => ({ ok: false, error, phases, language: lang, mode, reasoning: effort.reasoning, calls, cost });

    async function step(role, ctx) {
      emit({ phase: role, status: PHASE.running, file: ctx.file?.path });
      const started = now();
      const r = await call(role, codePrompts[role]({ text: request, lang, today, ...ctx }), {
        chain: chains[role] || chains.generate, maxTokens: codeTokensFor(role, effort.headroom), reasoning: effort.reasoning, temperature: 0.2, prices, json: CODE_JSON_ROLES.has(role), code: true,
      });
      calls += r.attempts.length;
      cost += r.cost;
      const rec = phaseRecord(role, statusOf(r), { file: ctx.file?.path, model: r.model || null, ms: now() - started, note: noteOf(r), cost: r.cost });
      phases.push(rec);
      emit({ ...rec });
      if (r.fatal) throw Object.assign(new Stop(r.errors[0] || 'the provider refused the request'), { status: r.status });
      return { ...r, rec }; // files run in parallel: phases.at(-1) may be another file's record
    }

    // Vane research: the pages of one query, de-duplicated. A failed search is a note, not the end of the run.
    async function search(phase, query) {
      emit({ phase, status: PHASE.running });
      let found = [];
      try { found = await retrieve(query); } catch (err) { degraded.push(`the ${phase} search failed (${err.message})`); }
      const seen = new Set(), pages = [];
      for (const s of found || []) if (s?.url && !seen.has(s.url)) { seen.add(s.url); pages.push({ title: s.title || s.url, url: s.url, content: s.content || '' }); }
      const rec = phaseRecord(phase, pages.length ? PHASE.ok : PHASE.failed, { model: null, ms: 0, note: `${pages.length} pages` });
      phases.push(rec);
      emit({ ...rec });
      emit({ phase, status: 'done', note: `${pages.length} pages` });
      return pages.slice(0, MAX_DOCS);
    }

    // Parse results are kept on each file (`syntax`); a checker that throws leaves the files unchecked.
    async function check(files) {
      if (!files.length) return;
      let results = [];
      try { results = await checkSyntax(files); } catch (err) { degraded.push(`the syntax check failed (${err.message})`); }
      for (const f of files) f.syntax = results.find(r => r.path === f.path) || { status: 'unchecked' };
    }

    try {
      // 1. Documentation for the libraries the request involves (reasoner: "Library Research").
      let docs = [];
      if (plan.includes('docs') && retrieve) {
        docs = await search('docs', request);
        if (!docs.length) degraded.push('no documentation pages found: the code was written without references');
      }

      // 2. Spec (required): language, files and their interfaces.
      const s = await step('spec', { docs });
      if (!s.ok) return fail(`the specification failed: ${s.errors.join('; ')}`);
      const { spec, dropped } = normalizeSpec(s.data);
      if (!spec) return fail('the specification named no usable file');
      degraded.push(...dropped);
      emit({ phase: 'spec', status: PHASE.preview, spec });

      // 3. One call per file, a few at a time; a file that fails is reported, never stored as an error text.
      // From the first written file on, code exists. A refusal from the provider (bad key, no credits, the spend cap)
      // ends the model calls but not the run: the files so far are finished and shown with a note, because they were
      // paid for. The user's own stop (499), or a refusal before any file exists, still ends the run with nothing.
      const produced = [];
      let files = [], review = null, tests = [], cve = [], stoppedBy = null;
      const fixes = [], fixedFiles = new Map();
      const inSpecOrder = () => spec.files.map(f => produced.find(p => p.path === f.path)).filter(Boolean);
      try {
      await mapLimited(spec.files, CONCURRENCY, async (file) => {
        const r = await step('generate', { spec, file, docs });
        if (!r.ok) { degraded.push(`${file.path} could not be written (${r.errors.at(-1) || 'no answer'})`); return; }
        const content = extractCode(r.text);
        if (!content.trim()) { degraded.push(`${file.path}: the answer held no code`); return; }
        if (content.length > MAX_FILE_CHARS) { degraded.push(`${file.path}: ${content.length} characters, more than ${MAX_FILE_CHARS}: dropped`); return; }
        produced.push({ path: file.path, content, role: 'source' });
      });
      files = inSpecOrder();
      if (!files.length) return fail('no file could be written');
      await check(files);
      emit({ phase: 'generate', status: PHASE.preview, files });

      // 4. Known vulnerabilities of the stack, for the review (Quality).
      if (plan.includes('cve') && retrieve) cve = await search('cve', `${spec.language} ${spec.framework} security vulnerabilities CVE`.replace(/\s+/g, ' '));

      // 5. Adversarial review of the whole files.
      if (plan.includes('review')) {
        const broken = files.filter(f => f.syntax.status === 'error').map(f => ({ path: f.path, detail: f.syntax.detail }));
        const r = await step('review', { spec, files, syntax: broken, cve });
        if (r.ok) review = normalizeReview(r.data, files);
        else degraded.push('the review failed: the code was not reviewed');
      }

      // 6. Fixes: one call per file with a critical or high finding, or that does not parse. A fix that breaks
      // the parse of a file that parsed, or loses most of it, is refused and the earlier file kept.
      if (plan.includes('fix')) {
        const todo = files.map(file => ({
          file,
          issues: [
            ...(review ? [...review.critical, ...review.high].filter(i => i.file === file.path) : []),
            ...(file.syntax.status === 'error' ? [{ severity: 'syntax', file: file.path, issue: `does not parse: ${file.syntax.detail}`, fix: '' }] : []),
          ],
        })).filter(t => t.issues.length);
        // a fix that landed before a stop is kept (fixedFiles), whatever the other workers did
        try { await mapLimited(todo, CONCURRENCY, async ({ file, issues }) => {
          const r = await step('fix', { spec, file, issues });
          let why = r.ok ? null : `failed: ${r.errors.at(-1) || 'no answer'}`;
          const next = r.ok ? { ...file, content: extractCode(r.text) } : null;
          if (!why) why = refuse(file.content, next.content);
          if (!why) {
            await check([next]);
            if (file.syntax.status === 'ok' && next.syntax.status === 'error') why = `the fixed file does not parse (${next.syntax.detail})`;
          }
          if (why) {
            if (r.ok) { r.rec.status = PHASE.rejected; r.rec.note = why; emit({ ...r.rec }); } // the first record said 'ok'
            degraded.push(`the fix of ${file.path} was not used (${why}): the earlier file was kept`);
            for (const i of issues) Object.assign(i, { fixState: FIX.refused, fixNote: why });
            return;
          }
          // a file that did not parse and still does not: the fix is kept for its other changes, the parse is not fixed
          const still = next.syntax.status === 'error' ? issues.filter(i => i.severity === 'syntax') : [];
          for (const i of still) Object.assign(i, { fixState: FIX.unparsed, fixNote: 'the file still does not parse' });
          const done = issues.filter(i => !still.includes(i));
          for (const i of done) i.fixState = FIX.fixed;
          if (done.length) fixes.push({ path: file.path, issues: done });
          fixedFiles.set(file.path, next);
        }); } finally { files = files.map(f => fixedFiles.get(f.path) || f); }
      }

      // 7. Tests of the final files, with a regression test per finding.
      if (plan.includes('tests')) {
        const r = await step('tests', { spec, files, issues: review ? [...review.critical, ...review.high] : [] });
        if (!r.ok) degraded.push(`the tests could not be written (${r.errors.at(-1) || 'no answer'})`);
        else {
          for (const t of parseFiles(r.text).filter(x => !files.some(f => sameFile(f.path, x.path)) && x.content.length <= MAX_FILE_CHARS)) {
            // as in normalizeSpec: "test" and "test/a.py" cannot both be written
            if ([...files, ...tests].some(f => isFolderOf(f.path, t.path) || isFolderOf(t.path, f.path))) degraded.push(`${t.path.slice(0, 60)} was not kept: a file or folder of the same name exists`);
            else tests.push({ ...t, role: 'test' });
          }
          if (!tests.length) degraded.push('the test answer held no usable test file');
          await check(tests);
        }
      }

      } catch (err) {
        if (!(err instanceof Stop) || isStopped(err) || !produced.length) throw err;
        stoppedBy = { status: err.status ?? null, error: err.message };
        degraded.unshift(`stopped (${err.message}): the files written so far are kept, the rest of the work was not done`);
        if (!files.length) { files = inSpecOrder(); await check(files); } // stopped while the files were being written
      }

      // 8. Finish: findings the fix step never judged say why, then deterministic checks and a README written by code.
      const findings = review ? [...review.critical, ...review.high, ...review.medium] : [];
      for (const i of findings) {
        if (i.fixState !== FIX.pending) continue;
        i.fixState = FIX.notAttempted;
        i.fixNote = i.severity === 'medium' ? 'medium findings are not sent to the fix step'
          : !i.file ? 'it names no file of the project'
            : !plan.includes('fix') ? 'this mode does not fix'
              : 'the run was stopped before this fix';
      }
      const open = findings.filter(i => i.fixState !== FIX.fixed);
      const checks = fileChecks([...files, ...tests]);
      for (const c of checks) if (c.level === 'fail') degraded.push(`check "${c.name}" failed: ${c.detail}`);
      const readme = buildReadme({ request, spec, files, tests, review, fixes, open, mode, lang, stopped: !!stoppedBy });
      emit({ phase: 'done', status: 'done' });
      return { ok: true, request, language: lang, mode, reasoning: effort.reasoning, spec, files, tests, readme, review, fixes, open, docs, cve, checks, phases, degraded, calls, cost, stopped: stoppedBy, ms: now() - t0 };
    } catch (err) {
      if (err instanceof Stop) return { ...fail(err.message), fatal: true, status: err.status };
      throw err;
    }
  };
}

// The word a file's answer is when the change does not touch it (codePrompts.edit asks for exactly this).
const UNCHANGED = /^\s*`{0,3}\s*UNCHANGED\s*\.?\s*`{0,3}\s*$/i;

// A follow-up change to code an earlier answer wrote (edit.mjs parseCodeAnswer): one `edit` call per file the change
// may touch (pickTargets), the same refusal rules as a fix (empty, much shorter, a parsing file that stops parsing), a
// review of the changed files in Balanced and Quality, and the same result shape as createCodePipeline, so
// renderCodeResult shows it. Nothing is searched, and findings are listed, not fixed: ask for the fix as the next change.
// -> { ok: true, edit: true, changed: [paths], files, tests, ... } | { ok: false, error }
export function createCodeEditor({ client, checkSyntax = notChecked, log = () => {}, now = Date.now, maxCost }) {
  const call = createRoleCaller({ client, log, maxCost });

  return async function editCode({ files, tests = [], summary = '', language = '', change, mode = DEFAULT_MODE, effort, lang, chains, prices, onProgress = () => {} }) {
    if (!MODES.includes(mode)) throw new Error(`unknown mode "${mode}"`);
    effort ??= resolveEffort(mode);
    const t0 = now();
    lang = LANGUAGE_NAMES[lang] ? lang : detectLanguage(change);
    chains ||= codeChainsFor();
    const phases = [], degraded = [];
    let cost = 0, calls = 0;
    const emit = (e) => { try { onProgress(e); } catch { /* a throwing listener must not stop the edit */ } };
    const fail = (error, more = {}) => ({ ok: false, edit: true, error, phases, language: lang, mode, reasoning: effort.reasoning, calls, cost, ...more });

    async function check(list) {
      if (!list.length) return;
      let results = [];
      try { results = await checkSyntax(list); } catch (err) { degraded.push(`the syntax check failed (${err.message})`); }
      for (const f of list) f.syntax = results.find(r => r.path === f.path) || { status: 'unchecked' };
    }
    async function step(role, prompt, file) {
      emit({ phase: role, status: PHASE.running, file });
      const started = now();
      const r = await call(role, prompt, { chain: chains[role] || chains.fix || chains.generate, maxTokens: codeTokensFor(role, effort.headroom), reasoning: effort.reasoning, temperature: 0.2, prices, json: CODE_JSON_ROLES.has(role), code: true });
      calls += r.attempts.length;
      cost += r.cost;
      const rec = phaseRecord(role, statusOf(r), { file, model: r.model || null, ms: now() - started, note: noteOf(r), cost: r.cost });
      phases.push(rec);
      emit({ ...rec });
      if (r.fatal) throw Object.assign(new Stop(r.errors[0] || 'the provider refused the request'), { status: r.status });
      return { ...r, rec };
    }

    try {
      const sources = files.map(f => ({ ...f }));
      const tested = tests.map(f => ({ ...f }));
      const all = [...sources, ...tested];
      await check(all); // the state before the change: a file that parsed must still parse
      const { targets, skipped } = pickTargets(change, sources, tested);
      if (skipped.length) degraded.push(`not changed (too long, or more than ${MAX_FILES} files): ${skipped.join(', ')}`);
      if (!targets.length) return fail('no file of the project can take the change');

      const landed = new Map();
      let stoppedBy = null;
      const reject = (file, r, why) => {
        r.rec.status = PHASE.rejected; r.rec.note = why; emit({ ...r.rec }); // the first record said 'ok'
        degraded.push(`the change to ${file.path} was not used (${why}): the earlier file was kept`);
      };
      try {
        await mapLimited(targets, CONCURRENCY, async (file) => {
          const others = all.filter(o => o.path !== file.path);
          const r = await step('edit', codePrompts.edit({ change, file, others, language }), file.path);
          if (!r.ok) { degraded.push(`${file.path} could not be changed (${r.errors.at(-1) || 'no answer'})`); return; }
          if (UNCHANGED.test(r.text)) return;
          const content = extractCode(r.text);
          const why = refuse(file.content, content);
          if (why) return reject(file, r, why);
          if (content === file.content) return; // the model copied the file back
          const next = { ...file, content };
          await check([next]);
          if (file.syntax.status === 'ok' && next.syntax.status === 'error') return reject(file, r, `the changed file does not parse (${next.syntax.detail})`);
          landed.set(file.path, next);
        });
      } catch (err) {
        if (!(err instanceof Stop) || isStopped(err) || !landed.size) throw err;
        stoppedBy = { status: err.status ?? null, error: err.message };
        degraded.unshift(`stopped (${err.message}): the changes written so far are kept, the rest of the work was not done`);
      }
      if (!landed.size) return fail(degraded.length ? `no file was changed: ${degraded.join('; ')}` : 'the change did not alter any file', { degraded });

      const finalSources = sources.map(f => landed.get(f.path) || f);
      const finalTests = tested.map(f => landed.get(f.path) || f);
      const changedFiles = [...finalSources, ...finalTests].filter(f => landed.has(f.path));

      // A review of what changed (Balanced and Quality). Its findings are listed; fixing them is the next request.
      let review = null;
      if (CODE_PHASES[mode].includes('review') && !stoppedBy) {
        const spec = { language, framework: '', summary, files: [...finalSources, ...finalTests].map(f => ({ path: f.path, purpose: f.role === 'test' ? 'test' : '' })), dependencies: [], error_strategy: '', security_notes: [] };
        try {
          const r = await step('review', codePrompts.review({ spec, files: changedFiles, syntax: changedFiles.filter(f => f.syntax.status === 'error').map(f => ({ path: f.path, detail: f.syntax.detail })), cve: [] }));
          if (r.ok) review = normalizeReview(r.data, changedFiles);
          else degraded.push('the review failed: the change was not reviewed');
        } catch (err) {
          if (!(err instanceof Stop) || isStopped(err)) throw err;
          stoppedBy = { status: err.status ?? null, error: err.message };
          degraded.unshift(`stopped (${err.message}): the change is kept, it was not reviewed`);
        }
      }
      const open = review ? [...review.critical, ...review.high, ...review.medium] : [];
      for (const i of open) Object.assign(i, { fixState: FIX.notAttempted, fixNote: 'a change is reviewed, not fixed again: ask for the fix' });
      const checks = fileChecks(changedFiles);
      for (const c of checks) if (c.level === 'fail') degraded.push(`check "${c.name}" failed: ${c.detail}`);
      emit({ phase: 'done', status: 'done' });
      return {
        ok: true, edit: true, request: change, language: lang, mode, reasoning: effort.reasoning, spec: { summary }, files: finalSources, tests: finalTests, readme: '',
        review, fixes: [], open, docs: [], cve: [], checks, phases, degraded, calls, cost, stopped: stoppedBy, changed: changedFiles.map(f => f.path), ms: now() - t0,
      };
    } catch (err) {
      if (err instanceof Stop) return { ...fail(err.message), fatal: true, status: err.status };
      throw err;
    }
  };
}
