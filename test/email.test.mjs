// The email list (email/): sign-up, confirm and sending, through Resend. No network: Resend and the Pages site are
// fakes that record each call. Ported from autonomist's test/newsletter.test.mjs, with its strictKV.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strictKV, memoryKV, fixture } from './helpers.mjs';
import { subscribe, confirm, confirmationEmail } from '../email/signup.js';
import { sendLatest, readManifest, issueEmail, NOTICE_MARK } from '../email/send.js';
import { UNSUBSCRIBE, noTags } from '../email/resend.js';
import { inboxOf, sha256hex, ready, signupOpen, scrub, CSP } from '../email/lib.js';
import worker from '../email/worker.js';
import { loadIssue, issueEmail as renderEmail, issueText as renderText, manifest, NOTICE_MARK as RENDER_MARK } from '../scripts/render.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SITE = 'https://jedelman.github.io/commons-wire/';
const env = (extra = {}) => ({ KV: strictKV(), IP_SALT: 'salt', RESEND_API_KEY: 're_test', RESEND_SEGMENT_ID: 'seg-1', NEWSLETTER_FROM: 'Commons Wire <wire@example.org>', PUBLIC_ORIGIN: 'https://wire.test', ...extra });
const noSleep = async () => {};

/**
 * A fake for every outside call: Resend answers by method and path (from `routes`), the Pages site from `site` (a map
 * of URL to body). Every call is kept, Resend's in `calls` and the site's in `pages`.
 */
function fake(routes = {}, site = {}) {
  const calls = [], pages = [];
  const f = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.hostname !== 'api.resend.com') {
      pages.push(String(url));
      const body = site[String(url)];
      return body === undefined ? new Response('Not found', { status: 404 }) : new Response(body, { status: 200 });
    }
    const call = { method: init.method || 'GET', path: u.pathname, search: u.search, headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const key = `${call.method} ${call.path}`;
    const route = routes[key] ?? Object.entries(routes).find(([k]) => new RegExp(`^${k}$`).test(key))?.[1];
    const [status, data] = typeof route === 'function' ? route(call) : route || [200, { id: 'x' }];
    return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
  };
  return { f, calls, pages };
}

// ── Signing up ──────────────────────────────────────────────────────────────────────────────────────────────────────

test('sign-up: off without the KV binding, the key, the segment, the sender or the salt; nothing is sent', async () => {
  const { f, calls } = fake();
  for (const missing of ['KV', 'RESEND_API_KEY', 'RESEND_SEGMENT_ID', 'NEWSLETTER_FROM', 'IP_SALT']) {
    const e = env({ [missing]: missing === 'KV' ? undefined : '' });
    const r = await subscribe({ env: e, body: { email: 'a@b.org' }, visitor: 'v', fetch: f, sleep: noSleep });
    assert.equal(r.status, 503, missing);
    assert.equal(signupOpen(e), false);
  }
  assert.equal(ready(env({ IP_SALT: '' })), true, 'sending needs no salt');
  assert.equal(calls.length, 0);
});

test('sign-up: the honeypot and a bad address send nothing and keep nothing', async () => {
  const { f, calls } = fake();
  const e = env();
  assert.equal((await subscribe({ env: e, body: { email: 'a@b.org', website: 'spam' }, visitor: 'v', fetch: f, sleep: noSleep })).status, 200);
  assert.equal((await subscribe({ env: e, body: { email: 'not an address' }, visitor: 'v', fetch: f, sleep: noSleep })).status, 400);
  assert.equal((await subscribe({ env: e, body: null, visitor: 'v', fetch: f, sleep: noSleep })).status, 400);
  assert.equal(calls.length, 0);
  assert.equal([...e.KV.m.keys()].filter((k) => k.startsWith('pending:')).length, 0);
});

test('sign-up: one confirmation, with the token only in the link’s fragment; asking again sends nothing and says the same', async () => {
  const { f, calls } = fake({ 'POST /emails': [200, { id: 'em-1' }] });
  const e = env();
  const r = await subscribe({ env: e, body: { email: ' A@B.org ' }, visitor: 'v', fetch: f, sleep: noSleep });
  assert.equal(r.status, 200);
  assert.equal(calls.length, 1);
  const c = calls[0];
  assert.deepEqual(c.body.to, ['a@b.org']);
  assert.equal(c.body.from, 'Commons Wire <wire@example.org>');
  assert.equal(c.headers.Authorization, 'Bearer re_test');
  assert.ok(c.headers['User-Agent']);
  assert.ok(c.headers['Idempotency-Key'].startsWith('confirm/'));
  assert.ok(c.body.subject.includes('Commons Wire'));
  const t = c.body.text.match(/https:\/\/wire\.test\/confirm\/#t=([A-Za-z0-9_-]{43})/)[1];
  assert.ok(c.body.html.includes(`https://wire.test/confirm/#t=${t}`));
  // kept under a hash of the token, never the token; the address only in the pending record
  assert.equal((await e.KV.get(`pending:${await sha256hex(t)}`, 'json')).email, 'a@b.org');
  assert.ok(![...e.KV.m.keys()].some((k) => k.includes(t) || k.includes('a@b.org')));
  assert.deepEqual([...e.KV.m].filter(([, v]) => v.v.includes('a@b.org')).map(([k]) => k.split(':')[0]), ['pending']);
  assert.equal(e.KV.m.get(`pending:${await sha256hex(t)}`).ttl, 2 * 86400, 'two days');
  const again = await subscribe({ env: e, body: { email: 'a@b.org' }, visitor: 'w', fetch: f, sleep: noSleep });
  assert.deepEqual(again, r);
  assert.equal(calls.length, 1);
});

test('sign-up: one confirmation per inbox, whatever the +tag or Gmail dots', async () => {
  assert.equal(inboxOf('Someone+news@Example.org'), 'someone@example.org');
  assert.equal(inboxOf('s.o.m.e.o.n.e+1@googlemail.com'), 'someone@gmail.com');
  const { f, calls } = fake({ 'POST /emails': [200, { id: 'em' }] });
  const e = env();
  for (const [n, address] of ['someone+1@gmail.com', 'someone+2@gmail.com', 'some.one@gmail.com'].entries()) {
    assert.equal((await subscribe({ env: e, body: { email: address }, visitor: `v${n}`, fetch: f, sleep: noSleep })).status, 200);
  }
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body.to, ['someone+1@gmail.com'], 'the email goes to the address as typed');
  // the mark is keyed with the salt: neither the address nor its plain hash is in a key
  const plain = await sha256hex('someone@gmail.com');
  assert.ok(![...e.KV.m.keys()].some((k) => k.includes('someone') || k.includes(plain)));
});

test('sign-up: the site’s cap is checked first, then the visitor’s; a failed send leaves nothing pending and can be tried again', async () => {
  const { f } = fake({ 'POST /emails': [200, { id: 'em' }] });
  const e = env({ NEWSLETTER_PER_VISITOR_DAILY: '2', NEWSLETTER_CONFIRMS_DAILY: '3' });
  for (const n of [1, 2]) assert.equal((await subscribe({ env: e, body: { email: `p${n}@b.org` }, visitor: 'v', fetch: f, sleep: noSleep })).status, 200);
  const perVisitor = await subscribe({ env: e, body: { email: 'p3@b.org' }, visitor: 'v', fetch: f, sleep: noSleep });
  assert.equal(perVisitor.status, 429);
  assert.match(perVisitor.body.error, /from here/);
  assert.equal((await subscribe({ env: e, body: { email: 'p4@b.org' }, visitor: 'w', fetch: f, sleep: noSleep })).status, 200);
  // the site's cap is reached: every address, and every visitor (even one over its own limit), hears the same
  for (const [email, visitor] of [['p5@b.org', 'x'], ['p6@b.org', 'v']]) {
    const capped = await subscribe({ env: e, body: { email }, visitor, fetch: f, sleep: noSleep });
    assert.equal(capped.status, 429);
    assert.match(capped.body.error, /paused/);
  }
  const bad = fake({ 'POST /emails': [422, { name: 'validation_error', message: 'The from domain is not verified: wire@example.org' }] });
  const e2 = env();
  // the failed send waits out KV's one-write-a-second before forgetting what it marked
  const sleep = async (ms) => { e2.KV.clock.t += ms; };
  const logged = [];
  const log = console.log;
  console.log = (line) => logged.push(line);
  let out;
  try { out = await subscribe({ env: e2, body: { email: 'z@b.org' }, visitor: 'v', fetch: bad.f, sleep }); } finally { console.log = log; }
  assert.equal(out.status, 502);
  assert.ok(![...e2.KV.m.keys()].some((k) => k.startsWith('pending:') || k.startsWith('asked:')));
  assert.equal(logged.length, 1);
  assert.ok(!/@/.test(logged[0]), `no address in the log: ${logged[0]}`);
  e2.KV.clock.t += 5000;
  const good = fake({ 'POST /emails': [200, { id: 'em' }] });
  assert.equal((await subscribe({ env: e2, body: { email: 'z@b.org' }, visitor: 'v', fetch: good.f, sleep })).status, 200);
  assert.equal(good.calls.length, 1);
});

test('the confirmation email: Commons Wire’s look, the link, and no address but the one it goes to', () => {
  const m = confirmationEmail({ link: 'https://wire.test/confirm/#t=abc', site: SITE });
  assert.ok(m.html.includes('href="https://wire.test/confirm/#t=abc"'));
  assert.ok(m.html.includes('#a0291c') && m.html.includes('#f2ece0'));
  assert.ok(m.text.includes('https://wire.test/confirm/#t=abc'));
  assert.ok(m.text.includes('forgotten in two days'));
  assert.ok(!/<script/i.test(m.html));
});

async function pendingToken(e, email = 'a@b.org') {
  const { f, calls } = fake({ 'POST /emails': [200, { id: 'em' }] });
  await subscribe({ env: e, body: { email }, visitor: 'v', fetch: f, sleep: noSleep });
  e.KV.clock.t += 60_000; // the link is opened later, in another request
  return calls[0].body.text.match(/#t=([A-Za-z0-9_-]{43})/)[1];
}

// ── Confirming ──────────────────────────────────────────────────────────────────────────────────────────────────────

test('confirm: a new address is read, created only on a 404, read back, and in the segment; a bad or used token adds nothing', async () => {
  const e = env();
  const t = await pendingToken(e);
  let created = false;
  const { f, calls } = fake({ 'POST /contacts': () => { created = true; return [201, { object: 'contact', id: 'c-1' }]; }, 'GET /contacts/a@b.org': () => (created ? [200, { id: 'c-1', unsubscribed: false }] : [404, { name: 'not_found' }]), 'GET /contacts/c-1/segments': [200, { data: [{ id: 'seg-1' }], has_more: false }] });
  assert.equal((await confirm({ env: e, body: { token: 'short' }, fetch: f })).status, 400);
  assert.equal((await confirm({ env: e, body: { token: 'A'.repeat(43) }, fetch: f })).status, 400);
  assert.equal(calls.length, 0);
  const ok = await confirm({ env: e, body: { token: t }, fetch: f });
  assert.equal(ok.status, 200);
  assert.deepEqual(calls[1].body, { email: 'a@b.org', unsubscribed: false, segments: [{ id: 'seg-1' }] });
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ['GET /contacts/a@b.org', 'POST /contacts', 'GET /contacts/a@b.org', 'GET /contacts/c-1/segments']);
  assert.equal(calls[3].search, '?limit=100');
  // the address is gone from KV once confirmed
  assert.ok(![...e.KV.m.values()].some((v) => v.v.includes('a@b.org')));
  assert.equal((await confirm({ env: e, body: { token: t }, fetch: f })).status, 400);
  assert.equal(calls.length, 4);
  assert.equal((await confirm({ env: env({ RESEND_SEGMENT_ID: '' }), body: { token: t }, fetch: f })).status, 503);
});

/** A fake Resend contact whose segments change as the calls do, so what's read back is what was done. */
function contactResend({ email = 'a@b.org', unsubscribed, segments, failDelete = false, ignoreDelete = false, exists = true, hasMore = false }) {
  const segs = new Set(segments);
  let there = exists;
  return fake({
    [`GET /contacts/${email}`]: () => (there ? [200, { id: 'c-1', unsubscribed }] : [404, { name: 'not_found' }]),
    'POST /contacts': (c) => { if (there) return [409, { name: 'conflict' }]; there = true; unsubscribed = c.body.unsubscribed; c.body.segments.forEach((x) => segs.add(x.id)); return [201, { id: 'c-1' }]; },
    'PATCH /contacts/c-1': (c) => { unsubscribed = c.body.unsubscribed; return [200, { id: 'c-1' }]; },
    'GET /contacts/c-1/segments': () => [200, { data: [...segs].map((id) => ({ id })), has_more: hasMore }],
    'POST /contacts/c-1/segments/[^/]+': (c) => { segs.add(decodeURIComponent(c.path.split('/').pop())); return [200, {}]; },
    'DELETE /contacts/c-1/segments/[^/]+': (c) => { if (failDelete) return [500, { message: 'down' }]; if (!ignoreDelete) segs.delete(decodeURIComponent(c.path.split('/').pop())); return [200, {}]; },
  });
}

test('confirm: an existing contact is added to the segment; one that unsubscribed is resubscribed only after leaving every other list', async () => {
  // already subscribed and in the segment: nothing to change
  const e1 = env();
  const r1 = contactResend({ unsubscribed: false, segments: ['seg-1'] });
  assert.equal((await confirm({ env: e1, body: { token: await pendingToken(e1) }, fetch: r1.f })).status, 200);
  assert.deepEqual(r1.calls.map((c) => `${c.method} ${c.path}`), ['GET /contacts/a@b.org', 'GET /contacts/c-1/segments']);
  // subscribed, in another list's segment: added here, and nothing else changes
  const e2 = env();
  const r2 = contactResend({ unsubscribed: false, segments: ['seg-other'] });
  assert.equal((await confirm({ env: e2, body: { token: await pendingToken(e2) }, fetch: r2.f })).status, 200);
  assert.deepEqual(r2.calls.map((c) => `${c.method} ${c.path}`), ['GET /contacts/a@b.org', 'GET /contacts/c-1/segments', 'POST /contacts/c-1/segments/seg-1']);
  // unsubscribed (the flag is the whole account's), and in another list's segment: out of it first, read back, and
  // only then subscribed again, so the other list stays stopped
  const e3 = env();
  const r3 = contactResend({ unsubscribed: true, segments: ['seg-other'] });
  assert.equal((await confirm({ env: e3, body: { token: await pendingToken(e3) }, fetch: r3.f })).status, 200, JSON.stringify(r3.calls));
  assert.deepEqual(r3.calls.map((c) => `${c.method} ${c.path}`), ['GET /contacts/a@b.org', 'GET /contacts/c-1/segments', 'DELETE /contacts/c-1/segments/seg-other', 'GET /contacts/c-1/segments', 'PATCH /contacts/c-1', 'POST /contacts/c-1/segments/seg-1']);
  assert.deepEqual(r3.calls[4].body, { unsubscribed: false });
  // unsubscribed, and on no other list: subscribed again and added
  const e4 = env();
  const r4 = contactResend({ unsubscribed: true, segments: [] });
  assert.equal((await confirm({ env: e4, body: { token: await pendingToken(e4) }, fetch: r4.f })).status, 200);
  assert.deepEqual(r4.calls.map((c) => `${c.method} ${c.path}`), ['GET /contacts/a@b.org', 'GET /contacts/c-1/segments', 'PATCH /contacts/c-1', 'POST /contacts/c-1/segments/seg-1']);
  // created by someone else between reading and creating (a conflict): read again and handled the same way
  const e5 = env();
  let reads = 0;
  const race = fake({ 'GET /contacts/a@b.org': () => (reads++ ? [200, { id: 'c-1', unsubscribed: true }] : [404, {}]), 'POST /contacts': [409, { name: 'conflict' }], 'GET /contacts/c-1/segments': [200, { data: [] }], 'PATCH /contacts/c-1': [200, {}], 'POST /contacts/c-1/segments/seg-1': [200, {}] });
  assert.equal((await confirm({ env: e5, body: { token: await pendingToken(e5) }, fetch: race.f })).status, 200, JSON.stringify(race.calls));
  // an address with a +tag goes in the path as written
  const e6 = env();
  const plus = contactResend({ email: 'a+news@b.org', unsubscribed: false, segments: ['seg-1'] });
  assert.equal((await confirm({ env: e6, body: { token: await pendingToken(e6, 'a+news@b.org') }, fetch: plus.f })).status, 200, JSON.stringify(plus.calls));
});

test('confirm: fails closed, and the link still works later, when the unsubscribe can’t be kept or Resend is down', async () => {
  for (const broken of [{ failDelete: true }, { ignoreDelete: true }, { hasMore: true }]) {
    const e = env();
    const t = await pendingToken(e);
    const r = contactResend({ unsubscribed: true, segments: ['seg-other'], ...broken });
    assert.equal((await confirm({ env: e, body: { token: t }, fetch: r.f })).status, 502, JSON.stringify(broken));
    assert.ok(!r.calls.some((c) => c.method === 'PATCH' || (c.method === 'POST' && c.path.includes('/segments/'))), JSON.stringify(r.calls));
    assert.ok([...e.KV.m.keys()].some((k) => k.startsWith('pending:')), 'the link still works later');
  }
  const e = env();
  const t = await pendingToken(e);
  const down = fake({ 'GET /contacts/a@b.org': [503, { message: 'unavailable' }] });
  assert.equal((await confirm({ env: e, body: { token: t }, fetch: down.f })).status, 502);
  assert.ok([...e.KV.m.keys()].some((k) => k.startsWith('pending:')));
  // a contact Resend reads back without its flag is treated as unsubscribed: nothing is assumed
  const e2 = env();
  const noFlag = fake({ 'GET /contacts/a@b.org': [200, { id: 'c-1' }], 'GET /contacts/c-1/segments': [200, { data: [{ id: 'seg-other' }] }], 'DELETE /contacts/c-1/segments/seg-other': [500, {}] });
  assert.equal((await confirm({ env: e2, body: { token: await pendingToken(e2) }, fetch: noFlag.f })).status, 502);
  assert.ok(!noFlag.calls.some((c) => c.method === 'PATCH'));
});

// ── The email ───────────────────────────────────────────────────────────────────────────────────────────────────────

const ISSUE = loadIssue(fixture('issue.md'), '2026-W51');
// an issue whose words carry template tags, as an article's might
const TAGGED = { ...ISSUE, title: 'Who keeps the pool {{contact.email}}', summary: `${ISSUE.summary} And ${UNSUBSCRIBE} in it.` };
const entry = (i) => JSON.parse(manifest([i])).issues[0];
const pages = (issues) => Object.fromEntries([
  [`${SITE}issues/index.json`, manifest(issues)],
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
    assert.ok(part.includes('for the whole account'));
  }
  assert.ok(m.html.includes(`<a href="${UNSUBSCRIBE}"`));
  assert.ok(!m.html.includes(NOTICE_MARK), 'the notice took the mark’s place');
  // the notice is the email's last row, after the issue's own footer
  assert.ok(m.html.indexOf('Unsubscribe</a>') > m.html.indexOf('Quotations are their authors'));
  assert.ok(m.html.includes('&lt;script&gt;') && !/<script/i.test(m.html));
  assert.ok(m.text.startsWith('COMMONS WIRE · 2026-W51'));
  assert.ok(m.text.trimEnd().endsWith('the same account.'));
  // a page that isn't this issue's email render is refused
  assert.throws(() => issueEmail({ ...entry(ISSUE), week: '2026-W50' }, { html: renderEmail(ISSUE), text: '', origin: 'https://wire.test', site: SITE }), /isn't this issue's/);
  // an email rendered before the mark existed gets the notice before </body>
  const old = issueEmail(entry(ISSUE), { html: renderEmail(ISSUE).replace(`${RENDER_MARK}\n`, ''), text: renderText(ISSUE), origin: 'https://wire.test', site: SITE });
  assert.equal(old.html.split(UNSUBSCRIBE).length - 1, 1);
  assert.ok(old.html.indexOf(UNSUBSCRIBE) < old.html.indexOf('</body>'));
  assert.equal(noTags('{{{x}}}'), '{​{​{x}​}​}');
});

test('the manifest: newest first, and only entries whose links are the site’s own', async () => {
  const w52 = { ...ISSUE, week: '2026-W52', date: '2026-12-22', title: 'The next one' };
  const site = pages([ISSUE, w52]);
  const listed = await readManifest(env(), fake({}, site).f);
  assert.deepEqual(listed.map((i) => i.week), ['2026-W52', '2026-W51']);
  assert.deepEqual(Object.keys(listed[0]).sort(), ['date', 'email_html', 'email_text', 'summary', 'title', 'url', 'week']);
  const hostile = JSON.stringify({ issues: [{ ...entry(w52), email_html: 'https://evil.example/x.html' }, { ...entry(ISSUE), week: '2026-W5' }, entry(ISSUE)] });
  const kept = await readManifest(env(), fake({}, { [`${SITE}issues/index.json`]: hostile }).f);
  assert.deepEqual(kept.map((i) => i.week), ['2026-W51']);
  await assert.rejects(readManifest(env(), fake({}, {}).f), /404/);
});

// ── Sending ─────────────────────────────────────────────────────────────────────────────────────────────────────────

const SENT_OK = { 'POST /broadcasts': [201, { object: 'broadcast', id: 'b-1' }], 'GET /broadcasts/b-1': [200, { id: 'b-1', status: 'draft' }], 'POST /broadcasts/b-1/send': [200, { id: 'b-1' }] };

test('sending: off without config; one broadcast per issue, as a draft first, sent only while it is still a draft, each key written once', async () => {
  const now = new Date('2026-12-16T14:17:00Z');
  const site = pages([TAGGED]);
  for (const missing of ['KV', 'RESEND_API_KEY', 'RESEND_SEGMENT_ID', 'NEWSLETTER_FROM']) {
    const none = fake({}, site);
    assert.deepEqual(await sendLatest({ env: env({ [missing]: missing === 'KV' ? undefined : '' }), now, fetch: none.f }), { skipped: 'not configured' });
    assert.equal(none.calls.length + none.pages.length, 0);
  }
  const empty = fake({}, { [`${SITE}issues/index.json`]: manifest([]) });
  assert.deepEqual(await sendLatest({ env: env(), now, fetch: empty.f }), { none: true });
  // the clock doesn't move: every key the send writes must be a new one (strictKV throws on a second write)
  const e = env();
  const { f, calls, pages: read } = fake(SENT_OK, site);
  const r = await sendLatest({ env: e, now, fetch: f });
  assert.deepEqual(r, { sent: 'b-1', week: '2026-W51', status: 'sent' });
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ['POST /broadcasts', 'GET /broadcasts/b-1', 'POST /broadcasts/b-1/send']);
  assert.ok(read.every((u) => u.startsWith(SITE)));
  const b = calls[0].body;
  assert.equal(b.segment_id, 'seg-1');
  assert.equal(b.from, 'Commons Wire <wire@example.org>');
  assert.ok(b.html.includes(UNSUBSCRIBE) && b.text.includes(UNSUBSCRIBE));
  assert.ok(!('send' in b), 'created as a draft');
  assert.ok(b.name.length <= 70, b.name);
  assert.ok(b.subject.startsWith('Commons Wire: Who keeps the pool'));
  assert.deepEqual([...e.KV.m.keys()].sort(), ['draft:2026-W51', 'sent:2026-W51', 'try:2026-W51:2026-12-16T14']);
  assert.equal(await e.KV.get('sent:2026-W51'), 'sent');
  // the next hour finds it sent, and calls Resend for nothing
  e.KV.clock.t += 60 * 60_000;
  const again = fake({}, site);
  assert.deepEqual(await sendLatest({ env: e, now: new Date('2026-12-16T15:17:00Z'), fetch: again.f }), { already: '2026-W51' });
  assert.equal(again.calls.length, 0);
});

test('sending: a run cut short after the send never sends again; one try an hour; four tries at most', async () => {
  const site = pages([ISSUE]);
  const e = env();
  // an earlier run created the draft and asked Resend to send it, then was cut short before marking it sent
  await e.KV.put('draft:2026-W51', 'b-1');
  await e.KV.put('try:2026-W51:2026-12-16T13', '1');
  e.KV.clock.t += 60 * 60_000;
  const { f, calls } = fake({ 'GET /broadcasts/b-1': [200, { id: 'b-1', status: 'queued' }] }, site);
  const r = await sendLatest({ env: e, now: new Date('2026-12-16T14:17:00Z'), fetch: f });
  assert.deepEqual(r, { sent: 'b-1', week: '2026-W51', status: 'queued' });
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ['GET /broadcasts/b-1']);
  // a broadcast whose status can't be read is neither sent nor marked
  const e1 = env();
  await e1.KV.put('draft:2026-W51', 'b-1');
  e1.KV.clock.t += 5000;
  const blank = fake({ 'GET /broadcasts/b-1': [200, { id: 'b-1' }] }, site);
  await assert.rejects(sendLatest({ env: e1, now: new Date('2026-12-16T14:17:00Z'), fetch: blank.f }), /status/);
  assert.ok(!blank.calls.some((c) => c.path.endsWith('/send')));
  assert.equal(await e1.KV.get('sent:2026-W51'), null);
  // a failing send: one try an hour (a second run in the same hour does nothing), and none after the fourth
  const e2 = env();
  const bad = fake({ 'POST /broadcasts': [422, { name: 'validation_error', message: 'The domain is not verified' }] }, site);
  const at = (h) => new Date(`2026-12-16T${String(h).padStart(2, '0')}:17:00Z`);
  await assert.rejects(sendLatest({ env: e2, now: at(13), fetch: bad.f }), /create: Resend 422 validation_error/);
  assert.deepEqual(await sendLatest({ env: e2, now: at(13), fetch: bad.f }), { skipped: 'tried this hour', week: '2026-W51' });
  for (const h of [14, 15, 16]) await assert.rejects(sendLatest({ env: e2, now: at(h), fetch: bad.f }));
  assert.deepEqual(await sendLatest({ env: e2, now: at(17), fetch: bad.f }), { gaveUp: '2026-W51', tries: 4 });
  assert.equal(bad.calls.length, 4);
});

test('sending: only the newest issue goes, an older one never after a newer one, and an old one not at all', async () => {
  const w52 = { ...ISSUE, week: '2026-W52', date: '2026-12-22', title: 'The next one' };
  // both published (the list switched on late): the newest goes, and the older one never does
  const e = env();
  const both = pages([ISSUE, w52]);
  const { f, calls } = fake({ 'POST /broadcasts': [201, { id: 'b-52' }], 'GET /broadcasts/b-52': [200, { status: 'draft' }], 'POST /broadcasts/b-52/send': [200, {}] }, both);
  assert.deepEqual(await sendLatest({ env: e, now: new Date('2026-12-22T20:17:00Z'), fetch: f }), { sent: 'b-52', week: '2026-W52', status: 'sent' });
  assert.ok(calls[0].body.name.startsWith('Commons Wire 2026-W52'));
  // W52 taken down from the site: W51 is the newest again, but a newer issue went, so it never goes
  e.KV.clock.t += 60 * 60_000;
  const later = fake(SENT_OK, pages([ISSUE]));
  assert.deepEqual(await sendLatest({ env: e, now: new Date('2026-12-22T21:17:00Z'), fetch: later.f }), { skipped: 'a newer issue was sent', week: '2026-W51', newest: '2026-W52' });
  assert.equal(later.calls.length, 0);
  assert.equal(await e.KV.get('sent:2026-W51'), null);
  // an issue dated more than NEWSLETTER_MAX_AGE_DAYS ago isn't sent
  const old = fake(SENT_OK, pages([ISSUE]));
  assert.deepEqual(await sendLatest({ env: env(), now: new Date('2027-01-05T10:17:00Z'), fetch: old.f }), { skipped: 'too old to send', week: '2026-W51' });
  assert.deepEqual(await sendLatest({ env: env({ NEWSLETTER_MAX_AGE_DAYS: '30' }), now: new Date('2027-01-05T10:17:00Z'), fetch: old.f }), { sent: 'b-1', week: '2026-W51', status: 'sent' });
});

test('the cron sends through sendLatest and logs no address', async () => {
  const e = env();
  const logged = [];
  const log = console.log;
  const realFetch = globalThis.fetch;
  const { f } = fake(SENT_OK, pages([ISSUE]));
  globalThis.fetch = f;
  console.log = (line) => logged.push(line);
  try {
    const waits = [];
    await worker.scheduled({ scheduledTime: Date.parse('2026-12-16T14:17:00Z') }, e, { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
  } finally { console.log = log; globalThis.fetch = realFetch; }
  assert.equal(await e.KV.get('sent:2026-W51'), 'sent');
  assert.equal(logged.length, 1);
  assert.deepEqual(JSON.parse(logged[0]).week, '2026-W51');
  assert.ok(!/@/.test(logged[0]));
  assert.equal(scrub('Resend 422: from wire@example.org is not verified'), 'Resend 422: from [address] is not verified');
});

// ── The Worker's routes and pages ───────────────────────────────────────────────────────────────────────────────────

const assets = { fetch: async (req) => new Response(`<!DOCTYPE html><title>${new URL(req.url).pathname}</title>`, { headers: { 'Content-Type': 'text/html' } }) };

test('routes: closed without config, open with it, POSTs only from the site, and a strict CSP on every response', async () => {
  const O = 'https://wire.test';
  const call = (e, path, init) => worker.fetch(new Request(O + path, init), e, { waitUntil() {} });
  const base = { KV: memoryKV(), ASSETS: assets, IP_SALT: 'salt', PUBLIC_ORIGIN: O };
  assert.deepEqual(await (await call(base, '/api/status')).json(), { open: false });
  const post = (e, path, body, origin = O) => call(e, path, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post(base, '/api/subscribe', { email: 'a@b.org' })).status, 503);
  assert.equal((await post(base, '/api/confirm', { token: 'A'.repeat(43) })).status, 503);
  const open = { ...base, RESEND_API_KEY: 'k', RESEND_SEGMENT_ID: 's', NEWSLETTER_FROM: 'a <a@b.org>' };
  assert.deepEqual(await (await call(open, '/api/status')).json(), { open: true });
  assert.equal((await post(open, '/api/subscribe', { email: 'a@b.org' }, 'https://evil.example')).status, 403);
  assert.equal((await call(open, '/api/subscribe', { method: 'POST', body: '{}' })).status, 403, 'no Origin, no POST');
  // the honeypot answers without calling Resend (there's no fetch to call)
  assert.equal((await post(open, '/api/subscribe', { email: 'a@b.org', website: 'x' })).status, 200);
  assert.equal((await call(open, '/api/subscribe', { method: 'POST', headers: { Origin: O }, body: 'x'.repeat(3000) })).status, 400);
  assert.equal((await call(open, '/api/nothing')).status, 404);
  for (const res of [await call(open, '/'), await call(open, '/confirm/'), await call(open, '/api/status')]) {
    assert.equal(res.headers.get('Content-Security-Policy'), CSP);
    assert.equal(res.headers.get('X-Frame-Options'), 'DENY');
  }
  assert.match(CSP, /script-src 'self';/);
  assert.ok(!/unsafe-inline|unsafe-eval/.test(CSP));
});

function filesUnder(dir) {
  return readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? filesUnder(join(dir, n)) : [join(dir, n)]));
}

test('the Worker’s main module exports only its handlers (the runtime reads every named export as an entrypoint)', async () => {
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
  assert.match(signup, /for the whole account/);
  assert.ok(readFileSync(join(pub, 'confirm/index.html'), 'utf8').includes('id="confirm-button"'));
});

test('the Pages site links to the sign-up page from its front page and every issue', () => {
  const link = 'href="https://commons-wire.jason-edelman.org/"';
  assert.ok(readFileSync(join(ROOT, 'index.html'), 'utf8').includes(link));
  assert.ok(readFileSync(join(ROOT, 'scripts/generate_index.py'), 'utf8').includes('BY_EMAIL = "https://commons-wire.jason-edelman.org/"'));
});
