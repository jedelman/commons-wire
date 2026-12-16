// A small fake web for the tests: no network. Each route is a body (200), or { status, body, headers }.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FIX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
export const fixture = (p) => readFileSync(join(FIX, p), 'utf8');
export const SECTIONS = ['What the research found', 'Content or routing?', 'The commune layer', "What we don't know", 'A question to carry'];

const html = (body) => ({ body, headers: { 'content-type': 'text/html; charset=utf-8' } });
const xml = (body) => ({ body, headers: { 'content-type': 'application/rss+xml' } });

export function web(extra = {}) {
  return {
    'https://research.example/robots.txt': 'User-agent: *\nAllow: /\n',
    'https://research.example/study': html(fixture('web/study.html')),
    'https://journal.example/robots.txt': 'User-agent: *\nDisallow: /private/\n\nUser-agent: commons-wire\nDisallow: /closed-to-us/\n',
    'https://journal.example/feed.xml': xml(fixture('web/feed.xml')),
    'https://journal.example/articles/7': { status: 403, body: 'Forbidden' },
    'https://journal.example/private/page': html('<p>private</p>'),
    'https://brief.example/robots.txt': { status: 404, body: 'not here' },
    'https://brief.example/brief': html(fixture('web/brief.html')),
    'https://brief.example/feed.xml': xml(fixture('web/feed.xml')),
    'https://closed.example/robots.txt': 'User-agent: *\nContent-Signal: search=yes, ai-input=no\nAllow: /\n',
    'https://closed.example/page': html('<p>closed</p>'),
    'https://down.example/robots.txt': { status: 503, body: 'busy' },
    'https://down.example/page': html('<p>down</p>'),
    'https://moved.example/robots.txt': '',
    'https://moved.example/old': { status: 301, body: '', headers: { location: 'https://journal.example/closed-to-us/page' } },
    'https://journal.example/closed-to-us/page': html('<p>closed to commons-wire</p>'),
    'https://moved.example/fine': { status: 302, body: '', headers: { location: '/new' } },
    'https://moved.example/new': html('<p>new home</p>'),
    ...extra,
  };
}

/** A fetch over `routes`; `calls` records every URL asked for. An unknown URL answers 404. */
export function fakeFetch(routes = web()) {
  const calls = [];
  const f = async (url) => {
    calls.push(String(url));
    let r = routes[String(url)];
    if (r === undefined) r = { status: 404, body: 'Not found' };
    if (typeof r === 'string') r = { body: r };
    if (r.throws) throw new Error(r.throws);
    return new Response(r.body ?? '', { status: r.status ?? 200, headers: r.headers ?? { 'content-type': 'text/plain' } });
  };
  f.calls = calls;
  return f;
}

// ── Workers KV, in memory (autonomist's test/helpers.mjs, memoryKV and strictKV) ──────────────────────────────────

/** A tiny in-memory stand-in for Workers KV. */
export function memoryKV() {
  const m = new Map();
  return {
    m,
    async get(k, type) { const e = m.get(k); if (!e) return null; return type === 'json' ? JSON.parse(e.v) : e.v; },
    async put(k, v, opts = {}) { m.set(k, { v: String(v), metadata: opts.metadata, ttl: opts.expirationTtl }); },
    async delete(k) { m.delete(k); },
    async list({ prefix = '' } = {}) { return { keys: [...m].filter(([k]) => k.startsWith(prefix)).map(([name, e]) => ({ name, metadata: e.metadata })), list_complete: true }; },
  };
}

/**
 * KV that holds to Workers KV's limit of one write a second per key: a second write (or delete) to a key throws, as
 * Cloudflare's does ("KV PUT failed: 429"). Time moves only when `clock.t` does (a test's sleep advances it), so any
 * key written twice in one request or run fails the test.
 */
export function strictKV(clock = { t: 0 }) {
  const kv = memoryKV();
  const last = new Map();
  const guard = (k) => {
    if (last.has(k) && clock.t - last.get(k) < 1000) throw new Error(`KV PUT failed: 429 Too Many Requests (${k})`);
    last.set(k, clock.t);
  };
  return { ...kv, m: kv.m, clock, async put(k, v, o) { guard(k); return kv.put(k, v, o); }, async delete(k) { guard(k); return kv.delete(k); } };
}
