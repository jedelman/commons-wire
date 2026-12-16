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

// ── The ledger's Durable Object, in memory ────────────────────────────────────────────────────────────────────────

/**
 * ctx.storage.kv as a SQLite-backed Durable Object has it: synchronous get, put, delete, and list in key order. Values
 * are copied in and out, as storage does.
 */
export function syncStorage(m = new Map()) {
  const copy = (v) => (v === undefined ? undefined : structuredClone(v));
  return {
    m,
    get: (k) => copy(m.get(k)),
    put: (k, v) => { m.set(k, copy(v)); },
    delete: (k) => m.delete(k),
    list: ({ prefix = '' } = {}) => new Map([...m].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => [k, copy(v)])),
  };
}

/**
 * A stand-in for the LEDGER binding: idFromName, get, and a stub whose methods are LedgerState's, called as RPC is. Each
 * call is asynchronous (it takes `latency` ms, both ways, so calls from requests in parallel interleave), its arguments
 * and result are copied, and the method itself runs whole: what a Durable Object promises for a method that doesn't
 * await. `names` records each idFromName.
 *
 * `racy: true` is the control: each call reads the storage, waits, and only then decides and writes, as a store
 * without a single writer (Workers KV) does. The tests in parallel must fail against it.
 *
 * The ledger's clock (the Durable Object's Date.now()) is the real one until `setTime(ms)` sets it.
 */
export function fakeLedger(LedgerState, LEDGER_METHODS, { latency = 1, racy = false } = {}) {
  const storage = syncStorage();
  let time = null;
  const clock = () => time ?? Date.now();
  const state = new LedgerState(storage, clock);
  const wait = () => new Promise((ok) => setTimeout(ok, latency));
  const run = async (name, args) => {
    if (!racy) return state[name](...args);
    const view = syncStorage(new Map([...storage.m].map(([k, v]) => [k, structuredClone(v)])));
    const writes = [];
    const put = view.put, del = view.delete;
    view.put = (k, v) => { writes.push([k, structuredClone(v)]); put(k, v); };
    view.delete = (k) => { writes.push([k, undefined]); return del(k); };
    await wait();
    const out = new LedgerState(view, clock)[name](...args);
    for (const [k, v] of writes) (v === undefined ? storage.m.delete(k) : storage.m.set(k, v));
    return out;
  };
  const stub = Object.fromEntries(LEDGER_METHODS.map((name) => [name, async (...args) => {
    await wait();
    const out = await run(name, structuredClone(args));
    await wait();
    return out === undefined ? undefined : structuredClone(out);
  }]));
  const names = [];
  return { idFromName: (n) => { names.push(n); return `id:${n}`; }, get: (id) => { assert(id === 'id:ledger'); return stub; }, names, storage, state, stub, setTime: (ms) => { time = ms; } };
}

function assert(ok) { if (!ok) throw new Error('the ledger is one instance, named "ledger"'); }
