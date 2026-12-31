// What the commands do with a result that is already paid for (cli/runners.mjs), with OpenRouter faked at fetch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

for (const k of ['VANE_URL', 'VANE_CHAT_MODEL', 'VANE_EMBEDDING_MODEL', 'VANE_CONTAINER', 'VANE_SOURCES', 'VANE_MODE']) delete process.env[k];
const { runArticleEdit, runBrainstorm } = await import('../runners.mjs');

const ARTICLE = '# Tides at work\n\n' + 'The tidal turbines in Orkney supplied about 1,200 homes last winter [1]. '.repeat(12) + '\n\n## Sources\n\n1. [Tides](https://example.org/a)\n';
const EDITED = ARTICLE.split('\n\n## Sources')[0].replace('last winter', 'in 2023');
const IDEAS = JSON.stringify({ ideas: [1, 2, 3].map(n => ({ title: 'Idea ' + n, description: 'd', probability: 0.05 })), themes: [], recommendation: 'Do the first.' });

// Runs fn with a fake OpenRouter that answers content; -> { stdout, stderr, code, calls }
async function capture(content, fn) {
  const saved = { fetch: globalThis.fetch, log: console.log, err: process.stderr.write, key: process.env.OPENROUTER_API_KEY, code: process.exitCode };
  const out = { stdout: '', stderr: '', calls: 0 };
  globalThis.fetch = async () => { out.calls++; return new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }], usage: { cost: 0.01 } }), { headers: { 'content-type': 'application/json' } }); };
  console.log = (s) => { out.stdout += s + '\n'; };
  process.stderr.write = (s) => { out.stderr += s; return true; };
  process.env.OPENROUTER_API_KEY = 'test';
  process.exitCode = undefined;
  try { await fn(); out.code = process.exitCode; } finally {
    globalThis.fetch = saved.fetch; console.log = saved.log; process.stderr.write = saved.err; process.exitCode = saved.code;
    if (saved.key === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = saved.key;
  }
  return out;
}

test('a result whose --out cannot be written is printed instead of lost, and the exit code is 1', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fane-out-'));
  try {
    const file = join(dir, 'article.md');
    writeFileSync(file, ARTICLE);
    const edit = (out, more = {}) => runArticleEdit({ 'edit-article': file, query: 'make it more formal', 'article-model': ['alpha/m1'], mode: 'speed', out, ...more });
    const bad = join(dir, 'no', 'such', 'folder', 'new.md');
    const a = await capture(EDITED, () => edit(bad));
    assert.ok(a.calls > 0);
    assert.match(a.stdout, /# Tides at work[\s\S]*in 2023/);
    assert.match(a.stderr, /could not write .*new\.md/);
    assert.doesNotMatch(a.stderr, /saved /);
    assert.equal(a.code, 1);
    const j = await capture(EDITED, () => edit(bad, { json: true }));
    assert.match(JSON.parse(j.stdout).article, /in 2023/);
    assert.equal(j.code, 1);
    const b = await capture(IDEAS, () => runBrainstorm({ query: 'ways a bookshop can win back readers', 'brainstorm-model': ['alpha/m1'], mode: 'speed', lang: 'en', out: dir }));
    assert.match(b.stdout, /Idea 1/);
    assert.equal(b.code, 1);
    // a file that can be written is saved and not printed
    const good = join(dir, 'new.md');
    const c = await capture(EDITED, () => edit(good));
    assert.deepEqual([c.stdout, c.code, existsSync(good)], ['', undefined, true]);
    assert.match(readFileSync(good, 'utf8'), /in 2023/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
