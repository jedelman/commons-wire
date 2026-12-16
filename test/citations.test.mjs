import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkIssue, textGetter } from '../scripts/verify.mjs';
import { openAlexUrl, openAlexText } from '../scripts/lib.mjs';
import { fakeFetch, fixture, web, SECTIONS } from './helpers.mjs';

const SOURCES = JSON.parse(fixture('sources.json'));
const GOOD = fixture('issue.md');

// A cited work as OpenAlex's API returns it: the abstract as an inverted index (each word with its positions).
const words = 'Across twelve trusts, limited-equity homes stayed affordable for 30 years.'.split(' ');
const inverted = {};
words.forEach((w, i) => { (inverted[w] = inverted[w] || []).push(i); });
const WORK = { id: 'https://openalex.org/W1', doi: 'https://doi.org/10.1234/lt', title: 'Limited equity in twelve trusts', abstract_inverted_index: inverted };
const json = (body) => ({ body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
const ROUTES = {
  'https://api.openalex.org/robots.txt': 'User-agent: *\nAllow: /\n',
  'https://api.openalex.org/works/doi:10.1234/lt': json(WORK),
  'https://api.openalex.org/works/doi:10.1234/none': json({ id: 'https://openalex.org/W2', title: '' }),
};

const CITATION = `citations:
  - item: study
    claim: "limited equity kept homes affordable"
    work: "Limited equity in twelve trusts"
    url: https://doi.org/10.1234/lt
    text_url: https://api.openalex.org/works/doi:10.1234/lt
    found_via: "read.mjs --refs"
    result: supports
---`;
const SENTENCE = '\n\nThe study leans on earlier work for its point about ownership; that work’s abstract reports homes that “stayed affordable for 30 years” ([Limited equity in twelve trusts](https://doi.org/10.1234/lt)).\n\n## Content or routing?';
const withCitation = (cite = CITATION, sentence = SENTENCE) => GOOD.replace(/\n---\n/, `\n${cite}\n`).replace('\n\n## Content or routing?', sentence);

async function check(src, opts = {}) {
  const f = fakeFetch(web({ ...ROUTES, ...(opts.routes || {}) }));
  const getText = opts.getText || textGetter({ fetch: f, cacheDir: null });
  const res = await checkIssue(src, { week: '2026-W51', sources: SOURCES, sections: SECTIONS, getText, record: opts.record, recheck: opts.recheck });
  return { ...res, calls: f.calls };
}
const has = (problems, re) => problems.some((p) => re.test(p));

test('openAlexUrl: a DOI, a doi.org link, an arXiv page or an OpenAlex id becomes the API address', () => {
  assert.equal(openAlexUrl('10.1086/694153'), 'https://api.openalex.org/works/doi:10.1086/694153');
  assert.equal(openAlexUrl('https://doi.org/10.1086/694153'), 'https://api.openalex.org/works/doi:10.1086/694153');
  assert.equal(openAlexUrl('https://arxiv.org/abs/2612.21356v2'), 'https://api.openalex.org/works/doi:10.48550/arXiv.2612.21356');
  assert.equal(openAlexUrl('https://openalex.org/W2323231065'), 'https://api.openalex.org/works/W2323231065');
  assert.equal(openAlexUrl('https://example.org/paper'), null);
  assert.equal(openAlexUrl(''), null);
});

test('openAlexText: the title, then the abstract rebuilt from the inverted index', () => {
  assert.equal(openAlexText(WORK), 'Limited equity in twelve trusts. Across twelve trusts, limited-equity homes stayed affordable for 30 years.');
  assert.equal(openAlexText({ results: [WORK] }), openAlexText(WORK));
  assert.equal(openAlexText({ title: 'Only a title' }), 'Only a title');
  assert.equal(openAlexText(null), '');
  assert.equal(openAlexText({ title: 'T', abstract_inverted_index: { a: [0], b: [-1, 2.5, 99999999] } }), 'T. a');
});

test('a checked citation passes: its claim is the item\'s own words, and the body quotes the cited work, verbatim', async () => {
  const r = await check(withCitation());
  assert.deepEqual(r.problems, []);
  const q = r.quotes.find((x) => x.item.citation);
  assert.equal(q.quote, 'stayed affordable for 30 years');
  assert.ok(r.figures.includes('30'));
  assert.deepEqual(r.record.claims, [{ item: 'study', text_url: 'https://research.example/study', claim: 'limited equity kept homes affordable' }]);
  assert.ok(r.record.quotes.some((x) => x.text_url === 'https://api.openalex.org/works/doi:10.1234/lt'));
  // what's recorded passes without fetching
  const offline = async () => { throw new Error('no fetching'); };
  const again = await check(withCitation(), { record: r.record, getText: offline });
  assert.deepEqual(again.problems, []);
  assert.equal(again.fetched, 0);
});

test('a quote of the cited work that is not in its text fails; so does a claim that is not the item\'s words', async () => {
  const badQuote = await check(withCitation(CITATION, SENTENCE.replace('stayed affordable for 30 years', 'stayed affordable for 40 years')));
  assert.ok(has(badQuote.problems, /not verbatim in citation 1's text/), badQuote.problems.join('\n'));
  const badClaim = await check(withCitation(CITATION.replace('limited equity kept homes affordable', 'limited equity always keeps homes affordable')));
  assert.ok(has(badClaim.problems, /citation claim: not verbatim in study's text/), badClaim.problems.join('\n'));
});

test('a citation that supports or differs must be quoted in the body; one not found need not be', async () => {
  const unquoted = await check(withCitation(CITATION, '\n\n## Content or routing?'));
  assert.ok(has(unquoted.problems, /citation 1: it supports the claim, so the body must quote/), unquoted.problems.join('\n'));
  const notFound = CITATION.replace('result: supports', 'result: not-found').replace(/\n    url: .*\n    text_url: .*/, '');
  const r = await check(withCitation(notFound, '\n\nWe could not find the work the study cites for its point about ownership.\n\n## Content or routing?'));
  assert.deepEqual(r.problems, []);
});

test('a citation\'s link is allowed only when the citation is declared; citations are checked for shape', async () => {
  const undeclared = await check(GOOD.replace('\n\n## Content or routing?', SENTENCE));
  assert.ok(has(undeclared.problems, /link not allowed: https:\/\/doi\.org\/10\.1234\/lt/));
  const shape = await check(withCitation(CITATION
    .replace('item: study', 'item: nobody')
    .replace('result: supports', 'result: maybe')
    .replace('    found_via: "read.mjs --refs"\n', '')
    .replace('    work: "Limited equity in twelve trusts"\n', '    work: "Limited equity in twelve trusts"\n    note: "extra"\n')));
  for (const re of [/item nobody isn't one of the issue's items/, /result must be one of supports, differs, not-found, unreadable/, /found_via is missing/, /unknown key "note"/]) {
    assert.ok(has(shape.problems, re), `${re}\n${shape.problems.join('\n')}`);
  }
  const itemUrl = await check(withCitation(CITATION.replace('url: https://doi.org/10.1234/lt', 'url: https://research.example/study')));
  assert.ok(has(itemUrl.problems, /url is one of the issue's items/));
  const four = await check(withCitation(CITATION.replace('---', '') + CITATION.split('\n').slice(1).join('\n').replace('---', '').repeat(3) + '---'));
  assert.ok(has(four.problems, /4 citations; at most 3/), four.problems.join('\n'));
});

test('OpenAlex JSON is read as the work\'s title and abstract; a record with neither is an error', async () => {
  const f = fakeFetch(web(ROUTES));
  const get = textGetter({ fetch: f, cacheDir: null });
  const t = await get('https://api.openalex.org/works/doi:10.1234/lt');
  assert.equal(t.error, null);
  assert.ok(t.texts[0].includes('stayed affordable for 30 years'));
  const none = await get('https://api.openalex.org/works/doi:10.1234/none');
  assert.match(none.error, /no title or abstract/);
});
