// The email list (email/): sign-up, confirm and sending, through Resend. No network: Resend and the Pages site are
// fakes that record each call, and the ledger's Durable Object is LedgerState over in-memory storage, called the way
// RPC calls it (helpers.mjs, fakeLedger). Ported from autonomist's test/newsletter.test.mjs; the tests "in parallel"
// are the review's race2.mjs, burst.mjs and manifest.mjs, which sent twice (or sent too many, or sent an older issue)
// when the limits and the send record were in Workers KV.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeLedger, fixture } from './helpers.mjs';
import { subscribe, confirm, confirmationEmail, UNSUBSCRIBED } from '../email/signup.js';
import { sendLatest, readManifest, readSite, issueEmail, realDate, broadcastName, AUTO, NOTICE_MARK } from '../email/send.js';
import { UNSUBSCRIBE, noTags } from '../email/resend.js';
import { inboxOf, inboxMark, sha256hex, ready, signupOpen, scrub, seal, unseal, CSP } from '../email/lib.js';
import { LedgerState, LEDGER_METHODS, LEASE_MS, TAKE_MS, ledgerOf } from '../email/ledger.js';
import worker from '../email/worker.js';
import { loadIssue, issueEmail as renderEmail, issueText as renderText, manifest, NOTICE_MARK as RENDER_MARK } from '../scripts/render.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SITE = 'https://jedelman.github.io/commons-wire/';
const ledger = (o) => fakeLedger(LedgerState, LEDGER_METHODS, o);
const env = (extra = {}) => ({ LEDGER: ledger(), IP_SALT: 'salt', RESEND_API_KEY: 're_test', RESEND_SEGMENT_ID: 'seg-1', NEWSLETTER_FROM: 'Commons Wire <wire@example.org>', PUBLIC_ORIGIN: 'https://wire.test', ...extra });
const stored = (e) => [...e.LEDGER.storage.m];
const keys = (e, prefix = '') => stored(e).map(([k]) => k).filter((k) => k.startsWith(prefix));
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const NOW = Date.parse('2026-12-16T14:17:00Z');

/** console.log and console.error, caught while `fn` runs: { out, err }. */
async function quiet(fn) {
  const out = [], err = [];
  const [log, error] = [console.log, console.error];
  console.log = (l) => out.push(String(l));
  console.error = (l) => err.push(String(l));
  try { return { value: await fn(), out, err }; } finally { console.log = log; console.error = error; }
}

/**
 * A fake for every outside call: Resend answers by method and path (from `routes`), the Pages site from `site` (a map
 * of URL to a body, or { status, headers, body }). Every call is kept, Resend's in `calls` and the site's in `pages`.
 */
function fake(routes = {}, site = {}, { latency = 0 } = {}) {
  const calls = [], pages = [];
  const f = async (url, init = {}) => {
    if (latency) await sleep(latency);
    const u = new URL(String(url));
    if (u.hostname !== 'api.resend.com') {
      pages.push({ url: String(url), redirect: init.redirect });
      let r = site[String(url)];
      if (r === undefined) return new Response('Not found', { status: 404 });
      if (typeof r === 'string') r = { body: r };
      return new Response(r.body ?? '', { status: r.status ?? 200, headers: r.headers ?? {} });
    }
    const call = { method: init.method || 'GET', path: u.pathname, search: u.search, query: Object.fromEntries(u.searchParams), headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const key = `${call.method} ${call.path}`;
    const route = routes[key] ?? Object.entries(routes).find(([k]) => new RegExp(`^${k}$`).test(key))?.[1];
    if (route?.throws) throw new Error(route.throws);
    const [status, data] = typeof route === 'function' ? route(call) : route || [200, { id: 'x' }];
    return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
  };
  return { f, calls, pages, list: () => calls.map((c) => `${c.method} ${c.path}`) };
}

/**
 * Resend's broadcasts, kept as Resend keeps them: created as drafts, listed newest first a page at a time, deleted only
 * while a draft or scheduled, sent only while a draft (then "queued"). `existing` are broadcasts already there.
 */
function broadcasts(site, { existing = [], latency = 0, failCreate = null } = {}) {
  // Resend's own format for created_at
  const all = existing.map((b) => ({ segment_id: 'seg-1', created_at: '2026-12-16 10:00:00.000000+00', ...b }));
  let n = 0;
  const sends = [];
  const find = (c) => all.find((b) => b.id === decodeURIComponent(c.path.split('/')[2]));
  const r = fake({
    'GET /broadcasts': (c) => {
      const limit = Number(c.query.limit);
      if (!(limit >= 1 && limit <= 100)) return [422, { name: 'validation_error', message: 'limit is required' }];
      const newestFirst = [...all].reverse();
      const from = c.query.after ? newestFirst.findIndex((b) => b.id === c.query.after) + 1 : 0;
      const page = newestFirst.slice(from, from + limit);
      return [200, { object: 'list', has_more: from + limit < newestFirst.length, data: page.map(({ id, name, segment_id, audience_id, status, created_at }) => ({ id, name, segment_id, audience_id, status, created_at })) }];
    },
    'POST /broadcasts': (c) => {
      if (failCreate) return failCreate;
      const b = { id: `b-${++n}`, status: 'draft', created_at: '2026-12-16 14:17:00.000000+00', ...c.body };
      all.push(b);
      return [201, { id: b.id }];
    },
    'GET /broadcasts/[^/]+': (c) => { const b = find(c); return b ? [200, { object: 'broadcast', id: b.id, name: b.name, status: b.status }] : [404, { name: 'not_found' }]; },
    'DELETE /broadcasts/[^/]+': (c) => {
      const b = find(c);
      if (!b) return [404, { name: 'not_found' }];
      if (!['draft', 'scheduled'].includes(b.status)) return [422, { name: 'validation_error', message: 'only drafts can be deleted' }];
      all.splice(all.indexOf(b), 1);
      return [200, { object: 'broadcast', id: b.id, deleted: true }];
    },
    'POST /broadcasts/[^/]+/send': (c) => {
      const b = find(c);
      if (!b) return [404, { name: 'not_found' }];
      if (b.status !== 'draft') return [422, { name: 'validation_error', message: 'not a draft' }];
      b.status = 'queued';
      sends.push(b.id);
      return [200, { id: b.id }];
    },
  }, site, { latency });
  return { ...r, all, sends };
}

// ── Signing up ──────────────────────────────────────────────────────────────────────────────────────────────────────

test('sign-up: off without the ledger, the key, the segment, the sender or the salt; nothing is sent', async () => {
  const { f, calls } = fake();
  for (const missing of ['LEDGER', 'RESEND_API_KEY', 'RESEND_SEGMENT_ID', 'NEWSLETTER_FROM', 'IP_SALT']) {
    const e = env({ [missing]: missing === 'LEDGER' ? undefined : '' });
    const r = await subscribe({ env: e, body: { email: 'a@b.org' }, visitor: 'v', fetch: f });
    assert.equal(r.status, 503, missing);
    assert.equal(signupOpen(e), false);
  }
  assert.equal(ready(env({ IP_SALT: '' })), true, 'sending needs no salt');
  assert.equal(calls.length, 0);
});

test('sign-up: the honeypot and a bad address send nothing and keep nothing', async () => {
  const { f, calls } = fake();
  const e = env();
  assert.equal((await subscribe({ env: e, body: { email: 'a@b.org', website: 'spam' }, visitor: 'v', fetch: f })).status, 200);
  assert.equal((await subscribe({ env: e, body: { email: 'not an address' }, visitor: 'v', fetch: f })).status, 400);
  assert.equal((await subscribe({ env: e, body: null, visitor: 'v', fetch: f })).status, 400);
  assert.equal(calls.length, 0);
  assert.equal(stored(e).length, 0);
});

test('sign-up: one confirmation, the token only in the link’s fragment, the address kept sealed; asking again sends nothing and says the same', async () => {
  const { f, calls } = fake({ 'POST /emails': [200, { id: 'em-1' }] });
  const e = env();
  const r = await subscribe({ env: e, body: { email: ' A@B.org ' }, visitor: 'v', fetch: f, now: NOW });
  assert.equal(r.status, 200);
  assert.equal(calls.length, 1);
  const c = calls[0];
  assert.deepEqual(c.body.to, ['a@b.org']);
  assert.equal(c.body.from, 'Commons Wire <wire@example.org>');
  assert.equal(c.headers.Authorization, 'Bearer re_test');
  assert.ok(c.headers['User-Agent']);
  // one idempotency key per inbox per UTC day (and per attempt: a new one only after a refusal): Resend itself won't
  // send that inbox a second one today
  assert.equal(c.headers['Idempotency-Key'], `confirm/${await inboxMark(e, 'a@b.org')}/2026-12-16/1`);
  assert.ok(c.body.subject.includes('Commons Wire'));
  const t = c.body.text.match(/https:\/\/wire\.test\/confirm\/#t=([A-Za-z0-9_-]{43})/)[1];
  assert.ok(c.body.html.includes(`https://wire.test/confirm/#t=${t}`));
  // kept under a hash of the token, never the token; the address nowhere in the clear
  const p = e.LEDGER.storage.get(`pending:${await sha256hex(t)}`);
  assert.equal(p.expires, NOW + 2 * 86400_000, 'two days');
  assert.equal(await unseal(t, p.sealed), 'a@b.org');
  const all = JSON.stringify(stored(e));
  assert.ok(!all.includes('a@b.org') && !all.includes(t), all);
  const again = await subscribe({ env: e, body: { email: 'a@b.org' }, visitor: 'w', fetch: f, now: NOW });
  assert.deepEqual(again, r);
  assert.equal(calls.length, 1);
});

test('the pending address: AES-GCM under a key derived from the token, a fresh IV each time; another token opens nothing', async () => {
  const t = 'A'.repeat(43);
  const one = await seal(t, 'a@b.org');
  const two = await seal(t, 'a@b.org');
  assert.notEqual(one.iv, two.iv);
  assert.notEqual(one.data, two.data);
  assert.equal(Buffer.from(one.iv, 'base64').length, 12);
  assert.ok(!atob(one.data).includes('a@b.org'));
  assert.equal(await unseal(t, one), 'a@b.org');
  assert.equal(await unseal('B'.repeat(43), one), null);
  assert.equal(await unseal(t, { ...one, data: two.data.slice(0, -4) + 'AAAA' }), null, 'a damaged record opens nothing');
});

test('sign-up: one confirmation per inbox, whatever the +tag or Gmail dots', async () => {
  assert.equal(inboxOf('Someone+news@Example.org'), 'someone@example.org');
  assert.equal(inboxOf('s.o.m.e.o.n.e+1@googlemail.com'), 'someone@gmail.com');
  const { f, calls } = fake({ 'POST /emails': [200, { id: 'em' }] });
  const e = env();
  for (const [n, address] of ['someone+1@gmail.com', 'someone+2@gmail.com', 'some.one@gmail.com'].entries()) {
    assert.equal((await subscribe({ env: e, body: { email: address }, visitor: `v${n}`, fetch: f })).status, 200);
  }
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body.to, ['someone+1@gmail.com'], 'the email goes to the address as typed');
  // the mark is keyed with the salt: neither the address nor its plain hash is in a key
  const plain = await sha256hex('someone@gmail.com');
  assert.ok(!keys(e).some((k) => k.includes('someone') || k.includes(plain)));
});

test('sign-up: the site’s cap is checked first, then the visitor’s', async () => {
  const { f } = fake({ 'POST /emails': [200, { id: 'em' }] });
  const e = env({ NEWSLETTER_PER_VISITOR_DAILY: '2', NEWSLETTER_CONFIRMS_DAILY: '3' });
  for (const n of [1, 2]) assert.equal((await subscribe({ env: e, body: { email: `p${n}@b.org` }, visitor: 'v', fetch: f })).status, 200);
  const perVisitor = await subscribe({ env: e, body: { email: 'p3@b.org' }, visitor: 'v', fetch: f });
  assert.equal(perVisitor.status, 429);
  assert.match(perVisitor.body.error, /from here/);
  assert.equal((await subscribe({ env: e, body: { email: 'p4@b.org' }, visitor: 'w', fetch: f })).status, 200);
  // the site's cap is reached: every address, and every visitor (even one over its own limit), hears the same
  for (const [email, visitor] of [['p5@b.org', 'x'], ['p6@b.org', 'v']]) {
    const capped = await subscribe({ env: e, body: { email }, visitor, fetch: f });
    assert.equal(capped.status, 429);
    assert.match(capped.body.error, /paused/);
  }
});

test('sign-up, in parallel: 50 requests from one visitor send no more than its daily limit (burst.mjs)', async () => {
  const sends = [];
  const { f } = fake({ 'POST /emails': (c) => { sends.push(c.body.to[0]); return [200, { id: 'em' }]; } }, {}, { latency: 5 });
  const e = env({ LEDGER: ledger({ latency: 3 }), NEWSLETTER_PER_VISITOR_DAILY: '5', NEWSLETTER_CONFIRMS_DAILY: '10' });
  const out = await Promise.all(Array.from({ length: 50 }, (_, i) => subscribe({ env: e, body: { email: `victim${i}@example.org` }, visitor: 'one-ip', fetch: f })));
  assert.equal(sends.length, 5);
  assert.equal(out.filter((o) => o.status === 200).length, 5);
  assert.equal(out.filter((o) => o.status === 429).length, 45);
  // and many visitors at once can't pass the site's cap
  const sends2 = [];
  const g = fake({ 'POST /emails': (c) => { sends2.push(c.body.to[0]); return [200, { id: 'em' }]; } }, {}, { latency: 5 });
  const e2 = env({ LEDGER: ledger({ latency: 3 }), NEWSLETTER_CONFIRMS_DAILY: '10' });
  await Promise.all(Array.from({ length: 30 }, (_, i) => subscribe({ env: e2, body: { email: `p${i}@example.org` }, visitor: `v${i}`, fetch: g.f })));
  assert.equal(sends2.length, 10);
});

test('sign-up, in parallel: five +tag spellings of one inbox send one confirmation (race2.mjs, case 3)', async () => {
  const sends = [];
  const { f } = fake({ 'POST /emails': (c) => { sends.push(c.body.to[0]); return [200, { id: 'em' }]; } }, {}, { latency: 5 });
  const e = env({ LEDGER: ledger({ latency: 3 }) });
  const out = await Promise.all([0, 1, 2, 3, 4].map((i) => subscribe({ env: e, body: { email: `victim+${i}@example.org` }, visitor: `v${i}`, fetch: f })));
  assert.equal(sends.length, 1);
  assert.ok(out.every((o) => o.status === 200), 'each hears the same');
});

test('sign-up: a refused send undoes the sign-up (the address forgotten, the inbox’s mark cleared, the site’s count given back); one that may have gone keeps its mark and its link (signup429.mjs)', async () => {
  // refused (4xx): nothing was sent, so nothing is pending, and asking again today sends one, under a new key
  const bad = fake({ 'POST /emails': [422, { name: 'validation_error', message: 'The from domain is not verified: wire@example.org' }] });
  const e = env({ NEWSLETTER_CONFIRMS_DAILY: '1' });
  const { value: out, out: logged } = await quiet(() => subscribe({ env: e, body: { email: 'z@b.org' }, visitor: 'v', fetch: bad.f, now: NOW }));
  assert.equal(out.status, 502);
  assert.match(out.body.error, /couldn't be sent. Try again in a little while/);
  assert.equal(keys(e, 'pending:').length, 0);
  const mark = await inboxMark(e, 'z@b.org');
  assert.equal(e.LEDGER.storage.get(`count:2026-12-16:i:${mark}`), -1, 'not marked: one attempt refused');
  assert.equal(e.LEDGER.storage.get('count:2026-12-16:site'), 0, 'the site’s count given back');
  assert.equal(e.LEDGER.storage.get('count:2026-12-16:v:v'), 1, 'the visitor’s attempt still counts');
  assert.equal(logged.length, 1);
  assert.ok(!/@/.test(logged[0]), `no address in the log: ${logged[0]}`);
  const good = fake({ 'POST /emails': [200, { id: 'em' }] });
  // the site's cap is 1, and the refused attempt didn't spend it
  assert.equal((await subscribe({ env: e, body: { email: 'z@b.org' }, visitor: 'w', fetch: good.f, now: NOW + 60_000 })).status, 200);
  assert.equal(good.calls.length, 1, 'sent, now');
  assert.equal(good.calls[0].headers['Idempotency-Key'], `confirm/${mark}/2026-12-16/2`, 'a key of its own: the refused one can’t answer for it');
  assert.equal(keys(e, 'pending:').length, 1);
  assert.equal((await subscribe({ env: e, body: { email: 'z@b.org' }, visitor: 'x', fetch: good.f, now: NOW + 120_000 })).status, 429, 'and that one spent the cap');
  // a 5xx or no answer: the email may have gone, so its mark stays (no second one today) and its link keeps working
  for (const route of [[503, { message: 'unavailable' }], { throws: 'connection reset' }]) {
    const e2 = env();
    const r = fake({ 'POST /emails': route });
    const { value } = await quiet(() => subscribe({ env: e2, body: { email: 'z@b.org' }, visitor: 'v', fetch: r.f }));
    assert.equal(value.status, 502);
    assert.match(value.body.error, /may not have been sent/);
    assert.equal(keys(e2, 'pending:').length, 1);
    assert.equal(keys(e2, 'count:').filter((k) => k.includes(':i:')).length, 1);
    const again = fake({ 'POST /emails': [200, { id: 'em' }] });
    assert.equal((await subscribe({ env: e2, body: { email: 'z@b.org' }, visitor: 'w', fetch: again.f })).status, 200);
    assert.equal(again.calls.length, 0, 'not again today');
  }
});

test('sign-up: Resend’s rate limit (429) is tried once more after a pause; a second 429 is a refusal, undone like one (signup429.mjs)', async () => {
  // a 429, then the email goes: one confirmation, under one key, after one pause
  let n = 0;
  const once = fake({ 'POST /emails': () => (n++ ? [200, { id: 'em' }] : [429, { name: 'rate_limit_exceeded', message: 'Too many requests' }]) });
  const waits = [];
  const e = env();
  const r = await subscribe({ env: e, body: { email: 'a@b.org' }, visitor: 'v', fetch: once.f, now: NOW, wait: async (ms) => { waits.push(ms); } });
  assert.equal(r.status, 200);
  assert.deepEqual(waits, [1000]);
  assert.equal(once.calls.length, 2);
  assert.equal(once.calls[0].headers['Idempotency-Key'], once.calls[1].headers['Idempotency-Key']);
  assert.deepEqual(once.calls[0].body, once.calls[1].body);
  assert.equal(keys(e, 'pending:').length, 1);
  // two 429s: nothing was sent; the inbox isn't locked out, and asking a minute later sends one
  const limited = fake({ 'POST /emails': [429, { name: 'rate_limit_exceeded', message: 'Too many requests' }] });
  const e2 = env();
  const { value } = await quiet(() => subscribe({ env: e2, body: { email: 'a@b.org' }, visitor: 'v', fetch: limited.f, now: NOW, wait: async () => {} }));
  assert.equal(value.status, 502);
  assert.match(value.body.error, /couldn't be sent/);
  assert.equal(limited.calls.length, 2, 'tried once more, no more');
  assert.equal(keys(e2, 'pending:').length, 0);
  const later = fake({ 'POST /emails': [200, { id: 'em' }] });
  const retry = await subscribe({ env: e2, body: { email: 'a@b.org' }, visitor: 'v', fetch: later.f, now: NOW + 60_000 });
  assert.equal(retry.status, 200);
  assert.equal(later.calls.length, 1, 'the retry sends the confirmation (before, it said "Check your email" and sent nothing)');
  assert.equal(keys(e2, 'pending:').length, 1);
});

test('sign-up: Resend’s answers to a key it has seen (409 invalid_idempotent_request, concurrent_idempotent_requests) count as sent', async () => {
  for (const name of ['invalid_idempotent_request', 'concurrent_idempotent_requests']) {
    const e = env();
    const r = fake({ 'POST /emails': [409, { name, message: 'idempotency' }] });
    const out = await subscribe({ env: e, body: { email: 'a@b.org' }, visitor: 'v', fetch: r.f });
    assert.equal(out.status, 200, name);
    assert.equal(keys(e, 'pending:').length, 1);
  }
  // any other 409 is a refusal
  const e = env();
  const r = fake({ 'POST /emails': [409, { name: 'conflict' }] });
  assert.equal((await quiet(() => subscribe({ env: e, body: { email: 'a@b.org' }, visitor: 'v', fetch: r.f }))).value.status, 502);
});

test('the confirmation email: Commons Wire’s look, the link, and no address but the one it goes to', () => {
  const m = confirmationEmail({ link: 'https://wire.test/confirm/#t=abc', site: SITE });
  assert.ok(m.html.includes('href="https://wire.test/confirm/#t=abc"'));
  assert.ok(m.html.includes('#a0291c') && m.html.includes('#f2ece0'));
  assert.ok(m.text.includes('https://wire.test/confirm/#t=abc'));
  assert.ok(m.text.includes('forgotten in two days'));
  assert.ok(!/<script/i.test(m.html));
});

async function pendingToken(e, email = 'a@b.org', now = NOW) {
  const { f, calls } = fake({ 'POST /emails': [200, { id: 'em' }] });
  await subscribe({ env: e, body: { email }, visitor: `v-${email}`, fetch: f, now });
  return calls[0].body.text.match(/#t=([A-Za-z0-9_-]{43})/)[1];
}

// ── Confirming ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** A fake Resend contact whose segments change as the calls do. */
function contact(opts = {}) {
  const { path = 'a%40b.org', segments = [], exists = true, pageSize = 100 } = opts;
  const unsubscribed = 'unsubscribed' in opts ? opts.unsubscribed : false;
  const segs = [...segments];
  let there = exists;
  return fake({
    [`GET /contacts/${path}`]: () => (there ? [200, { object: 'contact', id: 'c-1', ...(unsubscribed === undefined ? {} : { unsubscribed }) }] : [404, { name: 'not_found' }]),
    'POST /contacts': () => { if (there) return [409, { name: 'conflict' }]; there = true; return [201, { object: 'contact', id: 'c-1' }]; },
    'GET /contacts/c-1/segments': (c) => {
      const from = c.query.after ? segs.indexOf(c.query.after) + 1 : 0;
      return [200, { object: 'list', data: segs.slice(from, from + pageSize).map((id) => ({ id })), has_more: from + pageSize < segs.length }];
    },
    'POST /contacts/c-1/segments/[^/]+': (c) => { segs.push(decodeURIComponent(c.path.split('/').pop())); return [200, {}]; },
  });
}

test('confirm: a new address is read, created with only its address on a 404, read back, and added to the segment; a bad or used token adds nothing', async () => {
  const e = env();
  const t = await pendingToken(e);
  const r = contact({ exists: false });
  assert.equal((await confirm({ env: e, body: { token: 'short' }, fetch: r.f })).status, 400);
  assert.equal((await confirm({ env: e, body: { token: 'A'.repeat(43) }, fetch: r.f })).status, 400);
  assert.equal(r.calls.length, 0);
  const ok = await confirm({ env: e, body: { token: t }, fetch: r.f, now: NOW + 60_000 });
  assert.equal(ok.status, 200);
  assert.deepEqual(r.list(), ['GET /contacts/a%40b.org', 'POST /contacts', 'GET /contacts/a%40b.org', 'GET /contacts/c-1/segments', 'POST /contacts/c-1/segments/seg-1']);
  assert.deepEqual(r.calls[1].body, { email: 'a@b.org' }, 'created with its address only');
  assert.equal(r.calls[3].query.limit, '100');
  // the address is gone from the ledger once confirmed
  assert.equal(keys(e, 'pending:').length, 0);
  assert.equal((await confirm({ env: e, body: { token: t }, fetch: r.f, now: NOW + 120_000 })).status, 400);
  assert.equal(r.calls.length, 5);
  assert.equal((await confirm({ env: env({ RESEND_SEGMENT_ID: '' }), body: { token: t }, fetch: r.f })).status, 503);
});

test('confirm: the address goes into every path encoded', async () => {
  const email = 'a/b?c#d%e+f@b.org';
  const e = env();
  const t = await pendingToken(e, email);
  const r = contact({ path: encodeURIComponent(email), exists: false });
  assert.equal((await confirm({ env: e, body: { token: t }, fetch: r.f, now: NOW })).status, 200, JSON.stringify(r.calls));
  assert.equal(r.calls[0].path, '/contacts/a%2Fb%3Fc%23d%25e%2Bf%40b.org');
  assert.equal(r.calls[0].search, '');
  assert.deepEqual(r.calls[1].body, { email });
});

test('confirm: an existing contact is added to the segment, once; one in it already changes nothing', async () => {
  const e1 = env();
  const r1 = contact({ segments: ['seg-1'] });
  assert.equal((await confirm({ env: e1, body: { token: await pendingToken(e1) }, fetch: r1.f, now: NOW })).status, 200);
  assert.deepEqual(r1.list(), ['GET /contacts/a%40b.org', 'GET /contacts/c-1/segments']);
  // in another list's segment: added here, and nothing else is touched
  const e2 = env();
  const r2 = contact({ segments: ['seg-other'] });
  assert.equal((await confirm({ env: e2, body: { token: await pendingToken(e2) }, fetch: r2.f, now: NOW })).status, 200);
  assert.deepEqual(r2.list(), ['GET /contacts/a%40b.org', 'GET /contacts/c-1/segments', 'POST /contacts/c-1/segments/seg-1']);
  // its segments over more than one page: read on until this one is found
  const e3 = env();
  const r3 = contact({ segments: ['s-a', 's-b', 's-c', 'seg-1'], pageSize: 2 });
  assert.equal((await confirm({ env: e3, body: { token: await pendingToken(e3) }, fetch: r3.f, now: NOW })).status, 200);
  assert.deepEqual(r3.list(), ['GET /contacts/a%40b.org', 'GET /contacts/c-1/segments', 'GET /contacts/c-1/segments']);
  assert.equal(r3.calls[2].query.after, 's-b');
  // created by someone else between reading and creating (a conflict): read again and handled the same way
  const e4 = env();
  let reads = 0;
  const race = fake({ 'GET /contacts/a%40b.org': () => (reads++ ? [200, { id: 'c-1', unsubscribed: false }] : [404, {}]), 'POST /contacts': [409, { name: 'conflict' }], 'GET /contacts/c-1/segments': [200, { data: [] }], 'POST /contacts/c-1/segments/seg-1': [200, {}] });
  assert.equal((await confirm({ env: e4, body: { token: await pendingToken(e4) }, fetch: race.f, now: NOW })).status, 200, JSON.stringify(race.calls));
});

test('confirm: an address that unsubscribed is never signed up again from this page, nothing in Resend is changed, and the page says why', async () => {
  // unsubscribed: true, and a contact read back without the flag (nothing is assumed)
  for (const unsubscribed of [true, undefined]) {
    const e = env();
    const t = await pendingToken(e);
    const r = contact({ unsubscribed, segments: ['seg-other'] });
    const { value: out, out: logged } = await quiet(() => confirm({ env: e, body: { token: t }, fetch: r.f, now: NOW }));
    assert.equal(out.status, 409);
    assert.equal(out.body.error, UNSUBSCRIBED);
    assert.equal(UNSUBSCRIBED, "This address has unsubscribed from these emails before, so it can't be signed up again from this page.");
    assert.deepEqual(r.list(), ['GET /contacts/a%40b.org'], 'read only: no PATCH, no segment added or removed');
    assert.equal(keys(e, 'pending:').length, 0, 'the confirmation is used up');
    assert.ok(logged.every((l) => !/@/.test(l)));
  }
  // the flag is never sent anywhere by this Worker
  for (const file of ['signup.js', 'send.js', 'worker.js', 'resend.js']) {
    const src = readFileSync(join(ROOT, 'email', file), 'utf8');
    assert.ok(!/unsubscribed:\s*false/.test(src) && !/'PATCH'/.test(src) && !/'DELETE', `\/contacts/.test(src), file);
  }
});

test('confirm: fails closed when Resend is down, and the link still works later; an expired one is removed', async () => {
  for (const routes of [{ 'GET /contacts/a%40b.org': [503, { message: 'unavailable' }] }, { 'GET /contacts/a%40b.org': [404, {}], 'POST /contacts': [500, {}] }, { 'GET /contacts/a%40b.org': { throws: 'reset' } }]) {
    const e = env();
    const t = await pendingToken(e);
    const r = fake(routes);
    assert.equal((await quiet(() => confirm({ env: e, body: { token: t }, fetch: r.f, now: NOW }))).value.status, 502);
    assert.equal(keys(e, 'pending:').length, 1);
  }
  const e = env();
  const t = await pendingToken(e, 'a@b.org', NOW);
  const r = contact();
  assert.equal((await confirm({ env: e, body: { token: t }, fetch: r.f, now: NOW + 2 * 86400_000 + 1 })).status, 400);
  assert.equal(keys(e, 'pending:').length, 0);
  assert.equal(r.calls.length, 0);
});

test('confirm: two presses at once add the address once; the second is told to wait, and a failed press frees the link (signup429.mjs)', async () => {
  const e = env({ LEDGER: ledger({ latency: 2 }) });
  const t = await pendingToken(e);
  const adds = [];
  let inSeg = false;
  const r = fake({
    'GET /contacts/a%40b.org': [200, { id: 'c-1', unsubscribed: false }],
    'GET /contacts/c-1/segments': () => [200, { data: inSeg ? [{ id: 'seg-1' }] : [], has_more: false }],
    'POST /contacts/c-1/segments/seg-1': (c) => { adds.push(c.path); inSeg = true; return [200, {}]; },
  }, {}, { latency: 3 });
  const both = await Promise.all([confirm({ env: e, body: { token: t }, fetch: r.f, now: NOW }), confirm({ env: e, body: { token: t }, fetch: r.f, now: NOW })]);
  assert.deepEqual(both.map((b) => b.status).sort(), [200, 429]);
  assert.match(both.find((b) => b.status === 429).body.error, /being confirmed already/);
  assert.equal(adds.length, 1);
  assert.equal(keys(e, 'pending:').length, 0);
  // a press that fails (Resend down) gives the link back at once: the next press works, without waiting TAKE_MS
  const e2 = env();
  const t2 = await pendingToken(e2);
  assert.equal((await quiet(() => confirm({ env: e2, body: { token: t2 }, fetch: fake({ 'GET /contacts/a%40b.org': [503, {}] }).f, now: NOW }))).value.status, 502);
  assert.equal((await confirm({ env: e2, body: { token: t2 }, fetch: contact().f, now: NOW + 1 })).status, 200);
});

// ── The email ───────────────────────────────────────────────────────────────────────────────────────────────────────

const ISSUE = loadIssue(fixture('issue.md'), '2026-W51');
const W52 = { ...ISSUE, week: '2026-W52', date: '2026-12-22', title: 'The next one' };
// an issue whose words carry template tags, as an article's might
const TAGGED = { ...ISSUE, title: 'Who keeps the pool {{contact.email}}', summary: `${ISSUE.summary} And ${UNSUBSCRIBE} in it.` };
const entry = (i) => JSON.parse(manifest([i])).issues[0];
const pages = (issues, index = manifest(issues)) => Object.fromEntries([
  [`${SITE}issues/index.json`, index],
  ...issues.flatMap((i) => [[`${SITE}issues/${i.week}.email.html`, renderEmail(i)], [`${SITE}issues/${i.week}.txt`, renderText(i)]]),
]);

test('the email is the issue’s own render, with the notice and one unsubscribe link put in last, and no template tags', () => {
  assert.equal(NOTICE_MARK, RENDER_MARK, 'the Worker looks for the mark render.mjs writes');
  const m = issueEmail(entry(TAGGED), { html: renderEmail(TAGGED), text: renderText(TAGGED), origin: 'https://wire.test', site: SITE });
  assert.equal(m.subject, 'Commons Wire: Who keeps the pool {​{contact.email}​}');
  for (const part of [m.html, m.text]) {
    // the one real placeholder is Resend's, in the notice; the summary's copy and the title's tag are broken up
    assert.equal(part.split(UNSUBSCRIBE).length - 1, 1, part.slice(-600));
    assert.ok(!/\{\{/.test(part.replace(UNSUBSCRIBE, '')));
    assert.ok(part.includes('https://wire.test/'));
    assert.ok(part.replace(/\s+/g, ' ').includes('every newsletter sent from the same Resend account'));
  }
  assert.ok(m.html.includes(`<a href="${UNSUBSCRIBE}"`));
  assert.ok(!m.html.includes(NOTICE_MARK), 'the notice took the mark’s place');
  // the notice is the email's last row, after the issue's own footer
  assert.ok(m.html.indexOf('Unsubscribe</a>') > m.html.indexOf('Quotations are their authors'));
  assert.ok(m.html.includes('&lt;script&gt;') && !/<script/i.test(m.html));
  assert.ok(m.text.startsWith('COMMONS WIRE · 2026-W51'));
  assert.ok(m.text.trimEnd().endsWith('Resend account.'));
  // a page that isn't this issue's email render is refused
  assert.throws(() => issueEmail({ ...entry(ISSUE), week: '2026-W50' }, { html: renderEmail(ISSUE), text: '', origin: 'https://wire.test', site: SITE }), /isn't this issue's/);
  // an email rendered before the mark existed gets the notice before </body>
  const old = issueEmail(entry(ISSUE), { html: renderEmail(ISSUE).replace(`${RENDER_MARK}\n`, ''), text: renderText(ISSUE), origin: 'https://wire.test', site: SITE });
  assert.equal(old.html.split(UNSUBSCRIBE).length - 1, 1);
  assert.ok(old.html.indexOf(UNSUBSCRIBE) < old.html.indexOf('</body>'));
  assert.equal(noTags('{{{x}}}'), '{​{​{x}​}​}');
});

// ── The manifest ────────────────────────────────────────────────────────────────────────────────────────────────────

test('the manifest: newest first, only whole entries whose links are the site’s own, and the dropped ones named', async () => {
  const listed = await readManifest(env(), fake({}, pages([ISSUE, W52])).f);
  assert.deepEqual(listed.issues.map((i) => i.week), ['2026-W52', '2026-W51']);
  assert.deepEqual(listed.dropped, []);
  assert.equal(listed.refused, null);
  assert.deepEqual(Object.keys(listed.issues[0]).sort(), ['date', 'email_html', 'email_text', 'summary', 'title', 'url', 'week']);
  // an older entry that's malformed (a link off the site) is dropped, and said so
  const hostile = JSON.stringify({ issues: [entry(W52), { ...entry(ISSUE), email_html: 'https://evil.example/x.html' }] });
  const kept = await readManifest(env(), fake({}, { [`${SITE}issues/index.json`]: hostile }).f);
  assert.deepEqual(kept.issues.map((i) => i.week), ['2026-W52']);
  assert.deepEqual(kept.dropped, ['2026-W51']);
  // an entry without a readable week, or two for one week: nothing can be trusted to be the newest
  for (const bad of [[entry(W52), { ...entry(ISSUE), week: '2026-W5' }], [entry(ISSUE), entry(ISSUE)], [entry(ISSUE), null]]) {
    const r = await readManifest(env(), fake({}, { [`${SITE}issues/index.json`]: JSON.stringify({ issues: bad }) }).f);
    assert.ok(r.refused, JSON.stringify(bad).slice(0, 80));
    assert.deepEqual(r.issues, []);
  }
  await assert.rejects(readManifest(env(), fake({}, {}).f), /404/);
});

test('sending: a malformed newest entry stops the send, and no older issue goes in its place (manifest.mjs)', async () => {
  const m = JSON.parse(manifest([ISSUE, W52]));
  m.issues.find((i) => i.week === '2026-W52').date = '2026-12-22T00:00:00Z'; // the newest entry drifts from the shape
  const r = broadcasts(pages([ISSUE, W52], JSON.stringify(m)));
  const { value, err } = await quiet(() => sendLatest({ env: env(), now: new Date('2026-12-22T20:17:00Z'), fetch: r.f }));
  assert.deepEqual(value, { refused: 'the newest entry in the manifest (2026-W52) is malformed', week: '2026-W52' });
  assert.equal(r.calls.length, 0, 'Resend is never called');
  assert.equal(err.length, 1);
  assert.match(err[0], /alert/);
  // a malformed older entry doesn't stop the newest, and the result says what was dropped
  const m2 = JSON.parse(manifest([ISSUE, W52]));
  m2.issues.find((i) => i.week === '2026-W51').url = 'https://evil.example/';
  const r2 = broadcasts(pages([ISSUE, W52], JSON.stringify(m2)));
  const out = await sendLatest({ env: env(), now: new Date('2026-12-22T20:17:00Z'), fetch: r2.f });
  assert.deepEqual(out, { sent: 'b-1', week: '2026-W52', status: 'sent', dropped: ['2026-W51'] });
});

test('reading the site: no redirect is followed, not even one that stays on the site', async () => {
  const to = `${SITE}issues/index2.json`;
  for (const status of [301, 302, 307, 308]) {
    const r = broadcasts({ [`${SITE}issues/index.json`]: { status, headers: { location: to }, body: '' }, [to]: manifest([ISSUE]) });
    await assert.rejects(sendLatest({ env: env(), now: new Date(NOW), fetch: r.f }), /redirect/);
    assert.equal(r.pages.length, 1);
    assert.equal(r.pages[0].redirect, 'manual');
    assert.equal(r.calls.length, 0);
  }
  // an answer from somewhere else (a fetch that followed anyway) is refused too
  const elsewhere = async () => Object.defineProperty(new Response('{}'), 'url', { value: 'https://evil.example/index.json' });
  await assert.rejects(readSite(`${SITE}issues/index.json`, SITE, elsewhere, 'application/json'), /answered from/);
  await assert.rejects(readSite('https://evil.example/x', SITE, elsewhere, 'text/html'), /not on the site/);
});

test('the manifest: an impossible date makes an entry malformed, so the newest can’t skip the age check (misc.mjs)', async () => {
  for (const d of ['2026-02-31', '2026-13-01', '2020-99-99', '2026-12-15T00:00:00Z', '']) assert.equal(realDate(d), false, d);
  for (const d of ['2026-12-15', '2024-02-29']) assert.equal(realDate(d), true, d);
  for (const date of ['2020-99-99', '2026-02-31']) {
    const m = JSON.parse(manifest([ISSUE]));
    m.issues[0].date = date;
    const r = broadcasts(pages([ISSUE], JSON.stringify(m)));
    const { value } = await quiet(() => sendLatest({ env: env(), now: new Date(NOW), fetch: r.f }));
    assert.deepEqual(value, { refused: 'the newest entry in the manifest (2026-W51) is malformed', week: '2026-W51' }, date);
    assert.equal(r.calls.length, 0);
  }
});

test('reading the site: at most a megabyte in bytes, as it streams; a longer page is never read whole', async () => {
  const url = `${SITE}issues/2026-W51.email.html`;
  const page = (body, headers = {}) => async () => new Response(body, { status: 200, headers });
  // 600,000 three-byte characters: under a million characters, but 1.8 MB
  await assert.rejects(readSite(url, SITE, page('€'.repeat(600_000)), 'text/html'), /larger than 1000000 bytes/);
  assert.equal(await readSite(url, SITE, page('€'.repeat(300_000)), 'text/html'), '€'.repeat(300_000), 'under a megabyte, whole');
  // a body that never ends: read no further than the limit
  let pulled = 0;
  const endless = new ReadableStream({ pull(c) { pulled++; c.enqueue(new Uint8Array(64 * 1024)); } }, { highWaterMark: 0 });
  await assert.rejects(readSite(url, SITE, page(endless), 'text/html'), /larger than/);
  assert.ok(pulled <= 17, `${pulled} chunks of 64 KB`);
  // a declared length over the limit: refused before reading
  pulled = 0;
  const declared = new ReadableStream({ pull(c) { pulled++; c.enqueue(new Uint8Array(10)); } }, { highWaterMark: 0 });
  await assert.rejects(readSite(url, SITE, page(declared, { 'Content-Length': '2000000' }), 'text/html'), /larger than/);
  assert.equal(pulled, 0);
});

// ── Sending ─────────────────────────────────────────────────────────────────────────────────────────────────────────

test('sending: off without config; one broadcast per issue, built as a draft, its status read, then sent', async () => {
  const now = new Date(NOW);
  const site = pages([TAGGED]);
  for (const missing of ['LEDGER', 'RESEND_API_KEY', 'RESEND_SEGMENT_ID', 'NEWSLETTER_FROM']) {
    const none = broadcasts(site);
    assert.deepEqual(await sendLatest({ env: env({ [missing]: missing === 'LEDGER' ? undefined : '' }), now, fetch: none.f }), { skipped: 'not configured' });
    assert.equal(none.calls.length + none.pages.length, 0);
  }
  assert.deepEqual(await sendLatest({ env: env(), now, fetch: broadcasts({ [`${SITE}issues/index.json`]: manifest([]) }).f }), { none: true });
  const e = env();
  const r = broadcasts(site);
  assert.deepEqual(await sendLatest({ env: e, now, fetch: r.f }), { sent: 'b-1', week: '2026-W51', status: 'sent' });
  assert.deepEqual(r.list(), ['GET /broadcasts', 'POST /broadcasts', 'GET /broadcasts/b-1', 'POST /broadcasts/b-1/send']);
  assert.equal(r.calls[0].query.limit, '100', 'the list needs its limit');
  assert.ok(r.pages.every((p) => p.url.startsWith(SITE) && p.redirect === 'manual'));
  const b = r.calls[1].body;
  assert.equal(b.segment_id, 'seg-1');
  assert.equal(b.from, 'Commons Wire <wire@example.org>');
  assert.ok(b.html.includes(UNSUBSCRIBE) && b.text.includes(UNSUBSCRIBE));
  assert.ok(!('send' in b), 'created as a draft');
  assert.ok(b.name.length <= 70 && b.name.startsWith(`Commons Wire 2026-W51 ${AUTO}: `), b.name);
  assert.ok(b.subject.startsWith('Commons Wire: Who keeps the pool'), 'the marker is in the name only, never the subject');
  assert.ok(!b.subject.includes(AUTO));
  assert.deepEqual(r.sends, ['b-1']);
  const w = e.LEDGER.state.week('2026-W51');
  assert.equal(w.status, 'sent');
  assert.equal(w.id, 'b-1');
  assert.equal(w.tries, 1);
  assert.equal(w.claim, null);
  // the next hour finds it sent, and calls Resend for nothing
  const again = broadcasts(site);
  assert.deepEqual(await sendLatest({ env: e, now: new Date(NOW + 3600_000), fetch: again.f }), { already: '2026-W51', status: 'sent' });
  assert.equal(again.calls.length, 0);
});

test('sending, in parallel: two runs at once send one broadcast, at the same moment and across an hour boundary (race2.mjs, case 1)', async () => {
  for (const [a, b] of [['2026-12-16T14:17:00Z', '2026-12-16T14:17:00Z'], ['2026-12-16T14:59:59Z', '2026-12-16T15:00:01Z']]) {
    const e = env({ LEDGER: ledger({ latency: 2 }) });
    e.LEDGER.setTime(Date.parse(a)); // both claims at one instant: the single writer alone keeps them apart
    const r = broadcasts(pages([ISSUE]), { latency: 5 });
    const out = await Promise.all([sendLatest({ env: e, now: new Date(a), fetch: r.f }), sendLatest({ env: e, now: new Date(b), fetch: r.f })]);
    assert.deepEqual(r.sends, ['b-1'], `${a} / ${b}: ${JSON.stringify(out)}`);
    assert.equal(r.calls.filter((c) => c.method === 'POST' && c.path === '/broadcasts').length, 1, 'one draft');
    assert.deepEqual(out.map((o) => Object.keys(o)[0]).sort(), ['busy', 'sent']);
  }
});

test('control: a ledger that reads, waits and then writes (as Workers KV did) lets the same parallel requests through', async () => {
  // the three races above, against a store without a single writer: each sends more than once, as the review found
  const racy = () => ledger({ latency: 3, racy: true });
  const count = () => { const sent = []; return { sent, route: (c) => { sent.push(c.body?.to?.[0]); return [200, { id: 'em' }]; } }; };
  const burst = count();
  const e1 = env({ LEDGER: racy(), NEWSLETTER_PER_VISITOR_DAILY: '5', NEWSLETTER_CONFIRMS_DAILY: '10' });
  const f1 = fake({ 'POST /emails': burst.route }, {}, { latency: 5 }).f;
  await Promise.all(Array.from({ length: 50 }, (_, i) => subscribe({ env: e1, body: { email: `victim${i}@example.org` }, visitor: 'one-ip', fetch: f1 })));
  assert.ok(burst.sent.length > 5, `${burst.sent.length} sent`);
  const tags = count();
  const e2 = env({ LEDGER: racy() });
  const f2 = fake({ 'POST /emails': tags.route }, {}, { latency: 5 }).f;
  await Promise.all([0, 1, 2, 3, 4].map((i) => subscribe({ env: e2, body: { email: `victim+${i}@example.org` }, visitor: `v${i}`, fetch: f2 })));
  assert.ok(tags.sent.length > 1, `${tags.sent.length} sent`);
  const r = broadcasts(pages([ISSUE]), { latency: 5 });
  const e3 = env({ LEDGER: racy() });
  // both claims at the same instant, so the claim's `at` can't tell them apart: only a single writer can
  e3.LEDGER.setTime(NOW);
  await Promise.all([sendLatest({ env: e3, now: new Date(NOW), fetch: r.f }), sendLatest({ env: e3, now: new Date(NOW), fetch: r.f })]);
  assert.ok(r.sends.length > 1, `${r.sends.length} broadcasts sent`);
});

test('sending: a broadcast already sent for the week, with an empty ledger, is recorded and never sent again', async () => {
  const e = env();
  const r = broadcasts(pages([ISSUE]), { existing: [{ id: 'b-old', name: 'Commons Wire 2026-W51: Who keeps the pool', status: 'sent' }] });
  assert.deepEqual(await sendLatest({ env: e, now: new Date(NOW), fetch: r.f }), { alreadyLeft: 'b-old', week: '2026-W51', status: 'sent' });
  assert.deepEqual(r.list(), ['GET /broadcasts']);
  assert.deepEqual(r.sends, []);
  assert.equal(e.LEDGER.state.week('2026-W51').status, 'sent');
  assert.equal((await sendLatest({ env: e, now: new Date(NOW + 3600_000), fetch: r.f })).already, '2026-W51');
  // found on the list's second page (the list is read on with `after`), among other lists' broadcasts
  const others = Array.from({ length: 150 }, (_, i) => ({ id: `o-${i}`, name: `autonomist ${i}`, status: 'sent' }));
  const e2 = env();
  const r2 = broadcasts(pages([ISSUE]), { existing: [{ id: 'b-old', name: 'Commons Wire 2026-W51: Who keeps', status: 'queued' }, ...others] });
  assert.deepEqual(await sendLatest({ env: e2, now: new Date(NOW), fetch: r2.f }), { alreadyLeft: 'b-old', week: '2026-W51', status: 'queued' });
  assert.deepEqual(r2.calls.map((c) => c.query.after ?? null), [null, 'o-50']);
  assert.deepEqual(r2.sends, []);
  // another week's broadcast, or one whose name only starts alike, isn't this week's
  const e3 = env();
  const r3 = broadcasts(pages([ISSUE]), { existing: [{ id: 'b-50', name: 'Commons Wire 2026-W50: Before', status: 'sent' }, { id: 'b-x', name: 'Commons Wire 2026-W511', status: 'sent' }] });
  assert.equal((await sendLatest({ env: e3, now: new Date(NOW), fetch: r3.f })).sent, 'b-1');
});

test('sending: a draft left by a run cut short is deleted, and the issue is built afresh from the page as it is now', async () => {
  const e = env();
  const r = broadcasts(pages([ISSUE]), { existing: [{ id: 'b-old', name: 'Commons Wire 2026-W51 [auto]: An earlier title', status: 'draft', html: 'stale' }] });
  const out = await sendLatest({ env: e, now: new Date(NOW), fetch: r.f });
  assert.deepEqual(out, { sent: 'b-1', week: '2026-W51', status: 'sent' });
  assert.deepEqual(r.list(), ['GET /broadcasts', 'DELETE /broadcasts/b-old', 'POST /broadcasts', 'GET /broadcasts/b-1', 'POST /broadcasts/b-1/send']);
  assert.ok(!r.all.some((b) => b.id === 'b-old'));
  assert.ok(r.calls[2].body.html.includes(ISSUE.title.replace(/'/g, '&#39;')) || r.calls[2].body.html.includes(ISSUE.title));
  // a draft that can't be deleted stops the run: no second draft, and the claim is given back
  const e2 = env();
  const r2 = broadcasts(pages([ISSUE]), { existing: [{ id: 'b-old', name: 'Commons Wire 2026-W51 [auto]: x', status: 'draft' }] });
  const del = r2.f;
  const f = async (url, init = {}) => (init.method === 'DELETE' ? new Response(JSON.stringify({ name: 'internal_server_error' }), { status: 500 }) : del(url, init));
  await assert.rejects(sendLatest({ env: e2, now: new Date(NOW), fetch: f }), /delete: Resend 500/);
  assert.ok(!r2.calls.some((c) => c.method === 'POST'));
  assert.equal(e2.LEDGER.state.week('2026-W51').claim, null);
});

test('sending: statuses are what Resend says; left ones are recorded, canceled, failed or unknown ones recorded and raised for a person', async () => {
  for (const status of ['queued', 'scheduled', 'sending', 'sent']) {
    const e = env();
    const r = broadcasts(pages([ISSUE]), { existing: [{ id: 'b-old', name: 'Commons Wire 2026-W51 [auto]: x', status }] });
    const { value, err } = await quiet(() => sendLatest({ env: e, now: new Date(NOW), fetch: r.f }));
    assert.deepEqual(value, { alreadyLeft: 'b-old', week: '2026-W51', status });
    assert.equal(err.length, 0);
    assert.equal(e.LEDGER.state.week('2026-W51').status, status);
  }
  for (const status of ['canceled', 'failed', 'paused']) {
    const e = env();
    const r = broadcasts(pages([ISSUE]), { existing: [{ id: 'b-old', name: 'Commons Wire 2026-W51 [auto]: x', status }] });
    const { value, err } = await quiet(() => sendLatest({ env: e, now: new Date(NOW), fetch: r.f }));
    assert.deepEqual(value, { stopped: 'b-old', week: '2026-W51', status });
    assert.equal(err.length, 1);
    assert.match(err[0], /a person should look at it/);
    assert.ok(JSON.parse(err[0]).alert);
    assert.deepEqual(r.list(), ['GET /broadcasts'], 'never sent again, never rebuilt');
    assert.equal(e.LEDGER.state.week('2026-W51').status, status);
    assert.equal((await sendLatest({ env: e, now: new Date(NOW + 3600_000), fetch: r.f })).already, '2026-W51');
  }
});

test('sending: the status is read again right before the send, and only a draft is sent', async () => {
  // someone sent it from Resend's dashboard between its creation and the send
  const e = env();
  const r = broadcasts(pages([ISSUE]));
  const f = async (url, init = {}) => {
    const res = await r.f(url, init);
    if ((init.method || 'GET') === 'POST' && new URL(String(url)).pathname === '/broadcasts') r.all.at(-1).status = 'queued';
    return res;
  };
  assert.deepEqual(await sendLatest({ env: e, now: new Date(NOW), fetch: f }), { alreadyLeft: 'b-1', week: '2026-W51', status: 'queued' });
  assert.ok(!r.calls.some((c) => c.path.endsWith('/send')));
  // a status that can't be read: nothing sent, nothing recorded, the claim given back
  const e1 = env();
  const blank = fake({ 'GET /broadcasts': [200, { data: [], has_more: false }], 'POST /broadcasts': [201, { id: 'b-1' }], 'GET /broadcasts/b-1': [200, { id: 'b-1' }] }, pages([ISSUE]));
  await assert.rejects(sendLatest({ env: e1, now: new Date(NOW), fetch: blank.f }), /status/);
  assert.ok(!blank.calls.some((c) => c.path.endsWith('/send')));
  const w = e1.LEDGER.state.week('2026-W51');
  assert.equal(w.status, undefined);
  assert.equal(w.claim, null);
  assert.equal(w.draft, 'b-1');
});

test('sending: a failed try gives its claim back, and is tried again every hour until the issue is too old; the give-up is reported once (gaveup.mjs)', async () => {
  const site = pages([ISSUE]);
  const e = env();
  const bad = broadcasts(site, { failCreate: [422, { name: 'validation_error', message: 'The domain is not verified' }] });
  const day = (d, h = 13) => new Date(`2026-12-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:17:00Z`);
  await assert.rejects(sendLatest({ env: e, now: day(16), fetch: bad.f }), /create: Resend 422 validation_error/);
  assert.equal(e.LEDGER.state.week('2026-W51').claim, null);
  // no cap on tries: the fifth, and the hundredth, still try
  for (let h = 14; h < 22; h++) await assert.rejects(sendLatest({ env: e, now: day(16, h), fetch: bad.f }));
  assert.equal(e.LEDGER.state.week('2026-W51').tries, 9);
  await assert.rejects(sendLatest({ env: e, now: day(28, 23), fetch: bad.f }), /create/, 'the last day of the window still tries');
  assert.equal(bad.calls.filter((c) => c.method === 'POST').length, 10);
  // past the window (the issue is dated 2026-12-15; 14 days): given up, said once in the error log, with an alert
  const { value: gaveUp, err } = await quiet(() => sendLatest({ env: e, now: day(30), fetch: bad.f }));
  assert.deepEqual(gaveUp, { gaveUp: '2026-W51', tries: 10 });
  assert.equal(err.length, 1);
  assert.match(JSON.parse(err[0]).alert, /gave up on 2026-W51 after 10 failed tries.*raise NEWSLETTER_MAX_AGE_DAYS/);
  const { value: after, err: quietAfter } = await quiet(() => sendLatest({ env: e, now: day(30, 14), fetch: bad.f }));
  assert.deepEqual(after, { skipped: 'too old to send', week: '2026-W51' });
  assert.equal(quietAfter.length, 0, 'once');
  assert.equal(bad.calls.filter((c) => c.method === 'POST').length, 10, 'nothing more tried');
  // the documented way to try again: a wider window; the issue goes on the next run
  const good = broadcasts(site);
  assert.equal((await sendLatest({ env: { ...e, NEWSLETTER_MAX_AGE_DAYS: '30' }, now: day(30, 15), fetch: good.f })).sent, 'b-1');
  assert.equal(e.LEDGER.state.week('2026-W51').lapsed, undefined);
  // an issue that was never tried and is simply old (the list opened late) is skipped quietly
  const { value: old, err: none } = await quiet(() => sendLatest({ env: env(), now: day(30), fetch: broadcasts(site).f }));
  assert.deepEqual(old, { skipped: 'too old to send', week: '2026-W51' });
  assert.equal(none.length, 0);
});

test('the cron: each failed run goes to the error log with an alert, and the run after Resend comes back sends (gaveup.mjs)', async () => {
  const e = env();
  const ok = broadcasts(pages([ISSUE]));
  const down = async (url, init) => (new URL(String(url)).hostname === 'api.resend.com' ? new Response('{"name":"internal_server_error"}', { status: 503 }) : ok.f(url, init));
  const realFetch = globalThis.fetch;
  let out, err;
  try {
    ({ out, err } = await quiet(async () => {
      for (let h = 0; h < 6; h++) {
        globalThis.fetch = h < 4 ? down : ok.f; // Resend back after four hours
        await worker.scheduled({ scheduledTime: Date.parse('2026-12-16T10:17:00Z') + h * 3600e3 }, e, { waitUntil() {} });
      }
    }));
  } finally { globalThis.fetch = realFetch; }
  assert.equal(err.length, 4);
  for (const l of err) {
    const j = JSON.parse(l);
    assert.equal(j.step, 'send');
    assert.match(j.error, /list: Resend 503/);
    assert.match(j.alert, /the next hourly run tries again/);
  }
  assert.deepEqual(ok.sends, ['b-1']);
  assert.equal(JSON.parse(out.at(-2)).sent, 'b-1');
  assert.equal(JSON.parse(out.at(-1)).already, '2026-W51');
  assert.equal(e.LEDGER.state.week('2026-W51').tries, 5);
});

test('sending: the claim is timed by the ledger’s clock and lasts 20 minutes; a run that died holding it is busy until then', async () => {
  assert.ok(LEASE_MS >= 20 * 60_000);
  const site = pages([ISSUE]);
  const e2 = env();
  const T = Date.parse('2026-12-16T14:00:00Z');
  e2.LEDGER.setTime(T);
  e2.LEDGER.state.claim('2026-W51');
  const good = broadcasts(site);
  // the cron's own time (`now`) doesn't time the claim: a run an hour "later" by its event, but 19 minutes on by the
  // ledger's clock, is busy
  e2.LEDGER.setTime(T + 19 * 60_000);
  assert.deepEqual(await sendLatest({ env: e2, now: new Date(T + 3600_000), fetch: good.f }), { busy: '2026-W51' });
  assert.equal(good.calls.length, 0);
  e2.LEDGER.setTime(T + LEASE_MS);
  assert.equal((await sendLatest({ env: e2, now: new Date(T), fetch: good.f })).sent, 'b-1');
  assert.equal(e2.LEDGER.state.week('2026-W51').tries, 2);
});

test('sending: a run delivered late, or one that outlives its claim, sends nothing: its claim is fenced at every step (outlived.mjs)', async () => {
  const T = Date.parse('2026-12-16T14:17:00Z');
  const site = pages([ISSUE]);
  // A cron event for 14:17 delivered at 15:07: the claim is timed when it's taken (15:07), so the 16:17 run is busy
  // while A works, where it used to send a second time
  {
    const e = env();
    let go, stalled = false;
    const gate = new Promise((ok) => { go = ok; });
    const r = broadcasts(site);
    const f = async (url, init = {}) => {
      if ((init.method || 'GET') === 'POST' && new URL(String(url)).pathname === '/broadcasts' && !stalled) { stalled = true; await gate; }
      return r.f(url, init);
    };
    e.LEDGER.setTime(T + 50 * 60_000);
    const a = sendLatest({ env: e, now: new Date(T), fetch: f });
    while (!stalled) await sleep(1);
    e.LEDGER.setTime(T + 60 * 60_000);
    assert.deepEqual(await sendLatest({ env: e, now: new Date(T + 3600_000), fetch: r.f }), { busy: '2026-W51' });
    go();
    assert.equal((await a).sent, 'b-1');
    assert.deepEqual(r.sends, ['b-1']);
  }
  // A stalls past its lease while creating its draft; B claims, and sends. A's draft is then refused by the ledger
  // (noteDraft), deleted, and never sent
  {
    const e = env();
    let go, stalled = false;
    const gate = new Promise((ok) => { go = ok; });
    const r = broadcasts(site);
    const f = async (url, init = {}) => {
      if ((init.method || 'GET') === 'POST' && new URL(String(url)).pathname === '/broadcasts' && !stalled) { stalled = true; await gate; }
      return r.f(url, init);
    };
    e.LEDGER.setTime(T);
    const a = quiet(() => sendLatest({ env: e, now: new Date(T), fetch: f }));
    while (!stalled) await sleep(1);
    e.LEDGER.setTime(T + LEASE_MS + 60_000);
    assert.equal((await sendLatest({ env: e, now: new Date(T + 3600_000), fetch: r.f })).sent, 'b-1');
    go();
    const { value, err } = await a;
    assert.deepEqual(value, { outlived: '2026-W51' });
    assert.match(JSON.parse(err[0]).alert, /outlived its claim/);
    assert.deepEqual(r.sends, ['b-1'], 'one broadcast sent');
    assert.deepEqual(r.all.map((b) => b.id), ['b-1'], 'A’s draft deleted');
    assert.equal(e.LEDGER.state.week('2026-W51').status, 'sent');
  }
  // A's draft is made and read, then A stalls; its claim passes to another run before A would send: held() says no
  {
    const e = env();
    let go, stalled = false;
    const gate = new Promise((ok) => { go = ok; });
    const r = broadcasts(site);
    const f = async (url, init = {}) => {
      const res = await r.f(url, init);
      if ((init.method || 'GET') === 'GET' && /^\/broadcasts\/[^/]+$/.test(new URL(String(url)).pathname) && !stalled) { stalled = true; await gate; }
      return res;
    };
    e.LEDGER.setTime(T);
    const a = quiet(() => sendLatest({ env: e, now: new Date(T), fetch: f }));
    while (!stalled) await sleep(1);
    e.LEDGER.setTime(T + LEASE_MS);
    assert.equal(e.LEDGER.state.claim('2026-W51').state, 'claimed', 'another run takes the claim');
    go();
    assert.deepEqual((await a).value, { outlived: '2026-W51' });
    assert.ok(!r.calls.some((c) => c.path.endsWith('/send')), 'nothing sent');
    assert.equal(r.all.length, 0, 'its draft deleted');
  }
  // the same, with no other run yet: the lease ran out, so it isn't held; the claim is given back for the next run
  {
    const e = env();
    let go, stalled = false;
    const gate = new Promise((ok) => { go = ok; });
    const r = broadcasts(site);
    const f = async (url, init = {}) => {
      const res = await r.f(url, init);
      if ((init.method || 'GET') === 'GET' && /^\/broadcasts\/[^/]+$/.test(new URL(String(url)).pathname) && !stalled) { stalled = true; await gate; }
      return res;
    };
    e.LEDGER.setTime(T);
    const a = quiet(() => sendLatest({ env: e, now: new Date(T), fetch: f }));
    while (!stalled) await sleep(1);
    e.LEDGER.setTime(T + LEASE_MS);
    go();
    assert.deepEqual((await a).value, { outlived: '2026-W51' });
    assert.ok(!r.calls.some((c) => c.path.endsWith('/send')));
    assert.equal(e.LEDGER.state.week('2026-W51').claim, null);
    assert.equal((await sendLatest({ env: e, now: new Date(T + 3600_000), fetch: r.f })).sent, 'b-2');
  }
});

test('sending: only the newest issue goes, an older one never after a newer one, and an old one not at all', async () => {
  // both published (the list switched on late): the newest goes, and the older one never does
  const e = env();
  const r = broadcasts(pages([ISSUE, W52]));
  assert.deepEqual(await sendLatest({ env: e, now: new Date('2026-12-22T20:17:00Z'), fetch: r.f }), { sent: 'b-1', week: '2026-W52', status: 'sent' });
  assert.ok(r.calls[1].body.name.startsWith('Commons Wire 2026-W52'));
  // W52 taken down from the site: W51 is the newest again, but a newer issue went, so it never goes
  const later = broadcasts(pages([ISSUE]));
  assert.deepEqual(await sendLatest({ env: e, now: new Date('2026-12-22T21:17:00Z'), fetch: later.f }), { skipped: 'a newer issue was sent', week: '2026-W51', newest: '2026-W52' });
  assert.equal(later.calls.length, 0);
  assert.equal(e.LEDGER.state.week('2026-W51')?.status, undefined);
  // an issue dated more than NEWSLETTER_MAX_AGE_DAYS ago isn't sent
  assert.deepEqual(await sendLatest({ env: env(), now: new Date('2027-01-05T10:17:00Z'), fetch: broadcasts(pages([ISSUE])).f }), { skipped: 'too old to send', week: '2026-W51' });
  assert.equal((await sendLatest({ env: env({ NEWSLETTER_MAX_AGE_DAYS: '30' }), now: new Date('2027-01-05T10:17:00Z'), fetch: broadcasts(pages([ISSUE])).f })).sent, 'b-1');
});

test('sending: NEWSLETTER_FIRST_WEEK opens the list after an issue without sending it, for good; a malformed one stops every send (maxage.mjs)', async () => {
  const e = env({ NEWSLETTER_FIRST_WEEK: '2026-W52' });
  const r = broadcasts(pages([ISSUE]));
  assert.deepEqual(await sendLatest({ env: e, now: new Date(NOW), fetch: r.f }), { skipped: 'before NEWSLETTER_FIRST_WEEK', week: '2026-W51', first: '2026-W52' });
  assert.equal(r.calls.length, 0);
  assert.deepEqual(keys(e, 'week:'), []);
  // days later, whatever NEWSLETTER_MAX_AGE_DAYS says, W51 never goes; W52, once published, does
  assert.equal((await sendLatest({ env: { ...e, NEWSLETTER_MAX_AGE_DAYS: '30' }, now: new Date('2026-12-20T10:17:00Z'), fetch: r.f })).skipped, 'before NEWSLETTER_FIRST_WEEK');
  assert.deepEqual(r.sends, []);
  const next = broadcasts(pages([ISSUE, W52]));
  assert.deepEqual(await sendLatest({ env: e, now: new Date('2026-12-22T20:17:00Z'), fetch: next.f }), { sent: 'b-1', week: '2026-W52', status: 'sent' });
  // anything but a week stops the send before the site is read, and says so
  for (const bad of ['W52', '2026-52', '2026-W5', 'next']) {
    const w = broadcasts(pages([ISSUE]));
    const { value, err } = await quiet(() => sendLatest({ env: env({ NEWSLETTER_FIRST_WEEK: bad }), now: new Date(NOW), fetch: w.f }));
    assert.deepEqual(value, { refused: 'NEWSLETTER_FIRST_WEEK is not a week' }, bad);
    assert.equal(w.pages.length + w.calls.length, 0);
    assert.match(JSON.parse(err[0]).alert, /NEWSLETTER_FIRST_WEEK/);
  }
  // the README no longer opens the list with a one-day window (a skip for age isn't recorded); wrangler.toml has the var
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  assert.ok(!/NEWSLETTER_MAX_AGE_DAYS = "1"/.test(readme));
  assert.match(readme, /NEWSLETTER_FIRST_WEEK/);
  assert.match(readFileSync(join(ROOT, 'email/wrangler.toml'), 'utf8'), /^NEWSLETTER_FIRST_WEEK = ""$/m);
});

test('sending: only this segment’s broadcasts count, and only the Worker’s own drafts are deleted (handmade.mjs)', async () => {
  const name = 'Commons Wire 2026-W51: test to me';
  const go = async (existing) => {
    const e = env();
    const r = broadcasts(pages([ISSUE]), { existing });
    const { value, err } = await quiet(() => sendLatest({ env: e, now: new Date(NOW), fetch: r.f }));
    return { e, r, value, err };
  };
  // (a) a test sent to another segment, named for the week (even with the marker): not this list's send
  for (const n of [name, `Commons Wire 2026-W51 ${AUTO}: copy`]) {
    const a = await go([{ id: 'test-1', name: n, segment_id: 'seg-test', status: 'sent' }]);
    assert.equal(a.value.sent, 'b-1', n);
    assert.deepEqual(a.r.sends, ['b-1']);
  }
  // (b) drafts made by hand, in another segment or this one, are left alone
  const b = await go([{ id: 'mine', name: 'Commons Wire 2026-W51: for the partner list', segment_id: 'seg-partners', status: 'draft' }, { id: 'mine-2', name: 'Commons Wire 2026-W51: a draft of my own', status: 'draft' }]);
  assert.equal(b.value.sent, 'b-1');
  assert.ok(!b.r.calls.some((c) => c.method === 'DELETE'));
  assert.ok(b.r.all.some((x) => x.id === 'mine') && b.r.all.some((x) => x.id === 'mine-2'));
  // (c) one canceled by hand, in another segment or (without the marker) in this one, doesn't stop the week
  const c = await go([{ id: 'x', name: 'Commons Wire 2026-W51: try', segment_id: 'seg-test', status: 'canceled' }, { id: 'y', name: 'Commons Wire 2026-W51: try', status: 'canceled' }]);
  assert.equal(c.value.sent, 'b-1');
  assert.equal(c.err.length, 0);
  // one sent by hand to this segment, named for the week, reached the list: it counts, and nothing more goes
  const d = await go([{ id: 'by-hand', name: 'Commons Wire 2026-W51: Who keeps the pool', status: 'sent' }]);
  assert.deepEqual(d.value, { alreadyLeft: 'by-hand', week: '2026-W51', status: 'sent' });
  assert.deepEqual(d.r.sends, []);
  // the segment by its older name (audience_id) is read the same way
  const f = await go([{ id: 'old-api', name: `Commons Wire 2026-W51 ${AUTO}: x`, segment_id: undefined, audience_id: 'seg-other', status: 'sent' }]);
  assert.equal(f.value.sent, 'b-1');
  const g = await go([{ id: 'old-api', name: `Commons Wire 2026-W51 ${AUTO}: x`, segment_id: undefined, audience_id: 'seg-1', status: 'sent' }]);
  assert.equal(g.value.alreadyLeft, 'old-api');
  // a draft the ledger noted is the Worker's own, whatever its name: deleted
  const e = env();
  e.LEDGER.state.release('2026-W51', e.LEDGER.state.claim('2026-W51').at);
  e.LEDGER.storage.put('week:2026-W51', { ...e.LEDGER.storage.get('week:2026-W51'), draft: 'noted' });
  const r = broadcasts(pages([ISSUE]), { existing: [{ id: 'noted', name: 'Commons Wire 2026-W51: made before the marker', status: 'draft' }] });
  assert.equal((await sendLatest({ env: e, now: new Date(NOW), fetch: r.f })).sent, 'b-1');
  assert.deepEqual(r.list().slice(0, 2), ['GET /broadcasts', 'DELETE /broadcasts/noted']);
  // the name: the marker, the week, the title, at most 70 characters
  assert.equal(broadcastName('2026-W51', 'Who\nkeeps  the pool'), `Commons Wire 2026-W51 ${AUTO}: Who keeps the pool`);
  assert.equal(broadcastName('2026-W51', 'x'.repeat(100)).length, 70);
});

test('sending: the broadcast list is read no further back than the issue’s date, not the whole account (misc: the 2,000 cap)', async () => {
  // 2,500 older broadcasts of other lists: the first page ends before the issue's date, so it's the only one read
  const old = Array.from({ length: 2500 }, (_, i) => ({ id: `o-${i}`, name: `autonomist ${i}`, segment_id: 'seg-other', status: 'sent', created_at: '2026-11-01 09:00:00.123456+00' }));
  const r = broadcasts(pages([ISSUE]), { existing: old });
  assert.equal((await sendLatest({ env: env(), now: new Date(NOW), fetch: r.f })).sent, 'b-1');
  assert.equal(r.calls.filter((c) => c.path === '/broadcasts' && c.method === 'GET').length, 1);
  // this week's, on the third page, under 250 newer ones from this week: read on until it's found
  const recent = Array.from({ length: 250 }, (_, i) => ({ id: `n-${i}`, name: `autonomist ${i}`, segment_id: 'seg-other', status: 'sent', created_at: '2026-12-16 09:00:00+00' }));
  const r2 = broadcasts(pages([ISSUE]), { existing: [...old.slice(0, 5), { id: 'ours', name: `Commons Wire 2026-W51 ${AUTO}: x`, status: 'sent', created_at: '2026-12-15 20:00:00+00' }, ...recent] });
  assert.deepEqual(await sendLatest({ env: env(), now: new Date(NOW), fetch: r2.f }), { alreadyLeft: 'ours', week: '2026-W51', status: 'sent' });
  assert.equal(r2.calls.filter((c) => c.path === '/broadcasts').length, 3);
  // a created_at that can't be read stops nothing: the list is read on, and more than 2,000 fails closed
  const unread = Array.from({ length: 2100 }, (_, i) => ({ id: `u-${i}`, name: `x ${i}`, segment_id: 'seg-other', status: 'sent', created_at: 'yesterday' }));
  const r3 = broadcasts(pages([ISSUE]), { existing: unread });
  const e3 = env();
  await assert.rejects(sendLatest({ env: e3, now: new Date(NOW), fetch: r3.f }), /more than 2000 broadcasts/);
  assert.deepEqual(r3.sends, []);
  assert.equal(e3.LEDGER.state.week('2026-W51').claim, null, 'the claim given back');
});

test('the cron tidies the ledger and sends through sendLatest, and logs no address', async () => {
  const e = env();
  const old = Date.parse('2026-12-13T09:00:00Z');
  e.LEDGER.state.admit({ day: '2026-12-13', visitor: 'v', inbox: 'i', siteCap: 9, visitorCap: 9, tokenHash: 'h', sealed: await seal('A'.repeat(43), 'a@b.org'), expires: old + 2 * 86400_000 });
  const realFetch = globalThis.fetch;
  globalThis.fetch = broadcasts(pages([ISSUE])).f;
  let logged;
  try {
    ({ out: logged } = await quiet(async () => {
      const waits = [];
      await worker.scheduled({ scheduledTime: NOW }, e, { waitUntil: (p) => waits.push(p) });
      await Promise.all(waits);
    }));
  } finally { globalThis.fetch = realFetch; }
  assert.equal(e.LEDGER.state.week('2026-W51').status, 'sent');
  assert.deepEqual(keys(e, 'pending:'), []);
  assert.deepEqual(keys(e, 'count:'), []);
  assert.deepEqual(logged.map((l) => JSON.parse(l).step), ['cleanup', 'send']);
  assert.deepEqual(JSON.parse(logged[0]), { worker: 'commons-wire-email', step: 'cleanup', pending: 1, counts: 3 });
  assert.equal(JSON.parse(logged[1]).week, '2026-W51');
  assert.ok(logged.every((l) => !/@/.test(l)));
  assert.equal(scrub('Resend 422: from wire@example.org is not verified'), 'Resend 422: from [address] is not verified');
  assert.equal(scrub('GET /contacts/a%40b.org?x=1 failed'), 'GET /contacts/[address]?x=1 failed', 'URL-encoded too');
  // the cleanup runs even while the list isn't open, and the send then does nothing
  const closed = env({ RESEND_API_KEY: '' });
  closed.LEDGER.state.admit({ day: '2026-12-13', visitor: 'v', inbox: 'i', siteCap: 9, visitorCap: 9, tokenHash: 'h', sealed: {}, expires: old });
  const { out } = await quiet(() => worker.scheduled({ scheduledTime: NOW }, closed, { waitUntil() {} }));
  assert.equal(stored(closed).length, 0);
  assert.match(out.at(-1), /not configured/);
});

// ── The ledger ──────────────────────────────────────────────────────────────────────────────────────────────────────

test('the ledger: admit checks the site, then the visitor, then the inbox, and counts in one step', () => {
  const s = ledger().state;
  const a = (o) => s.admit({ day: 'd', visitor: 'v', inbox: 'i', siteCap: 2, visitorCap: 3, tokenHash: `h-${Math.random()}`, sealed: {}, expires: 1, ...o });
  assert.deepEqual(a({}), { send: true, attempt: 1 });
  assert.deepEqual(a({}), { asked: true }, 'one per inbox; the visitor is counted');
  assert.deepEqual(a({ inbox: 'j' }), { send: true, attempt: 1 });
  assert.deepEqual(a({ inbox: 'k' }), { cap: 'site' });
  assert.deepEqual(a({ inbox: 'k', day: 'e' }), { send: true, attempt: 1 }, 'a new day');
  for (const inbox of ['l', 'm']) assert.deepEqual(a({ inbox, day: 'e', siteCap: 9 }), { send: true, attempt: 1 });
  assert.deepEqual(a({ inbox: 'n', day: 'e', siteCap: 9 }), { cap: 'visitor' }, 'three from this visitor today');
  assert.equal(s.kv.get('count:e:site'), 3, 'a visitor over its limit spends none of the site’s');
});

test('the ledger: a refusal undoes its own attempt only (the mark, the site’s count, the pending address), and the next attempt is numbered on', () => {
  const s = ledger().state;
  const a = (o) => s.admit({ day: 'd', visitor: 'v', inbox: 'i', siteCap: 9, visitorCap: 9, sealed: {}, expires: 1, ...o });
  assert.deepEqual(a({ tokenHash: 'h1' }), { send: true, attempt: 1 });
  assert.equal(s.refused({ day: 'd', inbox: 'i', tokenHash: 'h1', attempt: 1 }), true);
  assert.equal(s.kv.get('count:d:i:i'), -1);
  assert.equal(s.kv.get('count:d:site'), 0);
  assert.equal(s.kv.get('pending:h1'), undefined);
  assert.equal(s.refused({ day: 'd', inbox: 'i', tokenHash: 'h1', attempt: 1 }), false, 'twice gives back nothing more');
  assert.equal(s.kv.get('count:d:site'), 0);
  assert.deepEqual(a({ tokenHash: 'h2' }), { send: true, attempt: 2 });
  assert.equal(s.refused({ day: 'd', inbox: 'i', tokenHash: 'h-stale', attempt: 1 }), false, 'a stale refusal leaves the live attempt marked');
  assert.equal(s.kv.get('count:d:i:i'), 2);
  assert.equal(s.kv.get('count:d:site'), 1);
  assert.deepEqual(a({ tokenHash: 'h3' }), { asked: true });
  assert.equal(s.kv.get('count:d:v:v'), 3, 'every attempt counts against the visitor');
});

test('the ledger: one Confirm press takes a pending confirmation at a time; a failed press gives it back; a stuck one lapses', () => {
  const s = ledger().state;
  s.admit({ day: 'd', visitor: 'v', inbox: 'i', siteCap: 9, visitorCap: 9, tokenHash: 'h', sealed: { iv: 'x', data: 'y' }, expires: 10_000_000 });
  const first = s.take('h', 1000);
  assert.deepEqual(first, { sealed: { iv: 'x', data: 'y' }, at: 1000 });
  assert.deepEqual(s.take('h', 1001), { busy: true });
  assert.equal(s.putBack('h', 999), false, 'only the press that took it');
  assert.equal(s.putBack('h', 1000), true);
  assert.deepEqual(s.take('h', 2000), { sealed: { iv: 'x', data: 'y' }, at: 2000 });
  assert.deepEqual(s.take('h', 2000 + TAKE_MS - 1), { busy: true });
  assert.equal(s.take('h', 2000 + TAKE_MS).at, 2000 + TAKE_MS, 'a press that died lets go after TAKE_MS');
  assert.equal(s.take('h', 10_000_000), null, 'expired');
  assert.equal(s.kv.get('pending:h'), undefined);
  assert.equal(s.take('nothing', 0), null);
});

test('the ledger: claims are timed by its own clock; noteDraft, record and held need the claim; a run that outlived its claim doesn’t free a newer run’s', () => {
  const l = ledger();
  const s = l.state;
  l.setTime(0);
  assert.deepEqual(s.claim('2026-W51'), { state: 'claimed', tries: 1, at: 0 });
  assert.equal(s.noteDraft('2026-W51', 0, 'd-1'), true);
  l.setTime(LEASE_MS - 1);
  assert.equal(s.claim('2026-W51').state, 'busy');
  assert.equal(s.held('2026-W51', 0), true);
  l.setTime(LEASE_MS);
  assert.equal(s.held('2026-W51', 0), false, 'a lease that has run out isn’t held, even before another run claims');
  const newer = s.claim('2026-W51');
  assert.deepEqual(newer, { state: 'claimed', tries: 2, at: LEASE_MS, draft: 'd-1' }, 'the noted draft is handed on');
  assert.equal(s.release('2026-W51', 0), false, 'the old run lets go of nothing');
  assert.equal(s.noteDraft('2026-W51', 0, 'd-old'), false);
  assert.equal(s.record('2026-W51', 0, 'sent', 'd-old'), false);
  assert.equal(s.held('2026-W51', 0), false);
  assert.equal(s.week('2026-W51').claim, LEASE_MS);
  assert.equal(s.week('2026-W51').draft, 'd-1');
  assert.equal(s.held('2026-W51', LEASE_MS), true);
  assert.equal(s.release('2026-W51', LEASE_MS), true);
  l.setTime(2 * LEASE_MS);
  const w52 = s.claim('2026-W52');
  assert.equal(s.record('2026-W52', w52.at, 'sent', 'b-52'), true);
  assert.equal(s.record('2026-W52', w52.at, 'sent', 'b-52'), false, 'once');
  assert.deepEqual(s.claim('2026-W51'), { state: 'newer', newest: '2026-W52' });
  assert.deepEqual(s.claim('2026-W52'), { state: 'sent', status: 'sent' });
  assert.equal(s.week('2026-W52').done, 2 * LEASE_MS);
});

test('the ledger: a week that lapsed after failed tries is reported once, not while a run holds it, and a new claim clears it', () => {
  const l = ledger();
  const s = l.state;
  l.setTime(0);
  assert.equal(s.lapse('2026-W51'), null, 'never tried');
  const c = s.claim('2026-W51');
  assert.equal(s.lapse('2026-W51'), null, 'a run holds it');
  s.release('2026-W51', c.at);
  assert.deepEqual(s.lapse('2026-W51'), { tries: 1 });
  assert.equal(s.lapse('2026-W51'), null, 'once');
  const again = s.claim('2026-W51');
  assert.equal(s.week('2026-W51').lapsed, undefined);
  s.record('2026-W51', again.at, 'sent', 'b');
  assert.equal(s.lapse('2026-W51'), null, 'sent');
});

test('the ledger: cleanup removes expired confirmations and counters from before yesterday, and keeps the rest', () => {
  const e = env();
  const s = e.LEDGER.state;
  const now = Date.parse('2026-12-16T12:00:00Z');
  for (const [day, h, expires] of [['2026-12-14', 'old', now - 1], ['2026-12-15', 'yday', now + 1], ['2026-12-16', 'today', now + 2]]) {
    s.admit({ day, visitor: 'v', inbox: `i-${h}`, siteCap: 9, visitorCap: 9, tokenHash: h, sealed: {}, expires });
  }
  s.record('2026-W40', s.claim('2026-W40').at, 'sent', 'b');
  assert.deepEqual(s.cleanup(now), { pending: 1, counts: 3 });
  assert.deepEqual(keys(e, 'pending:').sort(), ['pending:today', 'pending:yday']);
  assert.ok(keys(e, 'count:').every((k) => !k.startsWith('count:2026-12-14')));
  assert.equal(keys(e, 'count:').length, 6);
  assert.deepEqual(keys(e, 'week:'), ['week:2026-W40'], 'what was sent is kept for good');
});

test('the ledger: main.js exports the Worker and the Ledger class only, and the class carries every method over RPC', () => {
  const src = readFileSync(join(ROOT, 'email/main.js'), 'utf8');
  assert.match(src, /^import \{ DurableObject \} from 'cloudflare:workers'$/m);
  assert.deepEqual(src.match(/^export .*$/gm), ['export class Ledger extends DurableObject {', 'export default handlers']);
  assert.match(src, /this\.state = new LedgerState\(ctx\.storage\.kv\)/);
  const own = Object.getOwnPropertyNames(LedgerState.prototype).filter((n) => n !== 'constructor').sort();
  assert.deepEqual([...LEDGER_METHODS].sort(), own);
  for (const name of LEDGER_METHODS) {
    const m = src.match(new RegExp(`^  ${name}\\(([^)]*)\\) \\{ return this\\.state\\.${name}\\(([^)]*)\\) \\}$`, 'm'));
    assert.ok(m && m[1] === m[2], `Ledger.${name} delegates with its arguments`);
  }
  // one instance, by name
  const e = env();
  ledgerOf(e);
  assert.deepEqual(e.LEDGER.names, ['ledger']);
  const wrangler = readFileSync(join(ROOT, 'email/wrangler.toml'), 'utf8');
  assert.match(wrangler, /^main = "main\.js"$/m);
  assert.match(wrangler, /\[\[durable_objects\.bindings\]\]\nname = "LEDGER"\nclass_name = "Ledger"/);
  assert.match(wrangler, /\[\[migrations\]\]\ntag = "v1"\nnew_sqlite_classes = \["Ledger"\]/);
  assert.ok(!/kv_namespaces/.test(wrangler));
  assert.ok(wrangler.match(/^compatibility_date = "(\d{4}-\d{2}-\d{2})"$/m)[1] >= '2024-04-03', 'RPC to a Durable Object needs 2024-04-03 or later');
});

// ── The Worker's routes and pages ───────────────────────────────────────────────────────────────────────────────────

const assets = { fetch: async (req) => new Response(`<!DOCTYPE html><title>${new URL(req.url).pathname}</title>`, { headers: { 'Content-Type': 'text/html' } }) };
const O = 'https://wire.test';
const call = (e, url, init) => worker.fetch(new Request(url.startsWith('http') ? url : O + url, init), e, { waitUntil() {} });
const post = (e, url, body, { origin = O, headers = {} } = {}) => call(e, url, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });

test('routes: closed without config, open with it; POSTs only from the site, to its own host; a strict CSP and HSTS on every response', async () => {
  const base = { LEDGER: ledger(), ASSETS: assets, IP_SALT: 'salt', PUBLIC_ORIGIN: O };
  assert.deepEqual(await (await call(base, '/api/status')).json(), { open: false });
  assert.equal((await post(base, '/api/subscribe', { email: 'a@b.org' })).status, 503);
  assert.equal((await post(base, '/api/confirm', { token: 'A'.repeat(43) })).status, 503);
  const open = { ...base, RESEND_API_KEY: 'k', RESEND_SEGMENT_ID: 's', NEWSLETTER_FROM: 'a <a@b.org>' };
  assert.deepEqual(await (await call(open, '/api/status')).json(), { open: true });
  assert.equal((await post(open, '/api/subscribe', { email: 'a@b.org' }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await call(open, '/api/subscribe', { method: 'POST', body: '{}' })).status, 403, 'no Origin, no POST');
  // the same Worker on another host (its workers.dev address) is closed, even to its own pages' POSTs
  const other = 'https://commons-wire-email.example.workers.dev';
  assert.deepEqual(await (await call(open, `${other}/api/status`)).json(), { open: false });
  for (const origin of [other, O]) {
    assert.equal((await post(open, `${other}/api/subscribe`, { email: 'a@b.org', website: 'x' }, { origin })).status, 403);
    assert.equal((await post(open, `${other}/api/confirm`, { token: 'A'.repeat(43) }, { origin })).status, 403);
  }
  // the honeypot answers without calling Resend (there's no fetch to call)
  assert.equal((await post(open, '/api/subscribe', { email: 'a@b.org', website: 'x' })).status, 200);
  assert.equal((await post(open, '/api/subscribe', 'not json')).status, 400);
  assert.equal((await call(open, '/api/nothing')).status, 404);
  for (const res of [await call(open, '/'), await call(open, '/confirm/'), await call(open, '/api/status'), await call(open, '/api/nothing')]) {
    assert.equal(res.headers.get('Content-Security-Policy'), CSP);
    assert.equal(res.headers.get('Strict-Transport-Security'), 'max-age=31536000; includeSubDomains');
    assert.equal(res.headers.get('X-Frame-Options'), 'DENY');
  }
  assert.match(CSP, /script-src 'self';/);
  assert.ok(!/unsafe-inline|unsafe-eval/.test(CSP));
});

test('routes: POSTs over the visitor’s rate are refused (429) before the body is read, anything is sealed or the ledger is called', async () => {
  const touched = [];
  const watched = new Proxy({}, { get: (_, name) => async () => { touched.push(name); throw new Error('the ledger was called'); } });
  const keysSeen = [];
  let allow = 2;
  const API_LIMIT = { limit: async ({ key }) => { keysSeen.push(key); return { success: allow-- > 0 }; } };
  const open = { LEDGER: { idFromName: () => 'id', get: () => watched }, ASSETS: assets, IP_SALT: 'salt', PUBLIC_ORIGIN: O, RESEND_API_KEY: 'k', RESEND_SEGMENT_ID: 's', NEWSLETTER_FROM: 'a <a@b.org>', API_LIMIT };
  const ip = { 'CF-Connecting-IP': '2001:db8:1:2:3:4:5:6' };
  // within the rate: on to the honeypot (no ledger call) and the JSON check
  assert.equal((await post(open, '/api/subscribe', { email: 'a@b.org', website: 'x' }, { headers: ip })).status, 200);
  assert.equal((await post(open, '/api/confirm', 'not json', { headers: ip })).status, 400);
  // over it: refused, both routes, and the ledger is never reached
  for (const path of ['/api/subscribe', '/api/confirm']) {
    const res = await post(open, path, path === '/api/subscribe' ? { email: 'a@b.org' } : { token: 'A'.repeat(43) }, { headers: ip });
    assert.equal(res.status, 429, path);
    assert.match((await res.json()).error, /Too many requests/);
    assert.equal(res.headers.get('Content-Security-Policy'), CSP);
  }
  assert.deepEqual(touched, []);
  // keyed by the visitor's HMAC (the /64 for IPv6), never the address
  assert.equal(new Set(keysSeen).size, 1);
  assert.ok(/^[0-9a-f]{32}$/.test(keysSeen[0]) && !keysSeen[0].includes('2001'));
  // GET /api/status isn't limited
  assert.equal((await call(open, '/api/status')).status, 200);
  assert.equal(keysSeen.length, 4);
  // and the binding is in wrangler.toml
  const wrangler = readFileSync(join(ROOT, 'email/wrangler.toml'), 'utf8');
  assert.match(wrangler, /\[\[ratelimits\]\]\nname = "API_LIMIT"\nnamespace_id = "\d+"\nsimple = \{ limit = \d+, period = 60 \}/);
});

test('routes: a body over the limit is refused (413), by its Content-Length before it’s read, or as it streams; an error inside still answers with the headers (500)', async () => {
  const open = { LEDGER: ledger(), ASSETS: assets, IP_SALT: 'salt', PUBLIC_ORIGIN: O, RESEND_API_KEY: 'k', RESEND_SEGMENT_ID: 's', NEWSLETTER_FROM: 'a <a@b.org>' };
  let pulled = 0;
  const stream = (n) => new ReadableStream({ pull(c) { pulled++; if (pulled > n) c.close(); else c.enqueue(new TextEncoder().encode('x'.repeat(1000))); } }, { highWaterMark: 0 });
  const declared = await call(open, '/api/subscribe', { method: 'POST', headers: { Origin: O, 'Content-Length': '5000' }, body: stream(5), duplex: 'half' });
  assert.equal(declared.status, 413);
  assert.equal(pulled, 0, 'not read at all');
  pulled = 0;
  const undeclared = await call(open, '/api/subscribe', { method: 'POST', headers: { Origin: O }, body: stream(1000), duplex: 'half' });
  assert.equal(undeclared.status, 413);
  assert.ok(pulled < 10, `read no further than the limit (${pulled} chunks)`);
  assert.equal((await post(open, '/api/subscribe', 'x'.repeat(3000))).status, 413);
  // the ledger fails: a 500, with every security header
  const broken = { ...open, LEDGER: { idFromName: () => 'id', get: () => ({ admit: async () => { throw new Error('storage reset') } }) } };
  const { value: res, out } = await quiet(() => post(broken, '/api/subscribe', { email: 'a@b.org' }));
  assert.equal(res.status, 500);
  assert.equal(res.headers.get('Content-Security-Policy'), CSP);
  assert.equal(res.headers.get('Strict-Transport-Security'), 'max-age=31536000; includeSubDomains');
  assert.ok(out.every((l) => !/@/.test(l)));
  const page = await quiet(() => call({ ...open, ASSETS: { fetch: async () => { throw new Error('assets down') } } }, '/'));
  assert.equal(page.value.status, 500);
  assert.equal(page.value.headers.get('Content-Security-Policy'), CSP);
});

function filesUnder(dir) {
  return readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? filesUnder(join(dir, n)) : [join(dir, n)]));
}

test('worker.js exports only its handlers (the runtime reads every named export of the main module as an entrypoint)', async () => {
  assert.deepEqual(Object.keys(await import('../email/worker.js')), ['default']);
  assert.deepEqual(Object.keys(worker).sort(), ['fetch', 'scheduled']);
});

test('the pages: no inline script, style, style attribute or handler; scripts and styles are files that exist', () => {
  const pub = join(ROOT, 'email/public');
  const html = filesUnder(pub).filter((p) => p.endsWith('.html'));
  assert.ok(html.length >= 3);
  for (const p of html) {
    const page = readFileSync(p, 'utf8');
    assert.ok(!/<script(?![^>]*\ssrc=)[^>]*>/i.test(page), `${p}: inline script`);
    assert.ok(!/<style/i.test(page), `${p}: inline style`);
    assert.ok(!/\sstyle=/i.test(page), `${p}: style attribute`);
    assert.ok(!/\son[a-z]+=/i.test(page), `${p}: handler attribute`);
    for (const [, src] of page.matchAll(/(?:src|href)="(\/[^"]*\.(?:js|css))"/g)) assert.ok(statSync(join(pub, src)).isFile(), `${p}: ${src}`);
  }
  const signup = readFileSync(join(pub, 'index.html'), 'utf8');
  assert.ok(signup.includes('id="signup"') && signup.includes('name="website"') && signup.includes('class="hp"'));
  assert.match(signup, /every newsletter sent from the same Resend account/);
  assert.match(signup, /can’t be signed up again from this page|can't be signed up again from this page/);
  assert.ok(!/never restarts/.test(signup), 'no promise about other newsletters this page no longer keeps');
  assert.ok(readFileSync(join(pub, 'confirm/index.html'), 'utf8').includes('id="confirm-button"'));
});

test('the Pages site links to the sign-up page from its front page and every issue', () => {
  const link = 'href="https://commons-wire.jason-edelman.org/"';
  assert.ok(readFileSync(join(ROOT, 'index.html'), 'utf8').includes(link));
  assert.ok(readFileSync(join(ROOT, 'scripts/generate_index.py'), 'utf8').includes('BY_EMAIL = "https://commons-wire.jason-edelman.org/"'));
});
