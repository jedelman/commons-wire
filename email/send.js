// Sending: each new weekly issue, exactly once, as a Resend broadcast. Ported from autonomist (jedelman/autonomist,
// branch ccr-34af52aa-x6evh7, worker/newsletter.js: sendNewsletter and sendQueued), reading what to send from the
// published site instead of a queue.
//
// - Hourly, the cron reads issues/index.json from the live Pages site (scripts/render.mjs writes it). The newest issue
//   there is the only one that may go, and only if its entry is whole: a malformed newest entry stops the send rather
//   than let an older issue go in its place. If this issue, or any newer one, has left already, nothing goes.
// - Two records, so an issue goes once. The ledger (ledger.js, one Durable Object) gives one run at a time the claim
//   on a week (timed by its own clock, for LEASE_MS), counts the tries and keeps what left. Resend is the second
//   record: inside the claim, the run first lists this segment's broadcasts for the week. One that has left is
//   recorded and nothing more is done; a draft the Worker made (its name carries AUTO, or the ledger noted its id) is
//   deleted, and a fresh draft is built from the page as it is now. Broadcasts made by hand, or for another segment,
//   are left alone (one made by hand that has left to this segment counts as the week's send: it reached the list).
// - The draft's status is read again right before it's sent, and it's sent only while it still reads "draft" and the
//   run still holds its claim. Resend's idempotency keys don't cover broadcasts, so these checks are what keep a send
//   from happening twice.
// - A failed try gives its claim back; the next hourly run tries again, for as long as the issue is younger than
//   NEWSLETTER_MAX_AGE_DAYS. An issue that runs out of time unsent is reported once, as an alert in the error log.
// - NEWSLETTER_FIRST_WEEK, if set, is the first week that may go: the list can open after an issue without sending it.
// - The email is the issue's own email render (issues/<week>.email.html and .txt), with a notice and Resend's
//   unsubscribe link put in last, in place of a random marker, after anything that reads as a template tag has been
//   broken up.
import { esc, setting, originOf, siteOf, ready, alert, readCapped, TooLarge } from './lib.js'
import { resend, fail, noTags, clean, UNSUBSCRIBE } from './resend.js'
import { ledgerOf } from './ledger.js'

/** Where the notice goes in an issue's email: scripts/render.mjs writes it there (NOTICE_MARK). */
export const NOTICE_MARK = '<!-- commons-wire:email-notice -->'
const WEEK = /^\d{4}-W\d{2}$/
const DATE = /^\d{4}-\d{2}-\d{2}$/
const MAX_BYTES = 1_000_000
const DAY_MS = 86400_000
const UA = 'commons-wire-email/1.0 (+https://github.com/jedelman/commons-wire)'

/**
 * Reads a page of the published site: its text, or throws. Only the site's own addresses, no redirect (not even one
 * that stays on the site: the manifest names each page's final address), and at most a megabyte, counted in bytes as
 * it streams in (a longer page is never read whole).
 */
export async function readSite(url, site, f, type) {
  if (!String(url).startsWith(site)) throw new Error(`not on the site: ${url}`)
  const res = await f(url, { headers: { 'User-Agent': UA, Accept: type }, redirect: 'manual' })
  if ((res.status >= 300 && res.status < 400) || res.type === 'opaqueredirect') throw new Error(`${url}: a redirect (${res.status}), not followed`)
  if (res.url && !String(res.url).startsWith(site)) throw new Error(`${url}: answered from ${res.url}`)
  if (!res.ok) throw new Error(`${url}: ${res.status}`)
  const declared = res.headers?.get('Content-Length')
  if (declared != null && !(Number(declared) <= MAX_BYTES)) throw new Error(`${url}: larger than ${MAX_BYTES} bytes`)
  try {
    return new TextDecoder().decode(await readCapped(res.body, MAX_BYTES))
  } catch (e) {
    if (e instanceof TooLarge) throw new Error(`${url}: larger than ${MAX_BYTES} bytes`)
    throw e
  }
}

/** A date that is one: YYYY-MM-DD, and the same day read back (not 2026-02-31, which Date.parse takes as March 3). */
export const realDate = (d) => {
  if (typeof d !== 'string' || !DATE.test(d)) return false
  const t = Date.parse(`${d}T00:00:00Z`)
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === d
}

const whole = (i, site) => Boolean(i && WEEK.test(i.week) && realDate(i.date) && typeof i.title === 'string' && i.title.trim()
  && i.url === `${site}issues/${i.week}.html` && i.email_html === `${site}issues/${i.week}.email.html` && i.email_text === `${site}issues/${i.week}.txt`)

/**
 * The published issues: { issues, dropped, refused }. `issues` is the whole entries, newest first; `dropped` the weeks
 * of older entries left out as malformed. `refused` says why nothing may be sent: an entry without a readable week (it
 * might be the newest), two entries for one week, or a malformed newest entry. Throws if the manifest can't be read.
 */
export async function readManifest(env, f = fetch) {
  const site = siteOf(env)
  const data = JSON.parse(await readSite(`${site}issues/index.json`, site, f, 'application/json'))
  if (!Array.isArray(data?.issues)) return { issues: [], dropped: [], refused: 'the manifest has no list of issues' }
  const raw = data.issues
  if (raw.some((i) => !WEEK.test(i?.week))) return { issues: [], dropped: [], refused: 'an entry in the manifest has no readable week' }
  const weeks = raw.map((i) => i.week)
  if (new Set(weeks).size !== weeks.length) return { issues: [], dropped: [], refused: 'two entries in the manifest have the same week' }
  const sorted = [...raw].sort((a, b) => b.week.localeCompare(a.week))
  if (sorted.length && !whole(sorted[0], site)) return { issues: [], dropped: [], refused: `the newest entry in the manifest (${sorted[0].week}) is malformed`, week: sorted[0].week }
  const issues = sorted.filter((i) => whole(i, site))
  return { issues, dropped: sorted.filter((i) => !whole(i, site)).map((i) => i.week), refused: null }
}

// The notice every email ends with: why it came, that the issue is public, and the unsubscribe link (at `mark`).
const MUTE = '#6b645c'
const SERIF = "Georgia, 'Times New Roman', serif"
const ACCOUNT_WIDE = 'Resend, which sends Commons Wire, keeps one unsubscribe for each address across the whole account, not one for each list: the link stops every newsletter sent from the same Resend account.'

function noticeHtml({ origin, site, mark }) {
  const host = origin.replace(/^https?:\/\//, '')
  return `<tr><td style="padding:14px 0 0;font-family:${SERIF};font-size:13px;line-height:1.6;color:${MUTE};">
You're getting this because you signed up at <a href="${esc(origin)}/" style="color:${MUTE};text-decoration:underline;">${esc(host)}</a> and confirmed. Every issue is public, on the web at <a href="${esc(site)}" style="color:${MUTE};text-decoration:underline;">${esc(site)}</a>. Your address isn't: it's used only to send Commons Wire. <a href="${mark}" style="color:${MUTE};text-decoration:underline;">Unsubscribe</a> at any time, in one click. ${esc(ACCOUNT_WIDE)}
</td></tr>`
}

/** Words wrapped at 72 characters, as the issue's own text is (scripts/render.mjs, wrap). */
const wrap = (text, width = 72) => String(text).split(/\s+/).filter(Boolean).reduce((lines, w) => {
  const last = lines.at(-1)
  if (last && `${last} ${w}`.length <= width) lines[lines.length - 1] = `${last} ${w}`
  else lines.push(w)
  return lines
}, []).join('\n')

function noticeText({ origin, site, mark }) {
  return [
    wrap(`You're getting this because you signed up at ${origin}/ and confirmed. Every issue is public, on the web at ${site}. Your address isn't: it's used only to send Commons Wire.`),
    `Unsubscribe at any time, in one click:\n${mark}`,
    wrap(ACCOUNT_WIDE),
  ].join('\n\n')
}

/**
 * An issue as a broadcast: { subject, html, text }, from its own email render on the site. `unsubscribe` is Resend's
 * placeholder; it goes in last, in place of a marker no issue can guess, so a "{{{...}}}" in the content is broken up
 * like any other tag and never becomes a working one.
 */
export function issueEmail(issue, { html: page, text: plain, origin, site, unsubscribe = UNSUBSCRIBE }) {
  const mark = `commons-wire-unsubscribe-${crypto.randomUUID()}`
  const source = clean(page)
  if (!source.includes(`${site}issues/${issue.week}.html`) || !/<\/body>/i.test(source)) throw new Error(`${issue.week}: the email page isn't this issue's email render`)
  const notice = noticeHtml({ origin, site, mark })
  const at = source.indexOf(NOTICE_MARK)
  // the render puts the mark in the email's last row; a page rendered before it had one gets the notice before </body>
  const withNotice = at >= 0
    ? source.slice(0, at) + notice + source.slice(at + NOTICE_MARK.length)
    : source.replace(/<\/body>/i, `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${notice}</table>\n</body>`)
  const html = noTags(withNotice).replaceAll(mark, esc(unsubscribe))
  const text = noTags(`${clean(plain).trimEnd()}\n\n${noticeText({ origin, site, mark })}\n`).replaceAll(mark, unsubscribe)
  const subject = noTags(`Commons Wire: ${clean(issue.title).replace(/\s+/g, ' ').trim()}`).slice(0, 200)
  return { subject, html, text }
}

// Resend's broadcast statuses (https://resend.com/docs/dashboard/broadcasts/manage-broadcasts): draft, scheduled,
// queued, sent, canceled. Any but a draft has left or is leaving, or was stopped by a person: none is ever sent again.
// "sending" isn't in the docs, but reads as leaving. Anything else (canceled, failed, a status the docs don't name) is
// recorded too, and reported loudly: a person should look at it in Resend.
const LEFT = new Set(['queued', 'scheduled', 'sending', 'sent'])
// The list is read 100 at a time, newest first, and no further back than the issue's date (less a day, in case it was
// dated ahead): only an account with more than this many pages of broadcasts made since then fails closed.
const PAGES = 20

/** In each broadcast's name, the mark of the Worker's own: a person making one by hand doesn't type it. */
export const AUTO = '[auto]'
/** A week's broadcast's name, as the Worker makes it. Resend refuses a name over 70 characters (autonomist, 2026-11-27). */
export const broadcastName = (week, title) => `Commons Wire ${week} ${AUTO}: ${clean(title).replace(/\s+/g, ' ').trim()}`.slice(0, 70)

/**
 * The broadcasts in Resend that count for this issue, from as many pages of the list as reach back to its date. In
 * this segment only (List Broadcasts gives each one's `segment_id`; `audience_id` was its older name; one with
 * neither isn't ruled out by segment), and either the Worker's own (AUTO in the name, or the id the ledger noted) or,
 * if it has left to this segment, one named for the week by hand.
 */
async function broadcastsFor(env, issue, noted, f) {
  const seg = env.RESEND_SEGMENT_ID
  const auto = `Commons Wire ${issue.week} ${AUTO}:`
  const byHand = `Commons Wire ${issue.week}:`
  const counts = (b) => {
    if (!b || typeof b !== 'object') return false
    const s = b.segment_id ?? b.audience_id ?? null
    if (s !== null && s !== seg) return false // a test, or another list
    if (noted && b.id === noted) return true
    const name = typeof b.name === 'string' ? b.name : ''
    if (name.startsWith(auto)) return true
    return s === seg && name.startsWith(byHand) && LEFT.has(String(b.status))
  }
  const since = Date.parse(`${issue.date}T00:00:00Z`) - DAY_MS
  const found = []
  for (let after = null, page = 0; ; page++) {
    if (page >= PAGES) throw new Error(`list: more than ${PAGES * 100} broadcasts since ${issue.date}`)
    const r = await resend(env, 'GET', `/broadcasts?limit=100${after ? `&after=${encodeURIComponent(after)}` : ''}`, undefined, { fetch: f })
    if (!r.ok || !Array.isArray(r.data?.data)) throw fail('list', r)
    const list = r.data.data
    found.push(...list.filter(counts))
    if (!r.data.has_more || !list.length) return found
    // newest first: once a page ends before the issue's date, every later page does too (a created_at that can't be
    // read stops nothing)
    if (Date.parse(list.at(-1)?.created_at) < since) return found
    after = list.at(-1).id
  }
}

/**
 * This run's claim has passed to another run, or run out (it outlived its lease): its draft is deleted, not sent, and
 * a person is told. The run that holds the claim, or the next one, finds the week in Resend and goes on from there.
 */
async function outlived(env, ledger, week, at, id, f) {
  if (id) await resend(env, 'DELETE', `/broadcasts/${encodeURIComponent(id)}`, undefined, { fetch: f }).catch(() => {})
  await ledger.release(week, at).catch(() => {})
  alert(`a run outlived its claim on ${week}: nothing more was sent from it`, { step: 'send', week, ...(id ? { id } : {}) })
  return { outlived: week }
}

/** A status that isn't "draft", recorded for good and logged: { alreadyLeft, status } or, for a person, an alert. */
async function settle(env, ledger, week, at, b, f) {
  const status = String(b.status)
  const left = LEFT.has(status)
  if (!(await ledger.record(week, at, status, b.id))) return outlived(env, ledger, week, at, null, f)
  // the cron logs what sendLatest returns ({ alreadyLeft, status }); what a person must look at goes to the error log
  if (!left) alert(`the broadcast for ${week} reads "${status}" in Resend: not sent again; a person should look at it`, { step: 'send', week, id: b.id, status })
  return left ? { alreadyLeft: b.id, week, status } : { stopped: b.id, week, status }
}

/**
 * Sends the newest published issue, once. Hourly; does nothing without the list's config. Returns what it did:
 * { sent, week, status }, { alreadyLeft | stopped, week, status }, { already }, { skipped }, { busy }, { gaveUp },
 * { outlived }, { refused } or { none }, with `dropped` when the manifest had malformed older entries. Throws when a
 * step fails; the claim is given back first, so the next hourly run tries again.
 */
export async function sendLatest({ env, now = new Date(), fetch: f = fetch }) {
  if (!ready(env)) return { skipped: 'not configured' }
  const t = now.getTime()
  const first = String(env.NEWSLETTER_FIRST_WEEK ?? '').trim()
  if (first && !WEEK.test(first)) {
    alert('nothing sent: NEWSLETTER_FIRST_WEEK must be a week, as "2026-W52", or empty', { step: 'send' })
    return { refused: 'NEWSLETTER_FIRST_WEEK is not a week' }
  }
  const m = await readManifest(env, f)
  if (m.refused) {
    alert('nothing sent: fix issues/index.json', { step: 'send', refused: m.refused })
    return { refused: m.refused, ...(m.week ? { week: m.week } : {}) }
  }
  const extra = m.dropped.length ? { dropped: m.dropped } : {}
  if (!m.issues.length) return { none: true, ...extra }
  const issue = m.issues[0]
  const week = issue.week
  // the list opened after this issue: it, and any before it, never go
  if (first && week < first) return { skipped: 'before NEWSLETTER_FIRST_WEEK', week, first, ...extra }
  const ledger = ledgerOf(env)
  // An issue that has waited longer than this is old news by email (the list switched on late, or sending was off).
  // This is also where a failing week stops being tried; if it was tried, a person hears so, once.
  const maxAge = setting(env.NEWSLETTER_MAX_AGE_DAYS, 14, { min: 1, max: 365 })
  if (t - Date.parse(`${issue.date}T00:00:00Z`) > maxAge * DAY_MS) {
    const lapsed = await ledger.lapse(week)
    if (!lapsed) return { skipped: 'too old to send', week, ...extra }
    alert(`gave up on ${week} after ${lapsed.tries} failed tries: older than NEWSLETTER_MAX_AGE_DAYS (${maxAge}) and never sent. To try again, raise NEWSLETTER_MAX_AGE_DAYS and deploy`, { step: 'send', week, tries: lapsed.tries })
    return { gaveUp: week, tries: lapsed.tries, ...extra }
  }
  const c = await ledger.claim(week)
  if (c.state === 'sent') return { already: week, status: c.status, ...extra }
  // never an older issue after a newer one (an issue taken down from the site doesn't bring back the one before it)
  if (c.state === 'newer') return { skipped: 'a newer issue was sent', week, newest: c.newest, ...extra }
  if (c.state === 'busy') return { busy: week, ...extra }
  try {
    // Resend is the second record: a broadcast for this week, in this segment, that isn't a draft has left (or was
    // stopped by a person). One that has left is preferred, if there are both.
    const found = await broadcastsFor(env, issue, c.draft, f)
    const gone = found.find((b) => LEFT.has(String(b.status))) || found.find((b) => b.status !== 'draft')
    if (gone) return { ...(await settle(env, ledger, week, c.at, gone, f)), ...extra }
    // the Worker's drafts, left by a run cut short, are deleted (Resend deletes only drafts and scheduled ones), and
    // the issue is built afresh from the page as it is now
    for (const d of found) {
      const r = await resend(env, 'DELETE', `/broadcasts/${encodeURIComponent(d.id)}`, undefined, { fetch: f })
      if (!r.ok) throw fail('delete', r)
    }
    const site = siteOf(env)
    const [html, text] = await Promise.all([readSite(issue.email_html, site, f, 'text/html'), readSite(issue.email_text, site, f, 'text/plain')])
    const mail = issueEmail(issue, { html, text, origin: originOf(env), site })
    const r = await resend(env, 'POST', '/broadcasts', { segment_id: env.RESEND_SEGMENT_ID, from: env.NEWSLETTER_FROM, name: broadcastName(week, issue.title), ...mail }, { fetch: f })
    if (!r.ok || !r.data?.id) throw fail('create', r)
    const id = r.data.id
    if (!(await ledger.noteDraft(week, c.at, id))) return { ...(await outlived(env, ledger, week, c.at, id, f)), ...extra }
    // read again right before sending: only a draft is sent
    const g = await resend(env, 'GET', `/broadcasts/${encodeURIComponent(id)}`, undefined, { fetch: f })
    if (!g.ok) throw fail('status', g)
    if (!g.data?.status) throw fail('status', { status: g.status, data: { message: 'no status in the answer' } })
    if (g.data.status !== 'draft') return { ...(await settle(env, ledger, week, c.at, { id, status: g.data.status }, f)), ...extra }
    // and only by the run that still holds the claim
    if (!(await ledger.held(week, c.at))) return { ...(await outlived(env, ledger, week, c.at, id, f)), ...extra }
    const s = await resend(env, 'POST', `/broadcasts/${encodeURIComponent(id)}/send`, {}, { fetch: f })
    if (!s.ok) throw fail('send', s)
    // it left; if the claim passed meanwhile, the run that holds it finds the broadcast in Resend and records it
    if (!(await ledger.record(week, c.at, 'sent', id))) alert(`${week} was sent, but the claim had passed to another run, which records it from Resend`, { step: 'send', week, id })
    return { sent: id, week, status: 'sent', ...extra }
  } catch (e) {
    await ledger.release(week, c.at).catch(() => {})
    throw e
  }
}
