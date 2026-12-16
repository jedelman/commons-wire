#!/usr/bin/env node
// Checks Commons Wire's weekly issues (issues/YYYY-Www.md) against their sources, and says whether a URL may be read.
//
//   node scripts/verify.mjs                   check every issue; exit 1 if any check fails
//   node scripts/verify.mjs --week 2026-W51   check one issue
//   node scripts/verify.mjs --recheck         fetch again what issues/verified.json already records as verified
//   node scripts/verify.mjs --fresh           don't use the fetch cache (.cache/verify/, git-ignored)
//   node scripts/verify.mjs --can <url>...    whether robots.txt and Content-Signal let commons-wire read each URL,
//                                             checked on every redirect hop; exit 1 if any is closed or unreachable
//
// Modelled on the research watch's verify.mjs (jedelman/jason-edelman.org, research-watch/verify.mjs), which re-fetches
// every quote and fails any it can't find, and on autonomist's checks for its journal (worker/journal-core.js): only
// “…” is a quotation, and every figure appears in a source. What it checks, for each issue:
//   - the front matter (title, summary, week, date, items, proposed) and the sections in wire/issue.json, in order;
//   - every item was published in the issue's window: the seven days before its date, through its date (`published`,
//     the date the source gives, not when it was last updated);
//   - every “…” passage is verbatim in the text of its item's text_url, after whitespace, case and entity
//     normalisation (and folding the spaces markup leaves before punctuation), fetched only where robots.txt and
//     Content-Signal allow it on every hop;
//   - each quote is followed, in the same paragraph, by a link to its item, and quotes come from 3 or more items;
//   - every figure in the body appears in the text of an item the issue quotes (dates and week numbers excepted);
//   - no @handles, no links but the items, power-explained.jason-edelman.org and this repo's pages;
//   - at most 12 items and 3 per source; no item from a source still waiting for Jason; every proposal is in
//     wire/sources.json as proposed, and none is a rejected source;
//   - each checked citation (at most 3): its `claim` is verbatim in its item's text; a citation that `supports` or
//     `differs` is quoted in the body, linked to its `url`, and every such quote is verbatim in its `text_url` (often
//     OpenAlex's record of the work, whose abstract is rebuilt from OpenAlex's inverted index).
// A passing issue's quotes and figures are recorded in issues/verified.json, so a later run doesn't fail an old issue
// because a feed has moved on (as the research watch stamps `verified`); --recheck fetches them again anyway.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ROOT, AGENT, Closed, fetchReadable, readCapped, decodeBody, isPdf, isXml, feedTexts, htmlToText, normalize, matchable, dehyphenate,
  parseFrontMatter, units, blocks, quotesIn, LINK, bodyFigures, numberIn, hostOf, allowedLink, isoWeek, readJSON,
  loadSources, loadFormat, issueFiles, WEEK_FILE, isOpenAlex, openAlexText,
} from './lib.mjs';

export const MAX_ITEMS = 12, MAX_PER_SOURCE = 3, MIN_QUOTED_ITEMS = 3, MAX_QUOTE = 600, WINDOW_DAYS = 7, MAX_CITATIONS = 3;
const KEYS = ['title', 'summary', 'week', 'date', 'items', 'proposed', 'citations'];
const ITEM_KEYS = ['id', 'title', 'url', 'source', 'published', 'read', 'text_url'];
const CITATION_KEYS = ['item', 'claim', 'work', 'url', 'text_url', 'found_via', 'result'];
export const CITATION_RESULTS = ['supports', 'differs', 'not-found', 'unreadable'];
const STATUSES = ['reviewed', 'proposed', 'approved', 'rejected'];
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const https = (u) => /^https:\/\/[^/\s]+/.test(String(u || ''));
const validDay = (d) => DAY.test(String(d)) && !Number.isNaN(Date.parse(d + 'T00:00:00Z')) && new Date(d + 'T00:00:00Z').toISOString().startsWith(d);

/** An issue's window: the seven days before its date, through its date, as [first, last] (YYYY-MM-DD). */
export function windowOf(date) {
  const first = new Date(Date.parse(date + 'T00:00:00Z') - WINDOW_DAYS * 86400000).toISOString().slice(0, 10);
  return [first, date];
}

/** The hosts a source answers to: its own, its feed's and its site's. */
export const hostsOf = (s) => [s.host, hostOf(s.feed || ''), hostOf(s.site || '')].filter(Boolean).map((h) => h.toLowerCase().replace(/^www\./, ''));

/** Problems with wire/sources.json, in plain words. */
export function sourcesProblems(data) {
  const problems = [];
  if (!Array.isArray(data?.subjects) || !data.subjects.length || data.subjects.some((s) => typeof s !== 'string' || !s.trim())) problems.push('sources.json: subjects must be a list of words');
  const ids = new Set();
  const rejected = new Set();
  for (const s of data?.sources || []) if (s.status === 'rejected') hostsOf(s).forEach((h) => rejected.add(h));
  for (const [i, s] of (data?.sources || []).entries()) {
    const at = `sources.json: source ${i + 1} (${s.id || s.name || 'no id'})`;
    if (!/^[a-z0-9-]+$/.test(s.id || '')) problems.push(`${at}: id must be lowercase letters, digits and hyphens`);
    else if (ids.has(s.id)) problems.push(`${at}: id ${s.id} is used twice`);
    ids.add(s.id);
    if (!s.name) problems.push(`${at}: no name`);
    if (!STATUSES.includes(s.status)) problems.push(`${at}: status must be one of ${STATUSES.join(', ')}`);
    if (!s.host) problems.push(`${at}: no host`);
    if (!validDay(s.checked)) problems.push(`${at}: checked must be a date (YYYY-MM-DD)`);
    if (typeof s.notes !== 'string' || !s.notes.trim()) problems.push(`${at}: notes must say what was found`);
    if (s.status === 'rejected') continue;
    if (!https(s.feed)) problems.push(`${at}: its feed must be an https address`);
    if (!https(s.site)) problems.push(`${at}: its site must be an https address`);
    if (!['page', 'abstract'].includes(s.read)) problems.push(`${at}: read must be "page" or "abstract"`);
    if (s.status === 'proposed') {
      const clash = hostsOf(s).find((h) => rejected.has(h));
      if (clash) problems.push(`${at}: ${clash} was rejected, and a rejected source is never proposed again`);
      if (!validDay(s.proposed)) problems.push(`${at}: proposed must be the date it was proposed`);
      const e = s.evidence || {};
      if (!Array.isArray(e.pointed_by) || !e.pointed_by.length) problems.push(`${at}: evidence.pointed_by must list the items that pointed to it`);
      if (!Array.isArray(e.sample) || e.sample.length < 3) problems.push(`${at}: evidence.sample must hold three or more of its feed's titles`);
      if (!Number.isInteger(e.items) || e.items < 3) problems.push(`${at}: evidence.items must count its feed's items (three or more)`);
      if (!validDay(e.newest)) problems.push(`${at}: evidence.newest must be its newest item's date`);
    }
  }
  return problems;
}

/**
 * Reads a URL's text for checking, honouring robots.txt and Content-Signal on every hop, with a cache on disk.
 * Returns async (url) => { texts: [normalized...], error }.
 */
export function textGetter({ fetch: f = fetch, robots = new Map(), cacheDir = join(ROOT, '.cache/verify'), fresh = false, maxAgeDays = 7 } = {}) {
  const mem = new Map();
  const tmp = { dir: null };
  const fromCache = (url) => {
    if (fresh || !cacheDir) return null;
    const file = join(cacheDir, createHash('sha256').update(url).digest('hex').slice(0, 32) + '.json');
    if (!existsSync(file)) return null;
    try {
      const c = JSON.parse(readFileSync(file, 'utf8'));
      return c.url === url && Date.now() - Date.parse(c.at) < maxAgeDays * 864e5 ? c : null;
    } catch { return null; }
  };
  const toCache = (c) => {
    if (!cacheDir) return;
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, createHash('sha256').update(c.url).digest('hex').slice(0, 32) + '.json'), JSON.stringify(c));
  };
  async function read(url) {
    const cached = fromCache(url);
    if (cached) return cached;
    try {
      const { res, url: final } = await fetchReadable(url, { fetch: f, robots, accept: '*/*' });
      if (!res.ok) { try { await res.body?.cancel(); } catch {} return { error: `HTTP ${res.status}` }; }
      const type = res.headers.get('content-type') || '';
      const buf = await readCapped(res, 30_000_000);
      let texts;
      if (isPdf(type, buf)) {
        // the research watch's way (research-watch/verify.mjs): pdftotext, and the text again with broken words joined
        tmp.dir = tmp.dir || mkdtempSync(join(tmpdir(), 'wire-verify-'));
        const pdf = join(tmp.dir, `${mem.size}.pdf`);
        writeFileSync(pdf, buf);
        let text = '';
        try { text = execFileSync('pdftotext', ['-enc', 'UTF-8', pdf, '-'], { maxBuffer: 256 * 1024 * 1024 }).toString(); } catch (e) {
          return { error: e.code === 'ENOENT' ? 'a PDF, and pdftotext (poppler-utils) is not installed to read it' : 'a PDF whose text could not be extracted' };
        }
        if (!text.trim()) return { error: 'a PDF without extractable text' };
        texts = [text, dehyphenate(text.replace(/\s+/g, ' '))];
      } else {
        const text = decodeBody(buf, type);
        if (/json/i.test(type) && isOpenAlex(final || url)) {
          let data;
          try { data = JSON.parse(text); } catch { return { error: 'OpenAlex sent JSON that does not parse' }; }
          const t = openAlexText(data);
          if (!t) return { error: 'OpenAlex has no title or abstract for this work' };
          const c = { url, final, type, at: new Date().toISOString(), texts: [t] };
          toCache(c);
          return c;
        }
        texts = isXml(type, text) ? feedTexts(text) : /html/i.test(type) || /^\s*</.test(text.slice(0, 200)) ? [htmlToText(text)] : [text];
      }
      const c = { url, final, type, at: new Date().toISOString(), texts };
      toCache(c);
      return c;
    } catch (e) {
      if (e instanceof Closed) return { error: e.message };
      return { error: e.name === 'TimeoutError' || e.name === 'AbortError' ? 'timed out' : String(e.message || e) };
    }
  }
  const get = async (url) => {
    if (!mem.has(url)) mem.set(url, read(url).then((c) => (c.error ? { texts: [], error: c.error } : { texts: c.texts.map(matchable), error: null })));
    return mem.get(url);
  };
  get.cleanup = () => { if (tmp.dir) rmSync(tmp.dir, { recursive: true, force: true }); };
  return get;
}

/**
 * Checks one issue. `getText(url)` reads a source's text (textGetter); `record` is what issues/verified.json holds for
 * this week, whose quotes and figures pass without fetching unless `recheck`. Returns { problems, record, quotes,
 * figures, items }.
 */
export async function checkIssue(src, { week: fileWeek, sources = { sources: [] }, sections = [], getText, record = null, recheck = false, now = new Date() } = {}) {
  const { meta, body, problems } = parseFrontMatter(src);
  const P = (s) => problems.push(s);

  // ── front matter
  for (const k of Object.keys(meta)) if (!KEYS.includes(k)) P(`front matter: unknown key "${k}" (keys: ${KEYS.join(', ')})`);
  for (const k of ['title', 'summary']) if (typeof meta[k] !== 'string' || !meta[k].trim()) P(`front matter: ${k} is missing`);
  if (!/^\d{4}-W\d{2}$/.test(meta.week || '')) P('front matter: week must be an ISO week, like 2026-W51');
  else if (fileWeek && meta.week !== fileWeek) P(`front matter: week ${meta.week} doesn't match the file name (${fileWeek})`);
  if (!validDay(meta.date)) P('front matter: date must be a date (YYYY-MM-DD)');
  else if (meta.week && isoWeek(meta.date) !== meta.week) P(`front matter: date ${meta.date} falls in ${isoWeek(meta.date)}, not ${meta.week}`);

  const items = Array.isArray(meta.items) ? meta.items : [];
  if (!Array.isArray(meta.items) || !items.length) P('front matter: items must list the items the issue read');
  if (items.length > MAX_ITEMS) P(`front matter: ${items.length} items; at most ${MAX_ITEMS}`);
  const ids = new Set(), urls = new Set(), perSource = new Map();
  for (const [i, it] of items.entries()) {
    const at = `item ${i + 1}${it.id ? ` (${it.id})` : ''}`;
    for (const k of Object.keys(it)) if (!ITEM_KEYS.includes(k)) P(`${at}: unknown key "${k}" (keys: ${ITEM_KEYS.join(', ')})`);
    for (const k of ITEM_KEYS) if (typeof it[k] !== 'string' || !it[k].trim()) P(`${at}: ${k} is missing`);
    if (it.id && !/^[a-z0-9-]+$/.test(it.id)) P(`${at}: id must be lowercase letters, digits and hyphens`);
    if (ids.has(it.id)) P(`${at}: id ${it.id} is used twice`);
    ids.add(it.id);
    if (it.url && !https(it.url)) P(`${at}: url must be an https address`);
    if (urls.has(it.url)) P(`${at}: ${it.url} is listed twice`);
    urls.add(it.url);
    if (it.text_url && !https(it.text_url)) P(`${at}: text_url must be an https address`);
    if (it.published && !validDay(it.published)) P(`${at}: published must be the date the source gives (YYYY-MM-DD)`);
    else if (it.published && validDay(meta.date)) {
      const [first, last] = windowOf(meta.date);
      if (it.published < first || it.published > last) P(`${at}: published ${it.published}, outside the issue's window (${first} to ${last})`);
    }
    if (it.read && !['page', 'abstract'].includes(it.read)) P(`${at}: read must be "page" or "abstract"`);
    if (it.read === 'page' && it.text_url && it.url && it.text_url !== it.url) P(`${at}: read is "page", so text_url must be the item's url`);
    const key = String(it.source || '').trim().toLowerCase();
    perSource.set(key, (perSource.get(key) || 0) + 1);
    // a proposed source is never read as a source until Jason approves it
    const waiting = (sources.sources || []).find((s) => s.status === 'proposed' && hostsOf(s).includes(hostOf(it.url)) && (!meta.date || !s.proposed || s.proposed < meta.date));
    if (waiting) P(`${at}: ${hostOf(it.url)} is a proposed source (${waiting.id}), not read until Jason approves it`);
  }
  for (const [s, n] of perSource) if (s && n > MAX_PER_SOURCE) P(`front matter: ${n} items from ${s}; at most ${MAX_PER_SOURCE} from one source`);

  if (meta.proposed !== undefined && !Array.isArray(meta.proposed)) P('front matter: proposed must be a list');
  const rejectedHosts = new Set((sources.sources || []).filter((s) => s.status === 'rejected').flatMap(hostsOf));
  for (const [i, p] of (Array.isArray(meta.proposed) ? meta.proposed : []).entries()) {
    const at = `proposal ${i + 1}${p.host ? ` (${p.host})` : ''}`;
    for (const k of Object.keys(p)) if (!['host', 'pointed_by'].includes(k)) P(`${at}: unknown key "${k}" (keys: host, pointed_by)`);
    if (!p.host) { P(`${at}: host is missing`); continue; }
    const host = String(p.host).toLowerCase().replace(/^www\./, '');
    if (rejectedHosts.has(host)) P(`${at}: ${host} was rejected, and is never proposed again`);
    if (!(sources.sources || []).some((s) => s.status === 'proposed' && hostsOf(s).includes(host))) P(`${at}: ${host} isn't in wire/sources.json as proposed`);
    if (!Array.isArray(p.pointed_by) || !p.pointed_by.length) P(`${at}: pointed_by must list the ids of the items that pointed to it`);
    else for (const id of p.pointed_by) if (!ids.has(id)) P(`${at}: pointed_by names ${id}, which isn't an item`);
  }
  if (Array.isArray(meta.proposed) && meta.proposed.length > 3) P(`front matter: ${meta.proposed.length} proposals; at most 3`);

  // ── checked citations: a claim an item takes from another work, checked against that work's own text
  if (meta.citations !== undefined && !Array.isArray(meta.citations)) P('front matter: citations must be a list');
  const citations = Array.isArray(meta.citations) ? meta.citations : [];
  if (citations.length > MAX_CITATIONS) P(`front matter: ${citations.length} citations; at most ${MAX_CITATIONS}`);
  const itemById = new Map(items.map((it) => [it.id, it]));
  for (const [i, c] of citations.entries()) {
    const at = `citation ${i + 1}${c.work ? ` (${String(c.work).slice(0, 40)})` : ''}`;
    for (const k of Object.keys(c)) if (!CITATION_KEYS.includes(k)) P(`${at}: unknown key "${k}" (keys: ${CITATION_KEYS.join(', ')})`);
    for (const k of ['item', 'claim', 'work', 'found_via', 'result']) if (typeof c[k] !== 'string' || !c[k].trim()) P(`${at}: ${k} is missing`);
    if (c.item && !itemById.has(c.item)) P(`${at}: item ${c.item} isn't one of the issue's items`);
    if (c.result && !CITATION_RESULTS.includes(c.result)) P(`${at}: result must be one of ${CITATION_RESULTS.join(', ')}`);
    const checked = c.result === 'supports' || c.result === 'differs';
    if (checked || c.result === 'unreadable') { if (!https(c.url)) P(`${at}: url must be the cited work's https address (its doi.org link, or its own page)`); }
    else if (c.url !== undefined && !https(c.url)) P(`${at}: url must be an https address`);
    if (checked && !https(c.text_url)) P(`${at}: text_url must be an https address where the cited work's text is read`);
    if (c.text_url !== undefined && !https(c.text_url)) P(`${at}: text_url must be an https address`);
    if (c.url && items.some((it) => it.url === c.url)) P(`${at}: url is one of the issue's items; a citation is a work an item cites`);
    if (c.claim && String(c.claim).split(/\s+/).filter(Boolean).length < 2) P(`${at}: claim must be at least two words of the item's own text`);
  }

  // ── sections
  const heads = blocks(body).filter((b) => /^h\d$/.test(b.type));
  for (const h of heads) if (h.type === 'h1') P(`line ${h.line}: no # heading (the title is in the front matter)`);
  const h2 = heads.filter((h) => h.type === 'h2').map((h) => h.text);
  if (sections.length) {
    for (const s of sections) if (!h2.includes(s)) P(`missing section: ## ${s}`);
    for (const s of h2) if (!sections.includes(s)) P(`unknown section: ## ${s} (the sections are in wire/issue.json)`);
    const order = h2.filter((s) => sections.includes(s));
    if (order.join('\n') !== sections.filter((s) => order.includes(s)).join('\n') || new Set(order).size !== order.length) P(`sections out of order or repeated; the order is: ${sections.join(' / ')}`);
  }
  const us = units(body);
  for (const s of h2) if (!us.some((u) => !u.heading && u.section === s)) P(`section "${s}" is empty`);
  if (us.some((u) => !u.heading && !u.section)) P('text before the first section: everything goes under a ## section');

  // ── quotation marks, quotes and links
  const itemByUrl = new Map(items.map((it) => [it.url, it]));
  for (const [i, c] of citations.entries()) {
    if ((c.result === 'supports' || c.result === 'differs') && https(c.url) && https(c.text_url) && !itemByUrl.has(c.url)) {
      itemByUrl.set(c.url, { id: `citation ${i + 1}`, url: c.url, text_url: c.text_url, citation: true });
    }
  }
  const quotes = [], linked = new Set();
  for (const u of us) {
    const bare = u.text.replace(/\]\([^)\s]*\)/g, ']');
    if (u.type === 'quote') P(`line ${u.line}: no blockquotes; quote inline with “ ”`);
    if (/"/.test(bare)) P(`line ${u.line}: a straight " mark; quotations use “ ” and are checked, and nothing else is put in quotation marks`);
    if (/[‘«»„‟‹›＂]/.test(bare)) P(`line ${u.line}: quotation marks other than “ ” (‘ « » „)`);
    const marks = [...bare.matchAll(/[“”]/g)].map((m) => m[0]).join('');
    if (!/^(“”)*$/.test(marks)) P(`line ${u.line}: curly quotes must open with “ and close with ”, in pairs`);
    const links = [...u.text.matchAll(LINK)].map((m) => ({ text: m[1], url: m[2], at: m.index }));
    for (const l of links) if (itemByUrl.has(l.url)) linked.add(l.url);
    for (const q of quotesIn(u.text)) {
      const words = q.quote.split(/\s+/).filter(Boolean).length;
      if (words < 2) P(`line ${u.line}: a quotation must be at least two words: “${q.quote}”`);
      if (q.quote.length > MAX_QUOTE) P(`line ${u.line}: a quotation is ${q.quote.length} characters; at most ${MAX_QUOTE}`);
      const next = links.find((l) => l.at >= q.end);
      if (!next) { P(`line ${u.line}: “${q.quote.slice(0, 60)}…” isn't followed by a link to its item`); continue; }
      const item = itemByUrl.get(next.url);
      if (!item) { P(`line ${u.line}: the link after “${q.quote.slice(0, 60)}…” (${next.url}) isn't one of the issue's items`); continue; }
      quotes.push({ quote: q.quote, item, line: u.line });
    }
  }
  const quotedItems = new Set(quotes.filter((q) => !q.item.citation).map((q) => q.item.id));
  for (const [i, c] of citations.entries()) {
    if ((c.result === 'supports' || c.result === 'differs') && !quotes.some((q) => q.item.citation && q.item.url === c.url)) {
      P(`citation ${i + 1}: it ${c.result === 'supports' ? 'supports' : 'differs from'} the claim, so the body must quote the cited work's own words, linked to ${c.url || 'its url'}`);
    }
  }
  if (quotedItems.size < MIN_QUOTED_ITEMS) P(`quotes come from ${quotedItems.size} item${quotedItems.size === 1 ? '' : 's'}; they must come from at least ${MIN_QUOTED_ITEMS}`);
  for (const it of items) if (it.url && !linked.has(it.url)) P(`item ${it.id}: never linked in the body`);

  const noLinks = body.replace(/\]\([^)\s]*\)/g, ']');
  const citedUrls = citations.map((c) => c.url).filter(https);
  for (const m of body.matchAll(LINK)) if (!allowedLink(m[2], [...urls, ...citedUrls])) P(`link not allowed: ${m[2]} (absolute https links to the items, power-explained.jason-edelman.org and this repo's pages only)`);
  for (const m of noLinks.matchAll(/\b(?:https?:\/\/|www\.)[^\s)<>\]]+/gi)) {
    const u = m[0].replace(/[.,;:]+$/, '');
    if (!allowedLink(u, [...urls, ...citedUrls])) P(`link not allowed: ${u}`);
  }
  for (const m of noLinks.matchAll(/(^|[\s(“'])@([A-Za-z0-9_][\w.-]*)/g)) P(`an @handle: @${m[2]} (none in an issue)`);
  if (/<[a-z!/]/i.test(noLinks)) P('raw HTML in the body; write markdown only');

  // ── against the sources
  const recQuotes = new Set((!recheck && record?.quotes || []).map((q) => `${q.text_url}\n${normalize(q.quote)}`));
  const recFigures = new Set(!recheck && record?.figures || []);
  const recClaims = new Set((!recheck && record?.claims || []).map((c) => `${c.text_url}\n${normalize(c.claim)}`));
  const claims = citations.filter((c) => c.claim && itemById.has(c.item)).map((c) => ({ claim: c.claim, item: itemById.get(c.item) }));
  const figures = bodyFigures(body);
  let fetched = 0;
  if (getText) {
    for (const q of quotes) {
      if (recQuotes.has(`${q.item.text_url}\n${normalize(q.quote)}`)) continue;
      fetched++;
      const t = await getText(q.item.text_url);
      if (t.error) P(`line ${q.line}: couldn't read ${q.item.id}'s text at ${q.item.text_url} (${t.error})`);
      else if (!t.texts.some((x) => x.includes(matchable(q.quote)))) P(`line ${q.line}: not verbatim in ${q.item.id}'s text (${q.item.text_url}): “${q.quote}”`);
    }
    for (const c of claims) {
      if (recClaims.has(`${c.item.text_url}\n${normalize(c.claim)}`)) continue;
      fetched++;
      const t = await getText(c.item.text_url);
      if (t.error) P(`citation claim: couldn't read ${c.item.id}'s text at ${c.item.text_url} (${t.error})`);
      else if (!t.texts.some((x) => x.includes(matchable(c.claim)))) P(`citation claim: not verbatim in ${c.item.id}'s text (${c.item.text_url}): “${c.claim}”`);
    }
    const quotedUrls = [...new Set(quotes.map((q) => q.item.text_url))];
    for (const n of figures) {
      if (recFigures.has(n)) continue;
      let found = false;
      for (const url of quotedUrls) {
        const t = await getText(url);
        if (t.texts.some((x) => numberIn(n, x))) { found = true; break; }
      }
      if (!found) P(`figure not found in the text of any item the issue quotes: ${n}`);
    }
  }
  const out = { problems, quotes, figures, items, fetched };
  if (!problems.length && getText) {
    out.record = { at: now.toISOString(), quotes: quotes.map((q) => ({ item: q.item.id, text_url: q.item.text_url, quote: q.quote })), figures };
    if (claims.length) out.record.claims = claims.map((c) => ({ item: c.item.id, text_url: c.item.text_url, claim: c.claim }));
  }
  return out;
}

/** --can: each URL, its redirects followed by hand, robots.txt and Content-Signal checked on every hop. */
export async function can(urls, { fetch: f = fetch, robots = new Map(), log = console.log } = {}) {
  let bad = 0;
  for (const url of urls) {
    try {
      const { res, url: final, chain } = await fetchReadable(url, { fetch: f, robots, accept: '*/*' });
      try { await res.body?.cancel(); } catch {}
      log(`ok     ${url}  (HTTP ${res.status}${chain.length > 1 ? `; via ${chain.slice(1).join(' -> ')}` : ''})`);
      if (final !== url && !/^https:/.test(final)) log(`       note: it ends at an http address: ${final}`);
    } catch (e) {
      bad++;
      if (e instanceof Closed) log(`CLOSED ${url}  (${e.message})`);
      else log(`ERROR  ${url}  (${e.name === 'TimeoutError' ? 'timed out' : e.message}; its hops couldn't be checked, so don't read it)`);
    }
  }
  return bad;
}

async function main(args) {
  if (args.includes('--can')) {
    const urls = args.slice(args.indexOf('--can') + 1).filter((a) => !a.startsWith('--'));
    if (!urls.length) { console.error('usage: node scripts/verify.mjs --can <url>...'); return 2; }
    return (await can(urls)) ? 1 : 0;
  }
  const only = args.includes('--week') ? args[args.indexOf('--week') + 1] : null;
  const recheck = args.includes('--recheck');
  const fresh = args.includes('--fresh');

  const sources = loadSources();
  const { sections } = loadFormat();
  let failed = 0;
  for (const p of sourcesProblems(sources)) { failed++; console.error(`✗ ${p}`); }
  if (!sections?.length) { failed++; console.error('✗ wire/issue.json: no sections'); }

  const recordFile = join(ROOT, 'issues/verified.json');
  const records = readJSON(recordFile, {});
  const getText = textGetter({ fresh });
  const files = issueFiles().filter((f) => !only || basename(f) === `${only}.md`);
  if (only && !files.length) { console.error(`✗ no issue issues/${only}.md`); return 1; }
  let changed = false;
  for (const file of files) {
    const week = basename(file).match(WEEK_FILE)[1];
    const res = await checkIssue(readFileSync(file, 'utf8'), { week, sources, sections, getText, record: records[week], recheck });
    if (res.problems.length) {
      failed++;
      for (const p of res.problems) console.error(`✗ ${week}: ${p}`);
      continue;
    }
    const prev = records[week];
    const same = prev && JSON.stringify(prev.quotes) === JSON.stringify(res.record.quotes) && JSON.stringify(prev.figures) === JSON.stringify(res.record.figures);
    if (!same || recheck) { records[week] = res.record; changed = true; }
    console.log(`✓ ${week}: ${res.quotes.length} quotes from ${new Set(res.quotes.map((q) => q.item.id)).size} items, ${res.figures.length} figures${res.fetched ? `, ${res.fetched} checked against their sources now` : ', all as recorded in issues/verified.json'}`);
  }
  getText.cleanup();
  if (changed) writeFileSync(recordFile, JSON.stringify(Object.fromEntries(Object.entries(records).sort()), null, 2) + '\n');
  console.log(failed ? `${failed} failed` : `all ${files.length} issue${files.length === 1 ? '' : 's'} pass`);
  return failed ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) process.exit(await main(process.argv.slice(2)));
export { AGENT };
