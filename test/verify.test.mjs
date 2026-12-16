import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkIssue, textGetter, sourcesProblems, can, windowOf } from '../scripts/verify.mjs';
import { fakeFetch, fixture, web, SECTIONS } from './helpers.mjs';

const SOURCES = JSON.parse(fixture('sources.json'));
const GOOD = fixture('issue.md');

/** Checks an issue against the fake web, with no cache on disk. */
async function check(src, opts = {}) {
  const f = opts.fetch || fakeFetch(web(opts.routes));
  const getText = opts.getText || textGetter({ fetch: f, cacheDir: null });
  const res = await checkIssue(src, { week: '2026-W51', sources: SOURCES, sections: SECTIONS, getText, record: opts.record, recheck: opts.recheck });
  return { ...res, calls: f.calls };
}
const has = (problems, re) => problems.some((p) => re.test(p));

test('a good issue passes, and its quotes and figures are recorded', async () => {
  const r = await check(GOOD);
  assert.deepEqual(r.problems, []);
  assert.equal(r.quotes.length, 5);
  assert.deepEqual(new Set(r.quotes.map((q) => q.item.id)), new Set(['study', 'trusts', 'brief']));
  assert.deepEqual(r.figures.sort(), ['1,200', '3,400', '4.5'].sort());
  assert.equal(r.record.quotes.length, 5);
  assert.deepEqual(r.record.quotes[0], { item: 'study', text_url: 'https://research.example/study', quote: 'rents rose by 4.5 percent a year in the sample' });
  // each source text is fetched once, robots.txt once a site
  assert.equal(r.calls.filter((c) => c === 'https://research.example/study').length, 1);
  assert.equal(r.calls.filter((c) => c === 'https://research.example/robots.txt').length, 1);
});

test('what the record holds passes without fetching; --recheck fetches again', async () => {
  const { record } = await check(GOOD);
  const offline = async () => { throw new Error('no fetching'); };
  const r = await check(GOOD, { record, getText: offline });
  assert.deepEqual(r.problems, []);
  assert.equal(r.fetched, 0);
  const again = await check(GOOD, { record, recheck: true });
  assert.deepEqual(again.problems, []);
  assert.equal(again.fetched, 5);
});

test('a quote that is not verbatim fails', async () => {
  const r = await check(GOOD.replace('rents rose by 4.5 percent a year', 'rents rose 4.5 percent a year'));
  assert.ok(has(r.problems, /not verbatim in study's text .*rents rose 4\.5 percent/), r.problems.join('\n'));
  assert.equal(r.record, undefined);
});

test('text in a script tag is not source text', async () => {
  const r = await check(GOOD.replace('“1,200 households moved”', '“rents rose 12 percent”'));
  assert.ok(has(r.problems, /not verbatim .*rents rose 12 percent/));
  assert.ok(has(r.problems, /figure not found .*: 12$/));
});

test('a quote must be followed by a link to its item', async () => {
  const noLink = await check(GOOD.replace('“Land trusts held 3,400 homes across the region” ([Journal Example](https://journal.example/articles/7))', '“Land trusts held 3,400 homes across the region”'));
  assert.ok(has(noLink.problems, /isn't followed by a link to its item/));
  const wrong = await check(GOOD.replace('([Brief Example](https://brief.example/brief)) describes', '([the framework](https://power-explained.jason-edelman.org/)) and [Brief Example](https://brief.example/brief) describes'));
  assert.ok(has(wrong.problems, /isn't one of the issue's items/));
  const misattributed = await check(GOOD.replace('across the region” ([Journal Example](https://journal.example/articles/7))', 'across the region” ([Brief Example](https://brief.example/brief)) and [Journal Example](https://journal.example/articles/7)'));
  assert.ok(has(misattributed.problems, /not verbatim in brief's text/));
});

test('quotes must come from at least three items', async () => {
  const r = await check(GOOD.replace('“Public options route money back into the public purse”', 'public options route money back'));
  assert.ok(has(r.problems, /quotes come from 2 items; they must come from at least 3/));
});

test('every figure must be in a quoted item\'s text; dates and weeks are not figures', async () => {
  const r = await check(GOOD.replace('Who holds the pool where you live?', 'Who holds the 7,000 pools, 61 percent of them, where you live?'));
  assert.ok(has(r.problems, /figure not found .*: 7,000/));
  assert.ok(has(r.problems, /figure not found .*: 61/));
  assert.equal(r.problems.length, 2);
});

test('no @handles, no links outside the allowed set, absolute https only', async () => {
  const r = await check(GOOD.replace('Who holds the pool where you live?', 'Ask @someone.bsky.social, see [this](https://elsewhere.example/x) or www.elsewhere.example and [here](../index.html). Mail me@example.org.'));
  assert.ok(has(r.problems, /@handle: @someone\.bsky\.social/));
  assert.ok(has(r.problems, /link not allowed: https:\/\/elsewhere\.example\/x/));
  assert.ok(has(r.problems, /link not allowed: www\.elsewhere\.example/));
  assert.ok(has(r.problems, /link not allowed: \.\.\/index\.html/));
  assert.ok(!has(r.problems, /@example/));
});

test('sections: present, in order, none unknown, none empty', async () => {
  const missing = await check(GOOD.replace('## The commune layer\n', ''));
  assert.ok(has(missing.problems, /missing section: ## The commune layer/));
  const swapped = await check(GOOD.replace('## Content or routing?', '## TEMP').replace('## The commune layer', '## Content or routing?').replace('## TEMP', '## The commune layer'));
  assert.ok(has(swapped.problems, /out of order/));
  const extra = await check(GOOD.replace('## A question to carry', '## Extra\n\nSomething.\n\n## A question to carry'));
  assert.ok(has(extra.problems, /unknown section: ## Extra/));
  const empty = await check(GOOD.replace('Who holds the pool where you live?', ''));
  assert.ok(has(empty.problems, /section "A question to carry" is empty/));
});

test('quotation marks: curly pairs only; no straight quotes, no blockquotes', async () => {
  const straight = await check(GOOD.replace('Who holds the pool where you live?', 'Who holds the "pool" where you live?'));
  assert.ok(has(straight.problems, /a straight " mark/));
  const unpaired = await check(GOOD.replace('Who holds the pool where you live?', 'Who holds the “pool where you live?'));
  assert.ok(has(unpaired.problems, /in pairs/));
  const block = await check(GOOD.replace('Who holds the pool where you live?', '> Who holds the pool?'));
  assert.ok(has(block.problems, /no blockquotes/));
  const single = await check(GOOD.replace('Who holds the pool where you live?', 'Who holds the ‘pool’?'));
  assert.ok(has(single.problems, /other than “ ”/));
  const oneWord = await check(GOOD.replace('Who holds the pool where you live?', 'The word “pool” ([Research Example](https://research.example/study)).'));
  assert.ok(has(oneWord.problems, /at least two words/));
});

test('front matter: keys, week, date, items, limits', async () => {
  const week = await check(GOOD.replace('week: 2026-W51', 'week: 2026-W50'));
  assert.ok(has(week.problems, /doesn't match the file name/));
  const date = await check(GOOD.replace('date: 2026-12-15', 'date: 2026-12-22'));
  assert.ok(has(date.problems, /falls in 2026-W52/));
  const title = await check(GOOD.replace('title: "Who keeps the pool: a test issue"\n', ''));
  assert.ok(has(title.problems, /title is missing/));
  const read = await check(GOOD.replace('read: abstract', 'read: skimmed'));
  assert.ok(has(read.problems, /read must be "page" or "abstract"/));
  const pageUrl = await check(GOOD.replace('    text_url: https://brief.example/brief', '    text_url: https://brief.example/feed.xml'));
  assert.ok(has(pageUrl.problems, /read is "page", so text_url must be the item's url/));
  const http = await check(GOOD.replace('url: https://research.example/study\n', 'url: http://research.example/study\n'));
  assert.ok(has(http.problems, /url must be an https address/));
  const unknown = await check(GOOD.replace('week: 2026-W51', 'week: 2026-W51\nauthor: someone'));
  assert.ok(has(unknown.problems, /unknown key "author"/));
  const unlinked = GOOD.replace('proposed:', '  - id: extra\n    title: "Extra"\n    url: https://research.example/extra\n    source: "Other"\n    read: page\n    text_url: https://research.example/extra\nproposed:');
  assert.ok(has((await check(unlinked)).problems, /item extra: never linked in the body/));
});

test('every item was published in the window: the seven days before the issue\'s date, through it', async () => {
  assert.deepEqual(windowOf('2026-12-15'), ['2026-12-08', '2026-12-15']);
  assert.deepEqual(windowOf('2026-03-03'), ['2026-02-24', '2026-03-03']);
  const pub = (d) => GOOD.replace('published: 2026-12-08', `published: ${d}`);
  for (const d of ['2026-12-08', '2026-12-15']) assert.deepEqual((await check(pub(d))).problems, [], d);
  const early = await check(pub('2026-12-04'));
  assert.ok(has(early.problems, /item 3 \(brief\): published 2026-12-04, outside the issue's window \(2026-12-08 to 2026-12-15\)/));
  const late = await check(pub('2026-12-16'));
  assert.ok(has(late.problems, /published 2026-12-16, outside the issue's window/));
  const bad = await check(pub('8 December 2026'));
  assert.ok(has(bad.problems, /published must be the date the source gives \(YYYY-MM-DD\)/));
  const missing = await check(GOOD.replace('    published: 2026-12-08\n', ''));
  assert.ok(has(missing.problems, /item 3 \(brief\): published is missing/));
});

test('at most three items from one source', async () => {
  let src = GOOD;
  for (const n of [1, 2, 3]) src = src.replace('proposed:', `  - id: more-${n}\n    title: "More ${n}"\n    url: https://research.example/more-${n}\n    source: "Research Example"\n    read: page\n    text_url: https://research.example/more-${n}\nproposed:`);
  const r = await check(src);
  assert.ok(has(r.problems, /4 items from research example; at most 3/));
});

test('proposals: must be in sources.json as proposed, never a rejected host; no item from a waiting source', async () => {
  const notListed = await check(GOOD.replace('host: newsite.example', 'host: unknown.example'));
  assert.ok(has(notListed.problems, /unknown\.example isn't in wire\/sources\.json as proposed/));
  const rejected = await check(GOOD.replace('host: newsite.example', 'host: rejected.example'));
  assert.ok(has(rejected.problems, /rejected\.example was rejected/));
  const pointer = await check(GOOD.replace('pointed_by: [study]', 'pointed_by: [nobody]'));
  assert.ok(has(pointer.problems, /names nobody, which isn't an item/));
  const fromWaiting = await check(GOOD.replaceAll('https://brief.example/brief', 'https://waiting.example/brief'), { routes: { 'https://waiting.example/robots.txt': '', 'https://waiting.example/brief': { body: fixture('web/brief.html'), headers: { 'content-type': 'text/html' } } } });
  assert.ok(has(fromWaiting.problems, /waiting\.example is a proposed source \(waiting\), not read until Jason approves it/));
});

test('a source text closed by robots.txt or Content-Signal is not read', async () => {
  const src = GOOD.replaceAll('https://brief.example/brief', 'https://closed.example/page');
  const r = await check(src, { routes: { 'https://closed.example/page': { body: fixture('web/brief.html'), headers: { 'content-type': 'text/html' } } } });
  assert.ok(has(r.problems, /couldn't read brief's text .*Content-Signal ai-input=no/));
  assert.ok(!r.calls.includes('https://closed.example/page'));
});

test('sources.json: statuses, fields, and no rejected host proposed again', () => {
  assert.deepEqual(sourcesProblems(SOURCES), []);
  const bad = structuredClone(SOURCES);
  bad.sources.push({ ...bad.sources[1], id: 'again', host: 'rejected.example' });
  bad.sources.push({ id: 'Bad Id', name: 'x', status: 'maybe', host: 'x.example', checked: 'soon', notes: '' });
  bad.sources[0].feed = 'http://journal.example/feed.xml';
  const p = sourcesProblems(bad);
  assert.ok(has(p, /rejected\.example was rejected/));
  assert.ok(has(p, /id must be lowercase/));
  assert.ok(has(p, /status must be one of/));
  assert.ok(has(p, /checked must be a date/));
  assert.ok(has(p, /its feed must be an https address/));
});

test('--can follows redirects and checks every hop', async () => {
  const lines = [];
  const bad = await can(['https://moved.example/fine', 'https://moved.example/old', 'https://down.example/page'], { fetch: fakeFetch(web()), log: (l) => lines.push(l) });
  assert.equal(bad, 2);
  assert.match(lines[0], /^ok {5}https:\/\/moved\.example\/fine .*via https:\/\/moved\.example\/new/);
  assert.match(lines[1], /^CLOSED https:\/\/moved\.example\/old .*journal\.example\/closed-to-us\/page/);
  assert.match(lines[2], /^CLOSED https:\/\/down\.example\/page .*robots\.txt answered 503/);
});
