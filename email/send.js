// Sending: each new weekly issue, exactly once, as a Resend broadcast. Ported from autonomist (jedelman/autonomist,
// branch ccr-34af52aa-x6evh7, worker/newsletter.js: sendNewsletter and sendQueued), reading what to send from the
// published site instead of a queue.
//
// - Hourly, the cron reads issues/index.json from the live Pages site (scripts/render.mjs writes it). The newest issue
//   there is the only one that may go, and only if its entry is whole: a malformed newest entry stops the send rather
//   than let an older issue go in its place. If this issue, or any newer one, has left already, nothing goes.
// - Two records, so an issue goes once. The ledger (ledger.js, one Durable Object) gives one run at a time the claim
//   on a week, counts the tries (four at most) and keeps what left. Resend is the second record: inside the claim, the
//   run first lists Resend's broadcasts for one named for this week. One that has left is recorded and nothing more is
//   done; a draft left over from a run cut short is deleted, and a fresh draft is built from the page as it is now.
// - The draft's status is read again right before it's sent, and it's sent only while it still reads "draft".
//   Resend's idempotency keys don't cover broadcasts, so this read is what keeps a send from happening twice.
// - The email is the issue's own email render (issues/<week>.email.html and .txt), with a notice and Resend's
//   unsubscribe link put in last, in place of a random marker, after anything that reads as a template tag has been
//   broken up.
import { esc, setting, originOf, siteOf, ready } from './lib.js'
import { resend, fail, noTags, clean, UNSUBSCRIBE } from './resend.js'
import { ledgerOf } from './ledger.js'

/** Where the notice goes in an issue's email: scripts/render.mjs writes it there (NOTICE_MARK). */
export const NOTICE_MARK = '<!-- commons-wire:email-notice -->'
const WEEK = /^\d{4}-W\d{2}$/
const DATE = /^\d{4}-\d{2}-\d{2}$/
const MAX_BYTES = 1_000_000
const UA = 'commons-wire-email/1.0 (+https://github.com/jedelman/commons-wire)'

/**
 * Reads a page of the published site: its text, or throws. Only the site's own addresses, no redirect (not even one
 * that stays on the site: the manifest names each page's final address), and at most a megabyte.
 */
export async function readSite(url, site, f, type) {
  if (!String(url).startsWith(site)) throw new Error(`not on the site: ${url}`)
  const res = await f(url, { headers: { 'User-Agent': UA, Accept: type }, redirect: 'manual' })
  if ((res.status >= 300 && res.status < 400) || res.type === 'opaqueredirect') throw new Error(`${url}: a redirect (${res.status}), not followed`)
  if (res.url && !String(res.url).startsWith(site)) throw new Error(`${url}: answered from ${res.url}`)
  if (!res.ok) throw new Error(`${url}: ${res.status}`)
  const text = await res.text()
  if (text.length > MAX_BYTES) throw new Error(`${url}: larger than ${MAX_BYTES} characters`)
  return text
}

const whole = (i, site) => Boolean(i && WEEK.test(i.week) && DATE.test(i.date) && typeof i.title === 'string' && i.title.trim()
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
const PAGES = 20 // broadcasts listed 100 at a time: 2,000 is decades of weekly issues; more fails closed

/** The week's broadcasts in Resend, by name ("Commons Wire <week>: ..."), from every page of the list. */
async function broadcastsFor(env, week, f) {
  const prefix = `Commons Wire ${week}:`
  const found = []
  for (let after = null, page = 0; ; page++) {
    if (page >= PAGES) throw new Error(`list: more than ${PAGES * 100} broadcasts`)
    const r = await resend(env, 'GET', `/broadcasts?limit=100${after ? `&after=${encodeURIComponent(after)}` : ''}`, undefined, { fetch: f })
    if (!r.ok || !Array.isArray(r.data?.data)) throw fail('list', r)
    const list = r.data.data
    found.push(...list.filter((b) => typeof b?.name === 'string' && b.name.startsWith(prefix)))
    if (!r.data.has_more || !list.length) return found
    after = list.at(-1).id
  }
}

/** A status that isn't "draft", recorded for good and logged: { alreadyLeft, status } or, for a person, an alert. */
function settle(ledger, week, b, now) {
  const status = String(b.status)
  const left = LEFT.has(status)
  // the cron logs what sendLatest returns ({ alreadyLeft, status }); what a person must look at goes to the error log
  if (!left) console.error(JSON.stringify({ worker: 'commons-wire-email', step: 'send', week, id: b.id, status, alert: `the broadcast for ${week} reads "${status}" in Resend: not sent again; a person should look at it` }))
  return ledger.record(week, status, b.id, now).then(() => (left ? { alreadyLeft: b.id, week, status } : { stopped: b.id, week, status }))
}

/**
 * Sends the newest published issue, once. Hourly; does nothing without the list's config. Returns what it did:
 * { sent, week, status }, { alreadyLeft | stopped, week, status }, { already }, { skipped }, { busy }, { gaveUp },
 * { refused } or { none }, with `dropped` when the manifest had malformed older entries. Throws when a step fails;
 * the claim is given back first, so the next hourly run tries again.
 */
export async function sendLatest({ env, now = new Date(), fetch: f = fetch }) {
  if (!ready(env)) return { skipped: 'not configured' }
  const t = now.getTime()
  const m = await readManifest(env, f)
  if (m.refused) {
    console.error(JSON.stringify({ worker: 'commons-wire-email', step: 'send', refused: m.refused, alert: 'nothing sent: fix issues/index.json' }))
    return { refused: m.refused, ...(m.week ? { week: m.week } : {}) }
  }
  const extra = m.dropped.length ? { dropped: m.dropped } : {}
  if (!m.issues.length) return { none: true, ...extra }
  const issue = m.issues[0]
  const week = issue.week
  // an issue that has waited longer than this is old news by email (the list switched on late, or sending was off)
  const maxAge = setting(env.NEWSLETTER_MAX_AGE_DAYS, 14, { min: 1, max: 365 })
  if (t - Date.parse(`${issue.date}T00:00:00Z`) > maxAge * 86400_000) return { skipped: 'too old to send', week, ...extra }
  const ledger = ledgerOf(env)
  const c = await ledger.claim(week, t)
  if (c.state === 'sent') return { already: week, status: c.status, ...extra }
  // never an older issue after a newer one (an issue taken down from the site doesn't bring back the one before it)
  if (c.state === 'newer') return { skipped: 'a newer issue was sent', week, newest: c.newest, ...extra }
  if (c.state === 'busy') return { busy: week, ...extra }
  if (c.state === 'gave-up') return { gaveUp: week, tries: c.tries, ...extra }
  try {
    // Resend is the second record: a broadcast for this week that isn't a draft has left (or was stopped by a person)
    const mine = await broadcastsFor(env, week, f)
    const gone = mine.find((b) => b.status !== 'draft')
    if (gone) return { ...(await settle(ledger, week, gone, t)), ...extra }
    // drafts left by a run cut short are deleted (Resend deletes only drafts and scheduled ones), and the issue is
    // built afresh from the page as it is now
    for (const d of mine) {
      const r = await resend(env, 'DELETE', `/broadcasts/${encodeURIComponent(d.id)}`, undefined, { fetch: f })
      if (!r.ok) throw fail('delete', r)
    }
    const site = siteOf(env)
    const [html, text] = await Promise.all([readSite(issue.email_html, site, f, 'text/html'), readSite(issue.email_text, site, f, 'text/plain')])
    const mail = issueEmail(issue, { html, text, origin: originOf(env), site })
    // the name is internal to Resend, which refuses one over 70 characters (autonomist's first send, 2026-11-27)
    const r = await resend(env, 'POST', '/broadcasts', { segment_id: env.RESEND_SEGMENT_ID, from: env.NEWSLETTER_FROM, name: `Commons Wire ${week}: ${clean(issue.title)}`.slice(0, 70), ...mail }, { fetch: f })
    if (!r.ok || !r.data?.id) throw fail('create', r)
    const id = r.data.id
    await ledger.noteDraft(week, id)
    // read again right before sending: only a draft is sent
    const g = await resend(env, 'GET', `/broadcasts/${encodeURIComponent(id)}`, undefined, { fetch: f })
    if (!g.ok) throw fail('status', g)
    if (!g.data?.status) throw fail('status', { status: g.status, data: { message: 'no status in the answer' } })
    if (g.data.status !== 'draft') return { ...(await settle(ledger, week, { id, status: g.data.status }, t)), ...extra }
    const s = await resend(env, 'POST', `/broadcasts/${encodeURIComponent(id)}/send`, {}, { fetch: f })
    if (!s.ok) throw fail('send', s)
    await ledger.record(week, 'sent', id, t)
    return { sent: id, week, status: 'sent', ...extra }
  } catch (e) {
    await ledger.release(week, c.at).catch(() => {})
    throw e
  }
}
