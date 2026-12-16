import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadIssue, isVerified, issuePage, issueEmail, issueText, updateIndex, build, wrap, manifest, START, END, BY_EMAIL, NOTICE_MARK } from '../scripts/render.mjs';
import { checkIssue, textGetter } from '../scripts/verify.mjs';
import { fakeFetch, fixture, web, SECTIONS } from './helpers.mjs';

const GOOD = fixture('issue.md');
const issue = loadIssue(GOOD, '2026-W51');
const INDEX = `<!DOCTYPE html><html><body><main>
    <div class="hero">hero</div>
    <div class="posts-header">
      <span class="posts-count">2 dispatches</span>
    </div>
</main></body></html>`;

test('the web page is in the site\'s look, escapes every text, and carries no script', () => {
  const html = issuePage(issue);
  assert.ok(!/<script/i.test(html));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('Public options &amp; &lt;b&gt;more&lt;/b&gt;'));
  assert.ok(html.includes('--paper: #f2ece0'));
  assert.ok(html.includes('<h2>What the research found</h2>'));
  assert.ok(html.includes('“rents rose by 4.5 percent a year in the sample” (<a href="https://research.example/study" class="xl" target="_blank" rel="noopener">Research Example</a>)'));
  assert.ok(html.includes('<strong>routing</strong>'));
  assert.ok(html.includes('<em>abstract</em>'));
  assert.ok(html.includes('<li>“Shared ownership &amp; limited equity kept homes affordable”'));
  assert.ok(html.includes('<span class="read-meta">Journal Example · December 14, 2026 · read from its abstract</span>'));
  assert.ok(html.includes('href="../index.html"'));
  assert.ok(html.includes(`<a href="${BY_EMAIL}" class="header-link">Get it by email</a>`));
});

test('the email is one column of inline styles with absolute links', () => {
  const html = issueEmail(issue);
  assert.ok(!/<script|<style|<link /i.test(html));
  assert.ok(!/href="(?!https:\/\/)/.test(html), 'every link is absolute');
  assert.ok(html.includes('https://jedelman.github.io/commons-wire/issues/2026-W51.html'));
  assert.ok(/<p style="[^"]+">The study finds/.test(html));
  assert.ok(html.includes('&lt;script&gt;'));
  // one mark, in the email's last row, where the email Worker puts its notice and unsubscribe link
  assert.equal(html.split(NOTICE_MARK).length, 2);
  assert.ok(html.indexOf(NOTICE_MARK) > html.indexOf('Quotations are their authors'));
});

test('the manifest the email Worker reads: every published issue, newest first, with absolute links', () => {
  const m = JSON.parse(manifest([issue, { ...issue, week: '2026-W52', date: '2026-12-22', title: 'Later' }]));
  assert.equal(m.site, 'https://jedelman.github.io/commons-wire/');
  assert.deepEqual(m.issues.map((i) => i.week), ['2026-W52', '2026-W51']);
  assert.deepEqual(m.issues[1], {
    week: '2026-W51',
    date: '2026-12-15',
    title: 'Who keeps the pool: a test issue',
    summary: issue.summary,
    url: 'https://jedelman.github.io/commons-wire/issues/2026-W51.html',
    email_html: 'https://jedelman.github.io/commons-wire/issues/2026-W51.email.html',
    email_text: 'https://jedelman.github.io/commons-wire/issues/2026-W51.txt',
  });
  assert.deepEqual(JSON.parse(manifest([])), { site: 'https://jedelman.github.io/commons-wire/', issues: [] });
});

test('the plain text keeps the words and spells out the links', () => {
  const txt = issueText(issue);
  assert.ok(txt.startsWith('COMMONS WIRE · 2026-W51 · December 15, 2026'));
  assert.ok(txt.includes('WHAT THE RESEARCH FOUND'));
  assert.ok(txt.includes('(Research Example <https://research.example/study>)'));
  assert.ok(txt.includes('- “Shared ownership & limited equity'));
  assert.ok(txt.includes('3. Public options & <b>more</b>\n   Brief Example, December 8, 2026, read in full\n   https://brief.example/brief'));
  assert.ok(!txt.includes('**'));
  for (const line of txt.split('\n')) assert.ok(line.length <= 72 || !line.includes(' ', 3), `wrapped: ${line}`);
  assert.equal(wrap('a b c', 3), 'a b\nc');
});

test('the front page: the weekly list goes above the daily archive, and is replaced next time', () => {
  const once = updateIndex(INDEX, [issue]);
  assert.ok(once.indexOf(START) < once.indexOf('<div class="posts-header">\n      <span class="posts-count">2 dispatches'));
  assert.ok(once.includes('href="issues/2026-W51.html"'));
  assert.ok(once.includes('Who keeps the pool: a test issue'));
  assert.ok(once.includes('1 issue</span>'));
  const twice = updateIndex(once, [issue, { ...issue, week: '2026-W50', date: '2026-12-08', title: 'Earlier' }]);
  assert.equal(twice.split(START).length, 2);
  assert.ok(twice.includes('2 issues</span>'));
  assert.equal(updateIndex(twice, []).includes('post-card'), false);
  assert.throws(() => updateIndex('<html></html>', [issue]), /posts-header/);
});

test('an issue is rendered only once verify has recorded its quotes', async () => {
  const getText = textGetter({ fetch: fakeFetch(web()), cacheDir: null });
  const { record } = await checkIssue(GOOD, { week: '2026-W51', sources: JSON.parse(fixture('sources.json')), sections: SECTIONS, getText });
  assert.ok(isVerified(issue, record));
  assert.equal(isVerified(issue, { quotes: record.quotes.slice(1) }), false);
  assert.equal(isVerified(issue, undefined), false);

  const root = mkdtempSync(join(tmpdir(), 'wire-render-'));
  try {
    mkdirSync(join(root, 'issues'));
    writeFileSync(join(root, 'issues/2026-W51.md'), GOOD);
    writeFileSync(join(root, 'index.html'), INDEX);
    const refused = build(root, {});
    assert.match(refused.problems[0], /2026-W51: not verified/);
    assert.deepEqual(Object.keys(refused.files).sort(), ['index.html', 'issues/index.json']);
    assert.deepEqual(JSON.parse(refused.files['issues/index.json']).issues, [], 'an unverified issue isn\'t in the manifest');
    assert.ok(refused.files['index.html'].includes(`${START}\n    ${END}`));
    const built = build(root, { '2026-W51': record });
    assert.deepEqual(built.problems, []);
    assert.deepEqual(Object.keys(built.files).sort(), ['index.html', 'issues/2026-W51.email.html', 'issues/2026-W51.html', 'issues/2026-W51.txt', 'issues/index.json']);
    assert.deepEqual(JSON.parse(built.files['issues/index.json']).issues.map((i) => i.week), ['2026-W51']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
