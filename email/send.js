// Sending: each new weekly issue, exactly once, as a Resend broadcast. Ported from autonomist (jedelman/autonomist,
// branch ccr-34af52aa-x6evh7, worker/newsletter.js: sendNewsletter and sendQueued), reading what to send from the
// published site instead of a queue.
//
// - Hourly, the cron reads issues/index.json from the live Pages site (scripts/render.mjs writes it). The newest issue
//   there is the only one that may go. If it, or any issue newer than it, was sent already, nothing goes: an older
//   issue is never sent after a newer one.
// - One broadcast per issue. A draft is created and its id kept; its status is read before it's sent, and it's sent
//   only while it's still a draft, so a run cut short never sends an issue twice (Resend's idempotency keys don't
//   cover broadcasts).
// - Each step has its own KV key, written once: a try (`try:<week>:<hour>`), the draft's id (`draft:<week>`) and the
//   send (`sent:<week>`). One try an hour, which also keeps two overlapping runs from each sending; four in all.
// - The email is the issue's own email render (issues/<week>.email.html and .txt), with a notice and Resend's
//   unsubscribe link put in last, in place of a random marker, after anything that reads as a template tag has been
//   broken up.
import { esc, setting, count, keysOf, originOf, siteOf, ready } from './lib.js'
import { resend, fail, noTags, clean, UNSUBSCRIBE } from './resend.js'

/** Where the notice goes in an issue's email: scripts/render.mjs writes it there (NOTICE_MARK). */
export const NOTICE_MARK = '<!-- commons-wire:email-notice -->'
const WEEK = /^\d{4}-W\d{2}$/
const DATE = /^\d{4}-\d{2}-\d{2}$/
const MAX_BYTES = 1_000_000
const UA = 'commons-wire-email/1.0 (+https://github.com/jedelman/commons-wire)'

/** Reads a page of the published site: its text, or throws. Only the site's own addresses, and at most a megabyte. */
async function readSite(url, site, f, type) {
  if (!String(url).startsWith(site)) throw new Error(`not on the site: ${url}`)
  const res = await f(url, { headers: { 'User-Agent': UA, Accept: type } })
  if (!res.ok) throw new Error(`${url}: ${res.status}`)
  const text = await res.text()
  if (text.length > MAX_BYTES) throw new Error(`${url}: larger than ${MAX_BYTES} characters`)
  return text
}

/** The published issues, newest first: only well-formed entries whose links are the site's own. */
export async function readManifest(env, f = fetch) {
  const site = siteOf(env)
  const data = JSON.parse(await readSite(`${site}issues/index.json`, site, f, 'application/json'))
  const issues = Array.isArray(data?.issues) ? data.issues : []
  return issues
    .filter((i) => i && WEEK.test(i.week) && DATE.test(i.date) && typeof i.title === 'string' && i.title.trim()
      && i.url === `${site}issues/${i.week}.html` && i.email_html === `${site}issues/${i.week}.email.html` && i.email_text === `${site}issues/${i.week}.txt`)
    .sort((a, b) => b.week.localeCompare(a.week))
}

// The notice every email ends with: why it came, that the issue is public, and the unsubscribe link (at `mark`).
const MUTE = '#6b645c'
const SERIF = "Georgia, 'Times New Roman', serif"
const ACCOUNT_WIDE = 'Resend, which sends Commons Wire, keeps one unsubscribe for each address for the whole account, not one for each list: the link also stops any other newsletter sent to you from the same account.'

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

/**
 * Sends the newest published issue, once. Hourly; does nothing without the list's config. Returns what it did:
 * { sent, week, status }, { already }, { skipped }, { gaveUp }, or { none }; throws when Resend refuses a step.
 */
export async function sendLatest({ env, now = new Date(), fetch: f = fetch }) {
  if (!ready(env)) return { skipped: 'not configured' }
  const kv = env.KV
  const issues = await readManifest(env, f)
  if (!issues.length) return { none: true }
  const issue = issues[0]
  const week = issue.week
  const sentWeeks = (await keysOf(kv, 'sent:')).map((k) => k.slice('sent:'.length))
  if (sentWeeks.includes(week)) return { already: week }
  // never an older issue after a newer one (an issue taken down from the site doesn't bring back the one before it)
  const newer = sentWeeks.filter((w) => w > week).sort()
  if (newer.length) return { skipped: 'a newer issue was sent', week, newest: newer.at(-1) }
  // an issue that has waited longer than this is old news by email (the list switched on late, or sending was off)
  const maxAge = setting(env.NEWSLETTER_MAX_AGE_DAYS, 14, { min: 1, max: 365 })
  if (now.getTime() - Date.parse(`${issue.date}T00:00:00Z`) > maxAge * 86400_000) return { skipped: 'too old to send', week }
  const tries = `try:${week}:`
  const thisHour = `${tries}${now.toISOString().slice(0, 13)}`
  if (await kv.get(thisHour)) return { skipped: 'tried this hour', week }
  const tried = await count(kv, tries, 10)
  if (tried >= 4) return { gaveUp: week, tries: tried }
  await kv.put(thisHour, '1', { expirationTtl: 30 * 86400 })
  const draftKey = `draft:${week}`
  let id = await kv.get(draftKey)
  if (!id) {
    const site = siteOf(env)
    const [html, text] = await Promise.all([readSite(issue.email_html, site, f, 'text/html'), readSite(issue.email_text, site, f, 'text/plain')])
    const mail = issueEmail(issue, { html, text, origin: originOf(env), site })
    // the name is internal to Resend, which refuses one over 70 characters (autonomist's first send, 2026-11-27)
    const r = await resend(env, 'POST', '/broadcasts', { segment_id: env.RESEND_SEGMENT_ID, from: env.NEWSLETTER_FROM, name: `Commons Wire ${week}: ${clean(issue.title)}`.slice(0, 70), ...mail }, { fetch: f })
    if (!r.ok || !r.data?.id) throw fail('create', r)
    id = r.data.id
    await kv.put(draftKey, id, { expirationTtl: 60 * 86400 })
  }
  // a send that went through before a run was cut short leaves the broadcast queued or sent: never send it again
  const g = await resend(env, 'GET', `/broadcasts/${encodeURIComponent(id)}`, undefined, { fetch: f })
  if (!g.ok) throw fail('status', g)
  let status = g.data?.status
  if (!status) throw fail('status', { status: g.status, data: { message: 'no status in the answer' } })
  if (status === 'draft') {
    const s = await resend(env, 'POST', `/broadcasts/${encodeURIComponent(id)}/send`, {}, { fetch: f })
    if (!s.ok) throw fail('send', s)
    status = 'sent'
  }
  // kept for good: one small key a week, and the record that keeps an older issue from going after this one
  await kv.put(`sent:${week}`, String(status))
  return { sent: id, week, status }
}
