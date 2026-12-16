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
import { sendLatest, readManifest, readSite, issueEmail, NOTICE_MARK } from '../email/send.js';
import { UNSUBSCRIBE, noTags } from '../email/resend.js';
import { inboxOf, inboxMark, sha256hex, ready, signupOpen, scrub, seal, unseal, CSP } from '../email/lib.js';
import { LedgerState, LEDGER_METHODS, LEASE_MS, ledgerOf } from '../email/ledger.js';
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
  const all = existing.map((b) => ({ segment_id: 'seg-1', ...b }));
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
      return [200, { object: 'list', has_more: from + limit < newestFirst.length, data: page.map(({ id, name, segment_id, status }) => ({ id, name, segment_id, status })) }];
    },
    'POST /broadcasts': (c) => {
      if (failCreate) return failCreate;
      const b = { id: `b-${++n}`, status: 'draft', ...c.body };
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
  // one idempotency key per inbox per UTC day: Resend itself won't send that inbox a second one today
  assert.equal(c.headers['Idempotency-Key'], `confirm/${await inboxMark(e, 'a@b.org')}/2026-12-16`);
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

test('sign-up: a refused send forgets the address but keeps the inbox’s mark; one that may have gone keeps its link', async () => {
  const day2 = NOW + 86400_000;
  // refused (4xx): nothing was sent, so nothing is pending; the inbox gets no second confirmation today
  const bad = fake({ 'POST /emails': [422, { name: 'validation_error', message: 'The from domain is not verified: wire@example.org' }] });
  const e = env();
  const { value: out, out: logged } = await quiet(() => subscribe({ env: e, body: { email: 'z@b.org' }, visitor: 'v', fetch: bad.f, now: NOW }));
  assert.equal(out.status, 502);
  assert.match(out.body.error, /may not have been sent/);
  assert.equal(keys(e, 'pending:').length, 0);
  assert.equal(keys(e, 'count:2026-12-16:i:').length, 1, 'the mark stays');
  assert.equal(logged.length, 1);
  assert.ok(!/@/.test(logged[0]), `no address in the log: ${logged[0]}`);
  const good = fake({ 'POST /emails': [200, { id: 'em' }] });
  assert.equal((await subscribe({ env: e, body: { email: 'z@b.org' }, visitor: 'w', fetch: good.f, now: NOW })).status, 200);
  assert.equal(good.calls.length, 0, 'not again today');
  assert.equal((await subscribe({ env: e, body: { email: 'z@b.org' }, visitor: 'w', fetch: good.f, now: day2 })).status, 200);
  assert.equal(good.calls.length, 1, 'tomorrow, yes');
  // a 5xx or no answer: the email may have gone, so its link keeps working
  for (const route of [[503, { message: 'unavailable' }], { throws: 'connection reset' }]) {
    const e2 = env();
    const r = fake({ 'POST /emails': route });
    const { value } = await quiet(() => subscribe({ env: e2, body: { email: 'z@b.org' }, visitor: 'v', fetch: r.f }));
    assert.equal(value.status, 502);
    assert.equal(keys(e2, 'pending:').length, 1);
    assert.equal(keys(e2, 'count:').filter((k) => k.includes(':i:')).length, 1);
  }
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
  assert.equal((await confirm({ env: e, body: { token: t }, fetch: r.f })).status, 400);
  assert.equal(r.calls.length, 5);
  assert.equal((await confirm({ env: env({ RESEND_SEGMENT_ID: '' }), body: { token: t }, fetch: r.f })).status, 503);
});

test('confirm: the address goes into every path encoded', async () => {
  const email = 'a/b?c#d%e+f@b.org';
  const e = env();
  const t = await pendingToken(e, email);
  const r = contact({ path: encodeURIComponent(email), exists: false });
  assert.equal((await confirm({ env: e, body: { token: t }, fetch: r.f })).status, 200, JSON.stringify(r.calls));
  assert.equal(r.calls[0].path, '/contacts/a%2Fb%3Fc%23d%25e%2Bf%40b.org');
  assert.equal(r.calls[0].search, '');
  assert.deepEqual(r.calls[1].body, { email });
});

test('confirm: an existing contact is added to the segment, once; one in it already changes nothing', async () => {
  const e1 = env();
  const r1 = contact({ segments: ['seg-1'] });
  assert.equal((await confirm({ env: e1, body: { token: await pendingToken(e1) }, fetch: r1.f })).status, 200);
  assert.deepEqual(r1.list(), ['GET /contacts/a%40b.org', 'GET /contacts/c-1/segments']);
  // in another list's segment: added here, and nothing else is touched
  const e2 = env();
  const r2 = contact({ segments: ['seg-other'] });
  assert.equal((await confirm({ env: e2, body: { token: await pendingToken(e2) }, fetch: r2.f })).status, 200);
  assert.deepEqual(r2.list(), ['GET /contacts/a%40b.org', 'GET /contacts/c-1/segments', 'POST /contacts/c-1/segments/seg-1']);
  // its segments over more than one page: read on until this one is found
  const e3 = env();
  const r3 = contact({ segments: ['s-a', 's-b', 's-c', 'seg-1'], pageSize: 2 });
  assert.equal((await confirm({ env: e3, body: { token: await pendingToken(e3) }, fetch: r3.f })).status, 200);
  assert.deepEqual(r3.list(), ['GET /contacts/a%40b.org', 'GET /contacts/c-1/segments', 'GET /contacts/c-1/segments']);
  assert.equal(r3.calls[2].query.after, 's-b');
  // created by someone else between reading and creating (a conflict): read again and handled the same way
  const e4 = env();
  let reads = 0;
  const race = fake({ 'GET /contacts/a%40b.org': () => (reads++ ? [200, { id: 'c-1', unsubscribed: false }] : [404, {}]), 'POST /contacts': [409, { name: 'conflict' }], 'GET /contacts/c-1/segments': [200, { data: [] }], 'POST /contacts/c-1/segments/seg-1': [200, {}] });
  assert.equal((await confirm({ env: e4, body: { token: await pendingToken(e4) }, fetch: race.f })).status, 200, JSON.stringify(race.calls));
});

test('confirm: an address that unsubscribed is never signed up again from this page, nothing in Resend is changed, and the page says why', async () => {
  // unsubscribed: true, and a contact read back without the flag (nothing is assumed)
  for (const unsubscribed of [true, undefined]) {
    const e = env();
    const t = await pendingToken(e);
    const r = contact({ unsubscribed, segments: ['seg-other'] });
    const { value: out, out: logged } = await quiet(() => confirm({ env: e, body: { token: t }, fetch: r.f }));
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
    assert.equal((await quiet(() => confirm({ env: e, body: { token: t }, fetch: r.f }))).value.status, 502);
    assert.equal(keys(e, 'pending:').length, 1);
  }
  const e = env();
  const t = await pendingToken(e, 'a@b.org', NOW);
  const r = contact();
  assert.equal((await confirm({ env: e, body: { token: t }, fetch: r.f, now: NOW + 2 * 86400_000 + 1 })).status, 400);
  assert.equal(keys(e, 'pending:').length, 0);
  assert.equal(r.calls.length, 0);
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
  assert.ok(b.name.length <= 70 && b.name.startsWith('Commons Wire 2026-W51: '), b.name);
  assert.ok(b.subject.startsWith('Commons Wire: Who keeps the pool'));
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
  const r = broadcasts(pages([ISSUE]), { existing: [{ id: 'b-old', name: 'Commons Wire 2026-W51: An earlier title', status: 'draft', html: 'stale' }] });
  const out = await sendLatest({ env: e, now: new Date(NOW), fetch: r.f });
  assert.deepEqual(out, { sent: 'b-1', week: '2026-W51', status: 'sent' });
  assert.deepEqual(r.list(), ['GET /broadcasts', 'DELETE /broadcasts/b-old', 'POST /broadcasts', 'GET /broadcasts/b-1', 'POST /broadcasts/b-1/send']);
  assert.ok(!r.all.some((b) => b.id === 'b-old'));
  assert.ok(r.calls[2].body.html.includes(ISSUE.title.replace(/'/g, '&#39;')) || r.calls[2].body.html.includes(ISSUE.title));
  // a draft that can't be deleted stops the run: no second draft, and the claim is given back
  const e2 = env();
  const r2 = broadcasts(pages([ISSUE]), { existing: [{ id: 'b-old', name: 'Commons Wire 2026-W51: x', status: 'draft' }] });
  const del = r2.f;
  const f = async (url, init = {}) => (init.method === 'DELETE' ? new Response(JSON.stringify({ name: 'internal_server_error' }), { status: 500 }) : del(url, init));
  await assert.rejects(sendLatest({ env: e2, now: new Date(NOW), fetch: f }), /delete: Resend 500/);
  assert.ok(!r2.calls.some((c) => c.method === 'POST'));
  assert.equal(e2.LEDGER.state.week('2026-W51').claim, null);
});

test('sending: statuses are what Resend says; left ones are recorded, canceled, failed or unknown ones recorded and raised for a person', async () => {
  for (const status of ['queued', 'scheduled', 'sending', 'sent']) {
    const e = env();
    const r = broadcasts(pages([ISSUE]), { existing: [{ id: 'b-old', name: 'Commons Wire 2026-W51: x', status }] });
    const { value, err } = await quiet(() => sendLatest({ env: e, now: new Date(NOW), fetch: r.f }));
    assert.deepEqual(value, { alreadyLeft: 'b-old', week: '2026-W51', status });
    assert.equal(err.length, 0);
    assert.equal(e.LEDGER.state.week('2026-W51').status, status);
  }
  for (const status of ['canceled', 'failed', 'paused']) {
    const e = env();
    const r = broadcasts(pages([ISSUE]), { existing: [{ id: 'b-old', name: 'Commons Wire 2026-W51: x', status }] });
    const { value, err } = await quiet(() => sendLatest({ env: e, now: new Date(NOW), fetch: r.f }));
    assert.deepEqual(value, { stopped: 'b-old', week: '2026-W51', status });
    assert.equal(err.length, 1);
    assert.match(err[0], /a person should look at it/);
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

test('sending: a failed try gives its claim back; a live claim is busy for 15 minutes; four tries at most', async () => {
  const site = pages([ISSUE]);
  const e = env();
  const bad = broadcasts(site, { failCreate: [422, { name: 'validation_error', message: 'The domain is not verified' }] });
  const at = (h, m = 17) => new Date(`2026-12-16T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`);
  await assert.rejects(sendLatest({ env: e, now: at(13), fetch: bad.f }), /create: Resend 422 validation_error/);
  assert.equal(e.LEDGER.state.week('2026-W51').claim, null);
  for (const h of [14, 15, 16]) await assert.rejects(sendLatest({ env: e, now: at(h), fetch: bad.f }));
  assert.deepEqual(await sendLatest({ env: e, now: at(17), fetch: bad.f }), { gaveUp: '2026-W51', tries: 4 });
  assert.equal(bad.calls.filter((c) => c.method === 'POST').length, 4);
  // a run that died holding its claim: the next run within 15 minutes is busy, and one after that goes on
  const e2 = env();
  e2.LEDGER.state.claim('2026-W51', at(14, 0).getTime());
  const good = broadcasts(site);
  assert.deepEqual(await sendLatest({ env: e2, now: at(14, 14), fetch: good.f }), { busy: '2026-W51' });
  assert.equal(good.calls.length, 0);
  assert.equal((await sendLatest({ env: e2, now: new Date(at(14, 0).getTime() + LEASE_MS), fetch: good.f })).sent, 'b-1');
  assert.equal(e2.LEDGER.state.week('2026-W51').tries, 2);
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
  assert.deepEqual(a({}), { send: true });
  assert.deepEqual(a({}), { asked: true }, 'one per inbox; the visitor is counted');
  assert.deepEqual(a({ inbox: 'j' }), { send: true });
  assert.deepEqual(a({ inbox: 'k' }), { cap: 'site' });
  assert.deepEqual(a({ inbox: 'k', day: 'e' }), { send: true }, 'a new day');
  for (const inbox of ['l', 'm']) assert.deepEqual(a({ inbox, day: 'e', siteCap: 9 }), { send: true });
  assert.deepEqual(a({ inbox: 'n', day: 'e', siteCap: 9 }), { cap: 'visitor' }, 'three from this visitor today');
  assert.equal(s.kv.get('count:e:site'), 3, 'a visitor over its limit spends none of the site’s');
});

test('the ledger: claims, and a run that outlived its claim doesn’t free a newer run’s', () => {
  const s = ledger().state;
  assert.equal(s.claim('2026-W51', 0).state, 'claimed');
  assert.equal(s.claim('2026-W51', LEASE_MS - 1).state, 'busy');
  const newer = s.claim('2026-W51', LEASE_MS);
  assert.deepEqual(newer, { state: 'claimed', tries: 2, at: LEASE_MS });
  assert.equal(s.release('2026-W51', 0), false, 'the old run lets go of nothing');
  assert.equal(s.week('2026-W51').claim, LEASE_MS);
  assert.equal(s.release('2026-W51', LEASE_MS), true);
  s.record('2026-W52', 'sent', 'b-52', 1);
  assert.deepEqual(s.claim('2026-W51', 2 * LEASE_MS), { state: 'newer', newest: '2026-W52' });
  assert.deepEqual(s.claim('2026-W52', 2 * LEASE_MS), { state: 'sent', status: 'sent' });
});

test('the ledger: cleanup removes expired confirmations and counters from before yesterday, and keeps the rest', () => {
  const e = env();
  const s = e.LEDGER.state;
  const now = Date.parse('2026-12-16T12:00:00Z');
  for (const [day, h, expires] of [['2026-12-14', 'old', now - 1], ['2026-12-15', 'yday', now + 1], ['2026-12-16', 'today', now + 2]]) {
    s.admit({ day, visitor: 'v', inbox: `i-${h}`, siteCap: 9, visitorCap: 9, tokenHash: h, sealed: {}, expires });
  }
  s.record('2026-W40', 'sent', 'b', 0);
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
