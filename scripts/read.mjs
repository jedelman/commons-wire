#!/usr/bin/env node
// Reading for the weekly routine, always as commons-wire and only where robots.txt and Content-Signal allow it on every
// redirect hop (the same fetch as verify.mjs --can). Nothing here writes to the repo.
//
//   node scripts/read.mjs --feed <feed-url> [--since YYYY-MM-DD]   a feed's items: date, title, link, abstract
//   node scripts/read.mjs --text <url>                             a page's text (or a feed's, or a PDF's), to quote from
//   node scripts/read.mjs --links <url>                            the links a page carries; research-looking ones marked *
//   node scripts/read.mjs --work <doi|arXiv page|title words>      a cited work in OpenAlex: title, authors, year, DOI,
//                                                                  the text_url to check it at, and its abstract
//   node scripts/read.mjs --refs <doi|arXiv page>                  the works an item cites, from OpenAlex: year, title, DOI
//   node scripts/read.mjs --discover <url>...                      a site's feed, found the way a reader's app finds one,
//                                                                  and whether it qualifies as a proposal
//
// --discover follows autonomist's discoverFeed (jedelman/autonomist, worker/bot/wire-sources.js): the feeds the page an
// item linked offers (<link rel="alternate">), then the site's home page's, then a few common paths; https only; a
// feed qualifies if it parses, has three or more items, and its newest is under 90 days old.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Closed, fetchReadable, readCapped, decodeBody, isPdf, isXml, htmlToText, tidy, parseFeed, feedLinks, pageLinks, researchLink, hostOf, COMMON_FEED_PATHS, openAlexUrl, openAlexText } from './lib.mjs';

const FEED_ACCEPT = 'application/rss+xml, application/atom+xml, application/rdf+xml;q=0.9, application/xml;q=0.8, text/xml;q=0.8, */*;q=0.1';
const FRESH_DAYS = 90, MIN_ITEMS = 3;

async function get(url, { robots, accept, max = 8_000_000 }) {
  const { res, url: final } = await fetchReadable(url, { robots, accept });
  if (!res.ok) { try { await res.body?.cancel(); } catch {} throw new Error(`HTTP ${res.status}`); }
  const type = res.headers.get('content-type') || '';
  const buf = await readCapped(res, max);
  return { final, type, buf };
}

/** A feed read and checked: { feed, title, items, newest, sample } or { feed, why } when it doesn't qualify. */
export async function checkFeed(feed, { robots = new Map(), now = Date.now() } = {}) {
  if (!/^https:\/\//.test(feed)) return { feed, why: 'not an https address' };
  try {
    const { buf, type } = await get(feed, { robots, accept: FEED_ACCEPT, max: 6_000_000 });
    const text = decodeBody(buf, type);
    const fd = parseFeed(text, feed);
    const dates = fd.items.map((i) => Date.parse(i.date)).filter(Number.isFinite);
    const newest = dates.length ? Math.max(...dates) : 0;
    if (fd.items.length < MIN_ITEMS) return { feed, why: `${fd.items.length} item${fd.items.length === 1 ? '' : 's'}; it needs ${MIN_ITEMS}` };
    if (!newest) return { feed, why: 'its items carry no dates' };
    if (now - newest > FRESH_DAYS * 864e5) return { feed, why: `its newest item is from ${new Date(newest).toISOString().slice(0, 10)}, over ${FRESH_DAYS} days old` };
    return { feed, title: fd.title, items: fd.items.length, newest: new Date(newest).toISOString().slice(0, 10), sample: fd.items.slice(0, 5).map((i) => i.title) };
  } catch (e) {
    return { feed, why: e instanceof Closed ? e.message : `didn't read as a feed (${e.message})` };
  }
}

/** The feed for the site a link points to, found as a reader's app finds one. Returns { found, tried }. */
export async function discover(ref, { robots = new Map(), now = Date.now() } = {}) {
  const tried = [];
  let origin;
  try { origin = `https://${new URL(ref).host}`; } catch { return { found: null, tried: [{ feed: ref, why: 'not a web address' }] }; }
  const offered = async (url) => {
    try {
      const { buf, type, final } = await get(url, { robots, accept: 'text/html' });
      return /html/i.test(type) ? feedLinks(decodeBody(buf, type), final) : [];
    } catch (e) { tried.push({ feed: url, why: `page not read (${e.message})` }); return []; }
  };
  const seen = new Set();
  const attempt = async (feed) => {
    if (seen.has(feed) || seen.size >= 8) return null;
    seen.add(feed);
    const r = await checkFeed(feed, { robots, now });
    if (r.why) { tried.push(r); return null; }
    return r;
  };
  for (const page of [ref, `${origin}/`]) {
    for (const feed of (await offered(page)).slice(0, 3)) {
      const ok = await attempt(feed);
      if (ok) return { found: ok, tried };
    }
  }
  for (const path of COMMON_FEED_PATHS) {
    const ok = await attempt(`${origin}${path}`);
    if (ok) return { found: ok, tried };
  }
  return { found: null, tried };
}

async function main(args) {
  const robots = new Map();
  const flag = (f) => (args.includes(f) ? args[args.indexOf(f) + 1] : null);
  try {
    if (flag('--feed')) {
      const since = flag('--since');
      const { buf, type, final } = await get(flag('--feed'), { robots, accept: FEED_ACCEPT, max: 6_000_000 });
      const fd = parseFeed(decodeBody(buf, type), final);
      const items = fd.items.filter((i) => !since || (i.date && i.date >= since));
      console.log(`${fd.title || final}: ${fd.items.length} items${since ? `, ${items.length} dated ${since} or later` : ''}\n`);
      for (const i of items) console.log(`${i.date || 'no date'}  ${i.title}\n  ${i.link}\n  ${i.summary.slice(0, 600)}${i.summary.length > 600 ? '…' : ''}\n`);
      return 0;
    }
    if (flag('--text')) {
      const url = flag('--text');
      const { buf, type, final } = await get(url, { robots, accept: '*/*', max: 30_000_000 });
      if (final !== url) console.log(`(read at ${final})\n`);
      if (isPdf(type, buf)) {
        const dir = mkdtempSync(join(tmpdir(), 'wire-read-'));
        try {
          writeFileSync(join(dir, 'a.pdf'), buf);
          const text = execFileSync('pdftotext', ['-enc', 'UTF-8', '-layout', join(dir, 'a.pdf'), '-'], { maxBuffer: 256 * 1024 * 1024 }).toString();
          if (!text.trim()) { console.error('a PDF without extractable text: not usable'); return 1; }
          console.log(text);
        } finally { rmSync(dir, { recursive: true, force: true }); }
        return 0;
      }
      const text = decodeBody(buf, type);
      if (isXml(type, text)) {
        const fd = parseFeed(text, final);
        for (const i of fd.items) console.log(`${i.date}  ${i.title}\n  ${i.link}\n  ${i.summary}\n`);
        return 0;
      }
      // paragraphs kept apart, so a quote can be copied from one
      const body = text.replace(/<(script|style|noscript|template|svg|nav|header|footer|form)[\s\S]*?<\/\1>/gi, ' ');
      const paras = [...body.matchAll(/<(p|li|h[1-6]|blockquote|figcaption|td|th|dd|dt)[^>]*>([\s\S]*?)<\/\1>/gi)].map((m) => tidy(htmlToText(m[2]))).filter(Boolean);
      console.log(paras.length ? paras.join('\n\n') : tidy(htmlToText(text)));
      return 0;
    }
    if (flag('--links')) {
      const url = flag('--links');
      const { buf, type, final } = await get(url, { robots, accept: 'text/html' });
      const own = hostOf(final);
      for (const l of pageLinks(decodeBody(buf, type), final)) console.log(`${researchLink(l) ? '*' : ' '} ${hostOf(l) === own ? '(own site)'.padEnd(32) : hostOf(l).padEnd(32)} ${l}`);
      return 0;
    }
    if (flag('--work')) {
      const ref = args.slice(args.indexOf('--work') + 1).filter((a) => !a.startsWith('--')).join(' ');
      const api = openAlexUrl(ref);
      const url = api || `https://api.openalex.org/works?search=${encodeURIComponent(ref)}&per_page=5`;
      const { buf, type } = await get(url, { robots, accept: 'application/json' });
      const data = JSON.parse(decodeBody(buf, type));
      const works = Array.isArray(data.results) ? data.results : [data];
      if (!works.length || !works[0]?.id) { console.log(`NONE   OpenAlex has no work for: ${ref}`); return 1; }
      if (!api) console.log(`OpenAlex's ${works.length} best matches for "${ref}" (check the title and authors; it is a search):\n`);
      for (const w of works) {
        const authors = (w.authorships || []).map((a) => a.author?.display_name).filter(Boolean);
        const id = String(w.id || '').split('/').pop();
        const text = openAlexText(w);
        const title = w.title || w.display_name || '';
        console.log(`${w.publication_year || '----'}  ${title}\n  ${authors.slice(0, 8).join(', ')}${authors.length > 8 ? ', et al.' : ''}`);
        console.log(`  url: ${w.doi || w.primary_location?.landing_page_url || w.id}\n  text_url: ${w.doi ? openAlexUrl(w.doi) : `https://api.openalex.org/works/${id}`}`);
        console.log(text.length > title.length + 2 ? `  abstract: ${text.slice(title.length + 2)}\n` : '  abstract: none in OpenAlex; read the work itself, if --can allows it\n');
      }
      return 0;
    }
    if (flag('--refs')) {
      const api = openAlexUrl(flag('--refs'));
      if (!api) { console.error('--refs takes a DOI, a doi.org link, an arXiv abstract page or an OpenAlex id'); return 2; }
      const { buf, type } = await get(`${api}${api.includes('?') ? '&' : '?'}select=id,title,referenced_works`, { robots, accept: 'application/json' });
      const w = JSON.parse(decodeBody(buf, type));
      const ids = (w.referenced_works || []).map((u) => String(u).split('/').pop()).filter((x) => /^W\d+$/.test(x));
      console.log(`${w.title || api}: ${ids.length} references in OpenAlex${ids.length ? '' : ' (OpenAlex holds no reference list for it; read its own references, if --can allows)'}\n`);
      const rows = [];
      for (let i = 0; i < ids.length; i += 50) {
        const r = await get(`https://api.openalex.org/works?filter=openalex:${ids.slice(i, i + 50).join('|')}&per_page=50&select=id,title,publication_year,doi`, { robots, accept: 'application/json' });
        rows.push(...(JSON.parse(decodeBody(r.buf, r.type)).results || []));
      }
      rows.sort((a, b) => (b.publication_year || 0) - (a.publication_year || 0));
      for (const r of rows) console.log(`${r.publication_year || '----'}  ${r.title || '(untitled)'}\n  ${r.doi || r.id}`);
      return 0;
    }
    if (args.includes('--discover')) {
      const refs = args.slice(args.indexOf('--discover') + 1).filter((a) => !a.startsWith('--'));
      let none = 0;
      for (const ref of refs) {
        const { found, tried } = await discover(ref, { robots });
        if (found) console.log(`FEED   ${hostOf(ref)}: ${found.feed}\n       "${found.title}", ${found.items} items, newest ${found.newest}\n       ${found.sample.slice(0, 3).map((s) => `· ${s}`).join('\n       ')}`);
        else { none++; console.log(`NONE   ${hostOf(ref)}: no feed qualifies`); }
        for (const t of tried) console.log(`       tried ${t.feed}: ${t.why}`);
      }
      return none ? 1 : 0;
    }
  } catch (e) {
    console.error(e instanceof Closed ? `CLOSED ${e.message}` : `ERROR  ${e.name === 'TimeoutError' ? 'timed out' : e.message}`);
    return 1;
  }
  console.error('usage: node scripts/read.mjs --feed <url> [--since YYYY-MM-DD] | --text <url> | --links <url> | --work <doi|url|title> | --refs <doi|url> | --discover <url>...');
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) process.exit(await main(process.argv.slice(2)));
