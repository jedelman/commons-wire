// Shared by verify.mjs, render.mjs and read.mjs. No dependencies; Node 20 or later.
//
// Most of this is ported from Jason's own code, and each part says where it came from:
// - the research watch (jedelman/jason-edelman.org, research-watch/lib.mjs and verify.mjs): entity decoding,
//   htmlToText, normalize, dehyphenate, the robots.txt parser and decision, the Content-Signal rule, the form of the
//   user agent, isoWeek, the PDF text through pdftotext, and the markdown renderer render.mjs builds on;
// - autonomist (jedelman/autonomist, worker/journal-core.js, which itself follows the research watch): fetching by
//   hand so robots.txt and Content-Signal are checked on every redirect hop (fetchReadable), robots.txt's RFC 9309
//   answers (a missing file allows; a server error, a rate limit or no answer closes), reading a page in the charset
//   it declares, extractQuotes, extractNumbers and numberIn;
// - autonomist (worker/bot/feeds.js and wire-sources.js): reading a body only up to a cap, the common feed paths, and
//   the test for a link that looks like research.
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// ── Identity ───────────────────────────────────────────────────────────────────
// The research watch's form (research-watch/lib.mjs): a named agent, so a site can write rules for it.
export const AGENT = 'commons-wire';
export const UA = `Mozilla/5.0 (compatible; ${AGENT}/1.0; +https://github.com/jedelman/commons-wire)`;

// ── Text ───────────────────────────────────────────────────────────────────────
export const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// research-watch/lib.mjs, with autonomist's guard for a numeric reference past Unicode's range
const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“',
  mdash: '—', ndash: '–', hellip: '…', shy: '­', sect: '§', para: '¶', copy: '©', reg: '®', trade: '™', deg: '°',
  frac12: '½', times: '×', middot: '·', bull: '•', eacute: 'é', egrave: 'è', aacute: 'á', iacute: 'í', oacute: 'ó',
  uacute: 'ú', ntilde: 'ñ', ccedil: 'ç', uuml: 'ü', ouml: 'ö', auml: 'ä', euro: '€', pound: '£', thinsp: ' ',
  ensp: ' ', emsp: ' ', minus: '−', prime: '′', laquo: '«', raquo: '»',
};
const codePoint = (n, m) => (Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m);
export const decodeEntities = (s) => String(s)
  .replace(/&#x([0-9a-f]{1,8});/gi, (m, h) => codePoint(parseInt(h, 16), m))
  .replace(/&#(\d{1,8});/g, (m, d) => codePoint(Number(d), m))
  .replace(/&([a-z][a-z0-9]*);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);

// research-watch/lib.mjs
export function htmlToText(html) {
  return decodeEntities(String(html)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|svg)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, ' '));
}

/** Folds the differences a quote picks up in copying: case, curly quotes, dashes, spaces, soft hyphens. (research watch) */
export function normalize(s) {
  return String(s).normalize('NFKC')
    .replace(/[‘’‚‛′`´]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    .replace(/[‐-―−]/g, '-')
    .replace(/­/g, '')
    .replace(/…/g, '...')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * normalize, and the spaces that markup leaves inside a sentence folded too: "<em>public options</em>, in which"
 * reads as "public options , in which" once its tags are gone. Quotes and source texts are both compared in this form.
 */
export const matchable = (s) => normalize(s).replace(/ ([.,;:!?)\]’'"])/g, '$1').replace(/([(\[]) /g, '$1');

/** Text with words broken across lines (a PDF's "regu- lation") joined back up. (research watch) */
export const dehyphenate = (s) => String(s).replace(/(\p{L})- (\p{L})/gu, '$1$2');

/** Whitespace collapsed, for reading (not lowercased: quotes are copied from this). */
export const tidy = (s) => String(s).replace(/\s+/g, ' ').replace(/ ([.,;:!?)])/g, '$1').trim();

export const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; } };

// ── robots.txt and Content-Signal ──────────────────────────────────────────────
// The parser and the decision are the research watch's (research-watch/lib.mjs): the group naming this agent, else
// "*"; the longest matching Allow/Disallow wins (with * and $); a Content-Signal of ai-input=no closes the site.
export function parseRobots(txt) {
  const groups = [], signals = [];
  let cur = null, lastWasAgent = false;
  for (const raw of String(txt).split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const m = line.match(/^([a-z-]+)\s*:\s*(.*)$/i);
    if (!m) continue;
    const key = m[1].toLowerCase(), val = m[2].trim();
    if (key === 'user-agent') {
      if (!lastWasAgent) { cur = { agents: [], rules: [] }; groups.push(cur); }
      cur.agents.push(val.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (key === 'content-signal') signals.push(val);
    else if (cur && (key === 'allow' || key === 'disallow')) cur.rules.push({ allow: key === 'allow', path: val });
  }
  return { groups, signals };
}

export function robotsDecision({ groups, signals }, url) {
  const u = new URL(url);
  if (signals.some((s) => /\bai-input\s*=\s*no\b/i.test(s))) return { ok: false, why: 'Content-Signal ai-input=no' };
  const group = groups.find((g) => g.agents.includes(AGENT)) || groups.find((g) => g.agents.includes('*'));
  if (!group) return { ok: true, why: '' };
  const path = u.pathname + u.search;
  let best = null;
  for (const rule of group.rules) {
    if (!rule.path) continue;
    const anchored = rule.path.endsWith('$');
    const body = anchored ? rule.path.slice(0, -1) : rule.path;
    const re = new RegExp('^' + body.replace(/[.+?^{}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + (anchored ? '$' : ''));
    if (re.test(path) && (!best || rule.path.length > best.path.length || (rule.path.length === best.path.length && rule.allow))) best = rule;
  }
  return best && !best.allow ? { ok: false, why: `robots.txt disallows ${best.path}` } : { ok: true, why: '' };
}

/**
 * Whether robots.txt lets this agent read a URL, its site's file read once per run (`cache`). RFC 9309, as autonomist
 * reads it (worker/journal-core.js canRead): a missing robots.txt (4xx) allows; a server error, a rate limit (429) or
 * no answer closes.
 */
export async function canRead(url, { fetch: f = fetch, robots = new Map() } = {}) {
  const { origin } = new URL(url);
  if (!robots.has(origin)) {
    let parsed;
    try {
      const r = await f(`${origin}/robots.txt`, { headers: { 'user-agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(20000) });
      if (r.ok) parsed = parseRobots(await r.text());
      else if (r.status >= 400 && r.status < 500 && r.status !== 429) parsed = parseRobots('');
      else parsed = { closed: `robots.txt answered ${r.status}` };
    } catch { parsed = { closed: 'robots.txt did not answer' }; }
    robots.set(origin, parsed);
  }
  const p = robots.get(origin);
  return p.closed ? { ok: false, why: p.closed } : robotsDecision(p, url);
}

export class Closed extends Error {
  constructor(why, chain) { super(why); this.chain = chain; }
}

/**
 * Fetches a URL, following redirects by hand so that robots.txt and Content-Signal are checked on every hop before
 * it's requested (autonomist, worker/journal-core.js fetchReadable). Returns { res, url, chain }; throws Closed with
 * the reason when any hop is closed, and an Error for anything else.
 */
export async function fetchReadable(url, { fetch: f = fetch, robots = new Map(), accept = 'text/html,application/xhtml+xml,*/*;q=0.8', hops = 6, timeout = 45000 } = {}) {
  let at = url;
  const chain = [];
  for (let i = 0; i <= hops; i++) {
    if (!/^https?:\/\//i.test(at)) throw new Closed(`not a web address: ${at}`, chain);
    chain.push(at);
    const can = await canRead(at, { fetch: f, robots });
    if (!can.ok) throw new Closed(`closed to ${AGENT} at ${at} (${can.why})`, chain);
    const res = await f(at, { headers: { 'user-agent': UA, accept }, redirect: 'manual', signal: AbortSignal.timeout(timeout) });
    const loc = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (!loc) return { res, url: at, chain };
    try { await res.body?.cancel(); } catch {}
    at = new URL(loc, at).toString();
  }
  throw new Error('too many redirects');
}

/** A response's body, read from its stream only up to `max` bytes; the rest is never downloaded. (autonomist feeds.js readCapped) */
export async function readCapped(res, max = 8_000_000) {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
    n += value.length;
    if (n >= max) { try { await reader.cancel(); } catch {} break; }
  }
  return Buffer.concat(chunks).subarray(0, max);
}

/** Bytes as text in the charset the page declares (header, else a <meta charset>), UTF-8 otherwise. (autonomist pageText) */
export function decodeBody(buf, contentType = '') {
  const head = new TextDecoder('windows-1252').decode(buf.subarray(0, 4096));
  const declared = (contentType.match(/charset=["']?([\w.:-]+)/i) || head.match(/<meta[^>]+charset=["']?([\w.:-]+)/i) || head.match(/<\?xml[^>]+encoding=["']([\w.:-]+)/i) || [])[1] || 'utf-8';
  let dec;
  try { dec = new TextDecoder(declared.toLowerCase()); } catch { dec = new TextDecoder('utf-8'); }
  return dec.decode(buf);
}

export const isPdf = (type, buf) => /pdf/i.test(type || '') || buf.subarray(0, 5).toString('latin1') === '%PDF-';
export const isXml = (type, text) => /(rss|atom|rdf|\/xml|\+xml)/i.test(type || '') && !/html/i.test(type || '') || /^\s*(<\?xml[^>]*>\s*)?<(rss|feed|rdf:RDF)[\s>]/i.test(String(text).slice(0, 2000));

/** A feed's text two ways: its XML read as text, and the HTML its items carry (often escaped) read as text again. */
export function feedTexts(xml) {
  const unwrapped = String(xml).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, c) => esc(c));
  const once = htmlToText(unwrapped);
  return [once, htmlToText(once)];
}

// ── Feeds ──────────────────────────────────────────────────────────────────────
// A small reader for RSS 2.0, Atom and RDF, scanned with indexOf so a malformed feed costs time in proportion to its
// length (autonomist's feeds.js does the same, more thoroughly).
export const COMMON_FEED_PATHS = ['/feed/', '/rss.xml', '/atom.xml', '/feed.xml', '/index.xml', '/rss'];   // autonomist feeds.js
const lowerAscii = (s) => s.replace(/[A-Z]+/g, (m) => m.toLowerCase());

/** The first element named one of `names` in `s`: { attrs, inner, end } or null. */
function firstElement(s, names, low = lowerAscii(s), from = 0) {
  let best = null;
  for (const name of names) {
    let i = from;
    while ((i = low.indexOf(`<${name}`, i)) >= 0) {
      const after = s[i + name.length + 1];
      if (after && !/[\s/>]/.test(after)) { i += name.length + 1; continue; }
      const gt = s.indexOf('>', i);
      if (gt < 0) break;
      const attrs = s.slice(i + name.length + 1, gt);
      if (attrs.endsWith('/')) { if (!best || i < best.at) best = { at: i, attrs: attrs.slice(0, -1), inner: '', end: gt + 1 }; break; }
      const close = low.indexOf(`</${name}>`, gt);
      if (close < 0) break;
      if (!best || i < best.at) best = { at: i, attrs, inner: s.slice(gt + 1, close), end: close + name.length + 3 };
      break;
    }
  }
  return best;
}

/** Every element named `name` (not nested in each other), in order. */
function allElements(s, name, low = lowerAscii(s)) {
  const out = [];
  let from = 0;
  for (;;) {
    const e = firstElement(s, [name], low, from);
    if (!e) break;
    out.push(e);
    from = e.end;
  }
  return out;
}

const attr = (attrs, name) => (String(attrs).match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i')) || []).slice(1).find((x) => x !== undefined);
const unCdata = (s) => String(s).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, c) => esc(c));
const plainOf = (inner) => tidy(htmlToText(htmlToText(unCdata(inner))));
const absolute = (u, base) => { try { return new URL(decodeEntities(String(u).trim()), base || undefined).toString(); } catch { return ''; } };
// An item's date fields, publication first; <updated> only when there's nothing else.
const FEED_DATES = ['published', 'pubdate', 'dc:date', 'prism:publicationdate', 'prism:coverdate', 'issued', 'updated'];

/** { title, items: [{ title, link, date (YYYY-MM-DD: when published, or ''), summary }] }, or throws if it isn't a feed. */
export function parseFeed(xml, base = '') {
  const s = String(xml);
  const low = lowerAscii(s);
  if (!/<(rss|feed|rdf:rdf)[\s>]/.test(low)) throw new Error('not an RSS, Atom or RDF feed');
  const atom = /<feed[\s>]/.test(low) && !/<rss[\s>]/.test(low);
  const blocks = allElements(s, atom ? 'entry' : 'item', low).slice(0, 1000);
  const firstAt = blocks.length ? blocks[0].at : s.length;
  const head = s.slice(0, firstAt);
  const t = firstElement(head, ['title']);
  const items = blocks.map((b) => {
    const inner = b.inner, il = lowerAscii(inner);
    let link = '';
    if (atom) {
      const links = [];
      let from = 0, e;
      while ((e = firstElement(inner, ['link'], il, from))) { links.push(e); from = e.end; }
      const alt = links.find((l) => !attr(l.attrs, 'rel') || attr(l.attrs, 'rel') === 'alternate') || links[0];
      link = alt ? absolute(attr(alt.attrs, 'href') || alt.inner, base) : '';
    } else {
      const l = firstElement(inner, ['link'], il);
      link = l ? absolute(plainOf(l.inner) || attr(l.attrs, 'href') || '', base) : '';
      if (!link) link = absolute(attr(b.attrs, 'rdf:about') || '', base);
    }
    // the publication date, chosen by name and not by where it sits: Atom feeds (OJS journals among them) put <updated>
    // before <published>, and an item's window counts from when it was published, not last edited
    const d = FEED_DATES.map((n) => firstElement(inner, [n], il)).find((e) => e && Number.isFinite(Date.parse(plainOf(e.inner))));
    const parsed = d ? Date.parse(plainOf(d.inner)) : NaN;
    // the longest of the fields an abstract may be in (Wiley's feed gives only the journal's name in <description>,
    // and the abstract in <dc:description> and <content:encoded>)
    const summary = ['description', 'dc:description', 'summary', 'content:encoded', 'content']
      .map((n) => firstElement(inner, [n], il)).filter(Boolean).map((e) => plainOf(e.inner))
      .reduce((a, b) => (b.length > a.length ? b : a), '');
    const title = firstElement(inner, ['title'], il);
    return { title: title ? plainOf(title.inner) : '', link, date: Number.isFinite(parsed) ? new Date(parsed).toISOString().slice(0, 10) : '', summary };
  });
  return { title: t ? plainOf(t.inner) : '', items };
}

/** The feeds a page offers, the way a reader's app finds them: <link rel="alternate" type="…rss/atom/rdf…"> */
export function feedLinks(html, base) {
  const out = [];
  for (const m of String(html).matchAll(/<link\b[^>]*>/gi)) {
    const tag = m[0];
    if (!/\brel\s*=\s*["']?[^"'>]*\balternate\b/i.test(tag)) continue;
    if (!/\btype\s*=\s*["']?application\/(rss|atom|rdf)\+xml/i.test(tag)) continue;
    const href = attr(tag.replace(/^<link|\/?>$/gi, ''), 'href');
    const u = href && absolute(href, base);
    if (u && !out.includes(u) && !/comments\/feed|\/comments\b/i.test(u)) out.push(u);
  }
  return out;
}

/** The absolute http(s) links an HTML page carries. */
export function pageLinks(html, base) {
  const out = new Set();
  for (const m of String(html).matchAll(/<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const u = absolute(m[1] ?? m[2], base);
    if (/^https?:\/\//i.test(u)) out.add(u.replace(/#.*$/, ''));
  }
  return [...out];
}

// Links that point at no publisher of research, and the look of a research link (autonomist, wire-sources.js).
const NOT_PUBLISHERS = /(^|\.)(bsky\.app|bsky\.social|twitter\.com|x\.com|facebook\.com|instagram\.com|linkedin\.com|youtube\.com|youtu\.be|tiktok\.com|threads\.net|mastodon\.social|reddit\.com|wikipedia\.org|wikimedia\.org|google\.com|goo\.gl|bit\.ly|t\.co|doi\.org|dx\.doi\.org|orcid\.org|creativecommons\.org|archive\.org|github\.com|amazon\.com|apple\.com|spotify\.com|substack\.com|eventbrite\.com|zoom\.us|mailchimp\.com|list-manage\.com|jason-edelman\.org)$/i;
const RESEARCH_PATH = /\/(doi|articles?|journals?|papers?|working-?papers?|wp|research|publications?|reports?|briefs?|notes?|stud(y|ies)|data|analysis|economics?)(\/|$|-|\.)/i;
const RESEARCH_HOST = /\.(edu|ac\.[a-z]{2}|gov|int)$|(^|\.)(nber\.org|ssrn\.com|repec\.org|oecd\.org|imf\.org|worldbank\.org|bis\.org|federalreserve\.gov)$/i;
export function researchLink(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  if (!/^https?:$/.test(u.protocol) || NOT_PUBLISHERS.test(host) || /\.pdf($|\?)/i.test(u.pathname)) return false;
  return /\b10\.\d{4,9}\//.test(u.pathname) || RESEARCH_PATH.test(u.pathname) || RESEARCH_HOST.test(host);
}

// ── Dates ──────────────────────────────────────────────────────────────────────
/** The ISO 8601 week a date falls in, as "YYYY-Www" (weeks run Monday to Sunday). (research watch) */
export function isoWeek(dateStr) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const week = Math.ceil(((d - Date.UTC(d.getUTCFullYear(), 0, 1)) / 864e5 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

export const longDate = (iso) => new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });

// ── Issues ─────────────────────────────────────────────────────────────────────
/**
 * Front matter in a small, strict subset of YAML (so it stays valid YAML for any reader):
 *   key: value                 a plain value, or a "double-quoted" one (JSON string rules)
 *   key: [a, b]                a short list of plain values; key: [] is an empty list
 *   key:                       a list of maps, each written
 *     - name: value
 *       name: value
 * Returns { meta, body, problems }.
 */
export function parseFrontMatter(src) {
  const text = String(src).replace(/\r\n/g, '\n');
  const m = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return { meta: {}, body: text, problems: ['no front matter: the file must start with a --- block'] };
  const meta = {}, problems = [];
  let list = null, cur = null;
  const scalar = (raw, n) => {
    const s = raw.trim();
    if (s.startsWith('"')) {
      try { return JSON.parse(s); } catch { problems.push(`front matter line ${n}: a double-quoted value must be one valid JSON string`); return ''; }
    }
    if (s.startsWith('[')) {
      if (!s.endsWith(']')) { problems.push(`front matter line ${n}: a list must close with ]`); return []; }
      return s.slice(1, -1).split(',').map((x) => x.trim()).filter(Boolean).map((x) => scalar(x, n));
    }
    if (/^['{&*!|>%@`]/.test(s) || /:\s|\s#/.test(s) || /:$/.test(s)) problems.push(`front matter line ${n}: put this value in double quotes: ${s}`);
    return s;
  };
  for (const [i, line] of m[1].split('\n').entries()) {
    const n = i + 2;
    if (!line.trim() || /^\s*#/.test(line)) continue;
    let k;
    if ((k = line.match(/^([a-z_]+):(?:\s+(.*))?$/))) {
      const [, key, rest] = k;
      if (key in meta) problems.push(`front matter line ${n}: ${key} is given twice`);
      if (rest === undefined || rest.trim() === '') { meta[key] = []; list = meta[key]; }
      else { meta[key] = scalar(rest, n); list = null; }
      cur = null;
      continue;
    }
    if (list && (k = line.match(/^ {2}- ([a-z_]+):(?:\s+(.*))?$/))) { cur = {}; list.push(cur); cur[k[1]] = scalar(k[2] ?? '', n); continue; }
    if (cur && (k = line.match(/^ {4}([a-z_]+):(?:\s+(.*))?$/))) {
      if (k[1] in cur) problems.push(`front matter line ${n}: ${k[1]} is given twice in one entry`);
      cur[k[1]] = scalar(k[2] ?? '', n);
      continue;
    }
    problems.push(`front matter line ${n} isn't in the format ROUTINE.md gives: ${line.trim()}`);
  }
  return { meta, body: text.slice(m[0].length), problems };
}

/** The body as blocks: { type: 'h2'|'h3'|'p'|'ul'|'quote', text | items, line }. */
export function blocks(body) {
  const out = [];
  let para = null, list = null, quote = null;
  const flush = () => {
    if (para) out.push(para);
    if (list) out.push(list);
    if (quote) out.push(quote);
    para = list = quote = null;
  };
  for (const [i, line] of String(body).split('\n').entries()) {
    let m;
    if (!line.trim()) { flush(); continue; }
    if ((m = line.match(/^(#{1,6})\s+(.*)$/))) { flush(); out.push({ type: m[1].length === 2 ? 'h2' : m[1].length === 3 ? 'h3' : `h${m[1].length}`, text: m[2].trim(), line: i + 1 }); continue; }
    if ((m = line.match(/^\s*[-*]\s+(.*)$/))) { if (para || quote) flush(); list = list || { type: 'ul', items: [], line: i + 1 }; list.items.push(m[1].trim()); continue; }
    if ((m = line.match(/^>\s?(.*)$/))) { if (para || list) flush(); quote = quote || { type: 'quote', text: '', line: i + 1 }; quote.text += (quote.text ? ' ' : '') + m[1].trim(); continue; }
    if (list && /^\s{2,}\S/.test(line)) { list.items[list.items.length - 1] += ' ' + line.trim(); continue; }
    if (list || quote) flush();
    para = para || { type: 'p', text: '', line: i + 1 };
    para.text += (para.text ? ' ' : '') + line.trim();
  }
  flush();
  return out;
}

/** The units of running text (each paragraph, list item and quote block), each with the section it sits in. */
export function units(body) {
  const out = [];
  let section = '';
  for (const b of blocks(body)) {
    if (b.type === 'h2') { section = b.text; continue; }
    if (b.type === 'ul') for (const it of b.items) out.push({ type: 'li', text: it, section, line: b.line });
    else if (b.type === 'p' || b.type === 'quote') out.push({ type: b.type, text: b.text, section, line: b.line });
    else out.push({ type: b.type, text: b.text, section, line: b.line, heading: true });
  }
  return out;
}

export const LINK = /\[([^\]\n]+)\]\(([^)\s]+)\)/g;

/** Every curly-quoted passage in a text, with where it ends, without trailing punctuation. (autonomist extractQuotes, with positions) */
export function quotesIn(text) {
  return [...String(text).matchAll(/“([^“”]+)”/g)].map((m) => ({ quote: m[1].replace(/[.,;:]+$/, '').trim(), at: m.index, end: m.index + m[0].length })).filter((q) => q.quote);
}

/**
 * Figures in a text: anything with two or more digits, and a single digit next to a currency sign, "%" or a
 * magnitude word ("$9 billion", "4 percent"). Other single digits are everywhere and prove nothing. (autonomist)
 */
export function extractNumbers(text) {
  const t = String(text).normalize('NFKC');
  const out = [...t.matchAll(/\d[\d,.]*\d/g)].map((m) => m[0].replace(/[.,]+$/, ''));
  for (const m of t.matchAll(/(?:[$€£¥]\s?(\d)(?!\d|[.,]\d))|(?:(?<![\d.,])(\d)(?=\s?(?:%|percent\b|per cent\b|million\b|billion\b|trillion\b|thousand\b)))/gi)) out.push(m[1] || m[2]);
  return [...new Set(out)];
}

const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Whether a figure appears in a normalized text as a whole number, with or without thousands separators. (autonomist) */
export function numberIn(num, normText) {
  const bare = num.replace(/,/g, '');
  const withCommas = bare.replace(/^(\d+)(\.\d+)?$/, (_, i, f = '') => i.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + f);
  return [...new Set([num, bare, withCommas])].some((v) => new RegExp(`(?<![\\d.,])${reEsc(v)}(?![\\d]|[.,]\\d)`).test(normText));
}

const MONTH = '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';
/**
 * The figures a body states, which must each appear in a source: link addresses, dates and week numbers left out.
 * Dates are ISO dates (2026-12-15), ISO weeks (2026-W51, W51), a day beside a month's name (December 15, 15 December)
 * and years (four digits from 1800 to 2099, alone or before "s").
 */
export function bodyFigures(body) {
  const t = String(body)
    .replace(/\]\([^)\s]*\)/g, ']')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\b\d{4}-W\d{2}\b/g, ' ')
    .replace(/\bW\d{1,2}\b/g, ' ')
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ')
    .replace(new RegExp(`\\b${MONTH}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?\\b`, 'g'), ' ')
    .replace(new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH}\\b`, 'g'), ' ');
  return extractNumbers(t).filter((n) => !/^(18\d\d|19\d\d|20\d\d)$/.test(n));
}

// ── The repo's data ────────────────────────────────────────────────────────────
export const readJSON = (p, fallback) => (existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : fallback);
export const loadSources = (root = ROOT) => readJSON(join(root, 'wire/sources.json'), { subjects: [], sources: [] });
export const loadFormat = (root = ROOT) => readJSON(join(root, 'wire/issue.json'), { sections: [] });
export const WEEK_FILE = /^(\d{4}-W\d{2})\.md$/;
export function issueFiles(root = ROOT) {
  const dir = join(root, 'issues');
  return existsSync(dir) ? readdirSync(dir).filter((f) => WEEK_FILE.test(f)).sort().map((f) => join(dir, f)) : [];
}

/** The links a body may carry, beyond its own items. */
export const ALLOWED_PREFIXES = [
  'https://power-explained.jason-edelman.org/',
  'https://jedelman.github.io/commons-wire/',
  'https://github.com/jedelman/commons-wire/',
];
export const allowedLink = (u, itemUrls) => itemUrls.includes(u) || ALLOWED_PREFIXES.some((p) => u === p.slice(0, -1) || u.startsWith(p));
export const SITE = 'https://jedelman.github.io/commons-wire/';

// ── citations: the works an item cites, read through OpenAlex (https://docs.openalex.org/), an open index of research
// whose robots.txt allows every agent. Its API gives a work's title, authors, references and, for many works, its
// abstract (as an inverted index: each word with its positions).

/** OpenAlex's API address for a work, from a DOI, a doi.org link, an arXiv abstract page or an OpenAlex id; or null. */
export function openAlexUrl(ref) {
  const r = String(ref || '').trim();
  let m;
  if ((m = r.match(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:)?(10\.\d{4,9}\/\S+)$/i))) return `https://api.openalex.org/works/doi:${m[1]}`;
  if ((m = r.match(/^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/(\d{4}\.\d{4,5})(?:v\d+)?(?:\.pdf)?\/?$/i))) return `https://api.openalex.org/works/doi:10.48550/arXiv.${m[1]}`;
  if ((m = r.match(/^(?:https?:\/\/(?:api\.)?openalex\.org\/(?:works\/)?)?(W\d+)$/i))) return `https://api.openalex.org/works/${m[1].toUpperCase()}`;
  if (/^https:\/\/api\.openalex\.org\/works\//.test(r)) return r;
  return null;
}
export const isOpenAlex = (url) => hostOf(url) === 'api.openalex.org';

/** An OpenAlex work as plain text: its title, then its abstract rebuilt from the inverted index ('' if neither). */
export function openAlexText(data) {
  const w = data && Array.isArray(data.results) ? data.results[0] : data;
  if (!w || typeof w !== 'object') return '';
  const words = [];
  for (const [word, at] of Object.entries(w.abstract_inverted_index || {})) {
    for (const p of Array.isArray(at) ? at : []) if (Number.isInteger(p) && p >= 0 && p < 50_000) words[p] = word;
  }
  const abstract = words.filter((x) => x !== undefined).join(' ');
  return [w.title || w.display_name || '', abstract].filter(Boolean).join('. ');
}
