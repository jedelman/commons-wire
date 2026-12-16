// Signing up: the form, the confirmation email, the Confirm button. Ported from autonomist (jedelman/autonomist,
// branch ccr-34af52aa-x6evh7, worker/newsletter.js: subscribe, confirm and confirmationEmail), simplified to one list.
//
// - Double opt-in. The form sends an address; one email goes to it with a link; only pressing Confirm on the page that
//   link opens adds the address to Resend's segment. The token is in the link's #fragment, which never reaches a
//   server, and confirming takes a press, so a mail scanner that fetches the link confirms nothing.
// - Addresses are private. They live in Resend. KV holds one only while its confirmation is pending, under a hash of
//   its token, for two days. None is ever logged, written to a record or put on a page.
// - Abuse is bounded: a honeypot field; confirmation emails per day for the whole site, checked first; sign-ups per
//   visitor per day (an HMAC of the network address); and one confirmation per inbox per day ("+tags" and Gmail's dots
//   don't make a new inbox), marked before sending. Someone who rotates networks can still spend the site's daily cap;
//   no one can send one inbox more than one confirmation a day.
import { esc, sha256hex, setting, normalizeEmail, inboxOf, inboxMark, count, nonce, log, originOf, siteOf, ready, signupOpen } from './lib.js'
import { call } from './resend.js'

const TOKEN = /^[A-Za-z0-9_-]{43}$/
const token = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const DAY = 86400

export const NOT_OPEN = { status: 503, body: { error: "Commons Wire by email isn't open yet." } }

// The issues' email look (scripts/render.mjs, issueEmail): ink on paper, the red for what to act on.
const C = { ink: '#1a1714', paper: '#f2ece0', red: '#a0291c', mute: '#6b645c', rule: '#cfc6b4' }
const SERIF = "Georgia, 'Times New Roman', serif"
const MONO = "'Courier New', Courier, monospace"
const ABOUT = "Commons Wire is a weekly read of research and economic analysis through one framework: who holds shared things, how they get enclosed, and what works instead. It's part of Power Explained."

export function confirmationEmail({ link, site }) {
  const text = `Someone, probably you, asked to get Commons Wire by email at this address.

To confirm, open this link and press Confirm:
${link}

If it wasn't you, ignore this email. Nothing more will be sent, and the request is forgotten in two days.

${ABOUT} Every issue is on the web: ${site}`
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="color-scheme" content="light">
<title>Confirm: Commons Wire by email</title>
</head>
<body style="margin:0;padding:0;background:${C.paper};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.paper};">
<tr><td align="center" style="padding:24px 14px;">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:560px;">
<tr><td style="border-bottom:2px solid ${C.ink};padding:0 0 10px;font-family:${SERIF};font-size:15px;font-weight:bold;letter-spacing:2px;text-transform:uppercase;color:${C.ink};">Commons Wire</td></tr>
<tr><td style="padding:24px 0 0;font-family:${SERIF};font-size:16px;line-height:1.7;color:${C.ink};">
<p style="font-family:${MONO};font-size:11px;letter-spacing:1.5px;text-transform:uppercase;color:${C.red};margin:0 0 12px;">By email</p>
<p style="margin:0 0 16px;">Someone, probably you, asked to get Commons Wire by email at this address.</p>
<p style="margin:22px 0;"><a href="${esc(link)}" style="display:inline-block;font-family:${MONO};font-size:13px;letter-spacing:1.5px;text-transform:uppercase;color:${C.paper};background:${C.red};text-decoration:none;padding:12px 18px;">Confirm on the page &rarr;</a></p>
<p style="margin:0 0 16px;">The link opens a page with a Confirm button; press it to start getting Commons Wire. If it wasn't you, ignore this email. Nothing more will be sent, and the request is forgotten in two days.</p>
</td></tr>
<tr><td style="padding:14px 0 0;border-top:1px solid ${C.rule};font-family:${SERIF};font-size:13px;line-height:1.6;color:${C.mute};">
${esc(ABOUT)} Every issue is on the web: <a href="${esc(site)}" style="color:${C.mute};text-decoration:underline;">${esc(site)}</a>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`
  return { subject: 'Confirm: Commons Wire by email', html, text }
}

/**
 * POST /api/subscribe { email, website }: { status, body }. The answer is the same whether or not the address was
 * asked before; only a failed send says otherwise, so the person can try again.
 */
export async function subscribe({ env, body, visitor, fetch: f = fetch, now = Date.now(), sleep = (ms) => new Promise((ok) => setTimeout(ok, ms)) }) {
  if (!signupOpen(env)) return NOT_OPEN
  if (!body || typeof body !== 'object') return { status: 400, body: { error: 'Send your email address.' } }
  const sent = { status: 200, body: { ok: true, note: 'Check your email for a link to confirm. Nothing comes until you do.' } }
  if (body.website) return sent // the honeypot: people never fill it in
  const email = normalizeEmail(body.email)
  if (!email) return { status: 400, body: { error: "That email address doesn't look right." } }
  const kv = env.KV
  const day = new Date(now).toISOString().slice(0, 10)
  // the site's cap first, so its answer is the same for every address
  const cap = setting(env.NEWSLETTER_CONFIRMS_DAILY, 100, { min: 1, max: 1000 })
  if ((await count(kv, `confirmation:${day}:`, cap)) >= cap) return { status: 429, body: { error: 'Sign-ups are paused for the rest of today (UTC). Try again tomorrow.' } }
  const perVisitor = setting(env.NEWSLETTER_PER_VISITOR_DAILY, 5, { min: 1, max: 100 })
  if ((await count(kv, `signup:${day}:${visitor}:`, perVisitor)) >= perVisitor) return { status: 429, body: { error: 'Too many sign-ups from here today. Try again tomorrow.' } }
  await kv.put(`signup:${day}:${visitor}:${nonce()}`, '', { expirationTtl: 2 * DAY })
  // one confirmation per inbox a day, marked before sending: asking again (or in parallel) sends nothing, and says the same
  const asked = `asked:${await inboxMark(env, inboxOf(email))}`
  if (await kv.get(asked)) return sent
  await kv.put(asked, '1', { expirationTtl: DAY })
  await kv.put(`confirmation:${day}:${nonce()}`, '', { expirationTtl: 2 * DAY })
  const t = token()
  const hash = await sha256hex(t)
  await kv.put(`pending:${hash}`, JSON.stringify({ email, at: new Date(now).toISOString() }), { expirationTtl: 2 * DAY })
  const mail = confirmationEmail({ link: `${originOf(env)}/confirm/#t=${t}`, site: siteOf(env) })
  const r = await call(env, 'POST', '/emails', { from: env.NEWSLETTER_FROM, to: [email], ...mail }, { fetch: f, idempotencyKey: `confirm/${hash.slice(0, 40)}` })
  if (!r.ok) {
    log({ step: 'confirmation', ok: false, status: r.status, error: r.data?.name || null })
    // nothing was sent: forget the address and the mark, so the person can try again (after a second, KV's write limit)
    await sleep(1100)
    await kv.delete(`pending:${hash}`).catch(() => {})
    await kv.delete(asked).catch(() => {})
    return { status: 502, body: { error: "The confirmation email couldn't be sent. Try again later." } }
  }
  return sent
}

// An address in a path as Resend's docs write it: "@" and "+" as they are, anything else encoded.
const pathEmail = (email) => encodeURIComponent(email).replace(/%40/g, '@').replace(/%2B/gi, '+')
const down = (r) => r.status === 0 || r.status === 429 || r.status >= 500

/**
 * POST /api/confirm { token }: the pending address subscribed and in the segment, once.
 *
 * It reads the contact first, and creates it only if Resend answers 404: a new address is created subscribed and in
 * the segment, and read back (Resend's docs don't say what creating an existing contact returns). An address that's
 * subscribed already is added to the segment.
 *
 * An address that unsubscribed is the careful case. Resend's "unsubscribed" is one flag per contact for the whole
 * account, not per list: clearing it would also restart every other list on the account that the address left (if
 * the account sends another newsletter too). So it's first taken out of every other segment it's in, and that is
 * read back; only then is the flag cleared and the address added here. If that can't be done or confirmed, nothing
 * changes and the person is asked to try later (fails closed): an unsubscribe is never undone for a list they didn't
 * confirm, and never silently.
 */
export async function confirm({ env, body, fetch: f = fetch }) {
  if (!ready(env)) return NOT_OPEN
  const t = String(body?.token || '')
  if (!TOKEN.test(t)) return { status: 400, body: { error: "That link isn't complete. Open it again from the email." } }
  const kv = env.KV
  const key = `pending:${await sha256hex(t)}`
  const pending = await kv.get(key, 'json')
  if (!pending?.email) return { status: 400, body: { error: 'That link has expired or was already used. Sign up again on this page.' } }
  const seg = env.RESEND_SEGMENT_ID
  const failed = (step, r) => {
    log({ step: `confirm:${step}`, ok: false, status: r.status, error: r.data?.name || null })
    return { status: 502, body: { error: "That didn't go through. Try the link again in a little while." } }
  }
  const api = (method, path, b) => call(env, method, path, b, { fetch: f })
  const read = () => api('GET', `/contacts/${pathEmail(pending.email)}`)
  let c = await read()
  if (c.status === 404) {
    const created = await api('POST', '/contacts', { email: pending.email, unsubscribed: false, segments: [{ id: seg }] })
    if (down(created)) return failed('create', created)
    c = await read()
  }
  if (!c.ok || !c.data?.id) return failed('read', c)
  const id = encodeURIComponent(c.data.id)
  // every segment the contact is in; a list that doesn't fit one page fails closed
  const segments = async () => {
    const r = await api('GET', `/contacts/${id}/segments?limit=100`)
    return r.ok && !r.data?.has_more ? (r.data?.data || []).map((x) => x?.id).filter(Boolean) : null
  }
  let ids = await segments()
  if (!ids) return failed('segments', { status: 0 })
  if (c.data.unsubscribed !== false) {
    // keep every other list's unsubscribe: out of those segments first, read back, and only then subscribed again
    const others = ids.filter((x) => x !== seg)
    for (const other of others) {
      const d = await api('DELETE', `/contacts/${id}/segments/${encodeURIComponent(other)}`)
      if (!d.ok) return failed('keep-unsubscribed', d)
    }
    if (others.length) {
      ids = await segments()
      if (!ids || ids.some((x) => others.includes(x))) return failed('keep-unsubscribed', { status: 0 })
    }
    const p = await api('PATCH', `/contacts/${id}`, { unsubscribed: false })
    if (!p.ok) return failed('resubscribe', p)
  }
  if (!ids.includes(seg)) {
    const a = await api('POST', `/contacts/${id}/segments/${encodeURIComponent(seg)}`)
    if (!a.ok) return failed('segment', a)
  }
  await kv.delete(key)
  return { status: 200, body: { ok: true, note: "You're subscribed. The next issue of Commons Wire comes by email." } }
}
