import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalize, matchable, htmlToText, decodeEntities, parseFrontMatter, bodyFigures, extractNumbers, numberIn, isoWeek, parseFeed,
  feedLinks, pageLinks, researchLink, parseRobots, robotsDecision, canRead, fetchReadable, Closed, quotesIn, blocks, feedTexts,
} from '../scripts/lib.mjs';
import { fakeFetch, fixture, web } from './helpers.mjs';

test('normalize folds case, curly quotes, dashes, spaces and soft hyphens', () => {
  assert.equal(normalize('  “Shared” Owner’s — co­op…  '), '"shared" owner\'s - coop...');
});

test('matchable folds the spaces markup leaves before punctuation', () => {
  const page = matchable(htmlToText('<p>A final set are <strong>public options</strong>, in which ( <em>see</em> ) the <a href="#">city</a>.</p>'));
  assert.ok(page.includes(matchable('public options, in which (see) the city.')));
});

test('htmlToText drops scripts and styles and decodes entities', () => {
  const t = htmlToText(fixture('web/study.html'));
  assert.ok(!t.includes('tracker'));
  assert.ok(!t.includes('color: red'));
  assert.ok(normalize(t).includes('shared ownership & limited equity'));
  assert.equal(decodeEntities('&#x201C;a&#8221; &amp; &nbsp;&bogus; &#99999999;'), '“a” &  &bogus; &#99999999;');
});

test('front matter: the strict subset parses, and a bare colon is refused', () => {
  const { meta, body, problems } = parseFrontMatter(fixture('issue.md'));
  assert.deepEqual(problems, []);
  assert.equal(meta.title, 'Who keeps the pool: a test issue');
  assert.equal(meta.week, '2026-W51');
  assert.equal(meta.items.length, 3);
  assert.equal(meta.items[1].read, 'abstract');
  assert.deepEqual(meta.proposed, [{ host: 'newsite.example', pointed_by: ['study'] }]);
  assert.ok(body.startsWith('\n## What the research found'));
  const bad = parseFrontMatter('---\ntitle: A title: with a colon\nweird line\n---\nbody');
  assert.equal(bad.problems.length, 2);
  assert.match(bad.problems[0], /double quotes/);
  assert.match(parseFrontMatter('no front matter').problems[0], /no front matter/);
  assert.match(parseFrontMatter('---\ntitle: "unclosed\n---\n').problems[0], /JSON string/);
});

test('figures: dates, weeks and years are excepted; the rest are found', () => {
  const figs = bodyFigures('In 2026-W51 (W51), on December 15 and 3 March 2026, the 1990s and 2008: 4.5 percent, $9 billion, 1,200 homes, 13% and [12 links](https://x.example/2024/99).');
  assert.deepEqual(figs.sort(), ['1,200', '12', '13', '4.5', '9'].sort());
  assert.deepEqual(extractNumbers('one 7 two'), []);
  assert.ok(numberIn('1200', normalize('about 1,200 homes')));
  assert.ok(numberIn('1,200', normalize('about 1200 homes')));
  assert.ok(!numberIn('12', normalize('about 1,200 homes')));
  assert.ok(!numberIn('4.5', normalize('rose 14.5 percent')));
});

test('isoWeek', () => {
  assert.equal(isoWeek('2026-12-15'), '2026-W51');
  assert.equal(isoWeek('2026-01-01'), '2026-W01');
  assert.equal(isoWeek('2027-01-03'), '2026-W53');
});

test('quotes and blocks', () => {
  assert.deepEqual(quotesIn('He said “one two,” then “three.”').map((q) => q.quote), ['one two', 'three']);
  const b = blocks('## A\n\npara one\ncontinued\n\n- item one\n  more\n- item two\n\n> quoted');
  assert.deepEqual(b.map((x) => x.type), ['h2', 'p', 'ul', 'quote']);
  assert.equal(b[1].text, 'para one continued');
  assert.deepEqual(b[2].items, ['item one more', 'item two']);
});

test('parseFeed reads RSS (the longest abstract field), Atom (the published date, not the updated) and RDF', () => {
  const rss = parseFeed(fixture('web/feed.xml'), 'https://journal.example/feed.xml');
  assert.equal(rss.title, 'Journal Example');
  assert.equal(rss.items.length, 3);
  assert.deepEqual(rss.items[0], { title: 'Land trusts in the region', link: 'https://journal.example/articles/7', date: '2026-12-14', summary: 'Land trusts held 3,400 homes across the region.' });
  assert.equal(rss.items[1].title, 'Escaped & second');
  assert.equal(rss.items[1].summary, 'Escaped & markup.');
  assert.equal(rss.items[2].date, '2026-11-20');
  const atom = parseFeed(fixture('web/atom.xml'), 'https://atom.example/feed');
  assert.equal(atom.title, 'Atom Example');
  assert.deepEqual(atom.items.map((i) => [i.title, i.link, i.date, i.summary]), [
    ['First entry', 'https://atom.example/a/1', '2026-12-04', 'One.'],   // <updated> comes first; <published> wins
    ['Second', 'https://atom.example/a/2', '2026-12-01', 'Two.'],
    ['Third', 'https://atom.example/a/3', '2026-11-20', 'Three.'],      // only <updated>: used
  ]);
  const rdf = parseFeed(fixture('web/rdf.xml'));
  assert.deepEqual(rdf.items.map((i) => [i.title, i.link, i.date]), [['Paper one', 'https://rdf.example/p/1', '2026-12-12']]);
  assert.throws(() => parseFeed('<html><body>no</body></html>'), /not an RSS/);
  // an unclosed item costs nothing and yields nothing
  assert.equal(parseFeed('<rss><channel><item><title>x' + '<item>'.repeat(5000)).items.length, 0);
});

test('a feed text reads both the XML and the HTML it carries', () => {
  const [once, twice] = feedTexts(fixture('web/feed.xml'));
  assert.ok(once.includes('Land trusts held 3,400 homes'));
  assert.ok(!twice.includes('<p>'));
});

test('feed links, page links, research links', () => {
  assert.deepEqual(feedLinks(fixture('web/brief.html'), 'https://brief.example/brief'), ['https://brief.example/feed.xml']);
  assert.deepEqual(pageLinks(fixture('web/brief.html'), 'https://brief.example/brief'), ['https://data.example/papers/42', 'https://twitter.com/brief']);
  assert.ok(researchLink('https://data.example/papers/42'));
  assert.ok(researchLink('https://www.example.org/doi/10.1111/apce.70080'));
  assert.ok(!researchLink('https://twitter.com/brief'));
  assert.ok(!researchLink('https://example.edu/paper.pdf'));
});

test('robots: own group over *, longest rule wins, $ anchors, Content-Signal ai-input=no closes', () => {
  const r = parseRobots('User-agent: *\nDisallow: /\nAllow: /open/\nDisallow: /*.pdf$\n\nUser-agent: other\nDisallow: /open/\n');
  assert.equal(robotsDecision(r, 'https://x.example/closed').ok, false);
  assert.equal(robotsDecision(r, 'https://x.example/open/page').ok, true);
  assert.equal(robotsDecision(r, 'https://x.example/open/a.pdf').ok, false);
  assert.equal(robotsDecision(r, 'https://x.example/open/a.pdf?x=1').ok, true);
  const own = parseRobots('User-agent: *\nDisallow: /\n\nUser-agent: commons-wire\nAllow: /\n');
  assert.equal(robotsDecision(own, 'https://x.example/a').ok, true);
  const sig = parseRobots('User-agent: *\nContent-Signal: search=yes,ai-train=no\nAllow: /\n');
  assert.equal(robotsDecision(sig, 'https://x.example/a').ok, true);
  const no = parseRobots('Content-Signal: ai-input=no\n');
  assert.deepEqual(robotsDecision(no, 'https://x.example/a'), { ok: false, why: 'Content-Signal ai-input=no' });
});

test('canRead: a missing robots.txt allows; a server error closes', async () => {
  const f = fakeFetch(web());
  assert.equal((await canRead('https://brief.example/brief', { fetch: f })).ok, true);
  assert.deepEqual(await canRead('https://down.example/page', { fetch: f }), { ok: false, why: 'robots.txt answered 503' });
  assert.equal((await canRead('https://journal.example/closed-to-us/x', { fetch: f })).ok, false);
});

test('fetchReadable checks robots.txt on every redirect hop', async () => {
  const f = fakeFetch(web());
  await assert.rejects(fetchReadable('https://moved.example/old', { fetch: f }), (e) => e instanceof Closed && /journal\.example\/closed-to-us\/page/.test(e.message) && e.chain.length === 2);
  assert.ok(!f.calls.includes('https://journal.example/closed-to-us/page'), 'the closed hop is never requested');
  const ok = await fetchReadable('https://moved.example/fine', { fetch: f });
  assert.equal(ok.url, 'https://moved.example/new');
  assert.deepEqual(ok.chain, ['https://moved.example/fine', 'https://moved.example/new']);
  await assert.rejects(fetchReadable('https://closed.example/page', { fetch: f }), /Content-Signal ai-input=no/);
});
