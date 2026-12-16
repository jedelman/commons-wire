// Signing up: the form, the confirmation email, the Confirm button. Ported from autonomist (jedelman/autonomist,
// branch ccr-34af52aa-x6evh7, worker/newsletter.js: subscribe, confirm and confirmationEmail), simplified to one list.
//
// - Double opt-in. The form sends an address; one email goes to it with a link; only pressing Confirm on the page that
//   link opens adds the address to Resend's segment. The token is in the link's #fragment, which never reaches a
//   server, and confirming takes a press, so a mail scanner that fetches the link confirms nothing.
// - Addresses are private. They live in Resend. The ledger (ledger.js) holds one only while its confirmation is
//   pending, for two days, encrypted under a key derived from its token and kept under a hash of the token. None is
//   ever logged, written to a record or put on a page.
// - Abuse is bounded: a honeypot field; a rate per visitor at the Worker (worker.js, API_LIMIT); confirmation emails
//   per day for the whole site, checked first; sign-ups per visitor per day (an HMAC of the network address); and one
//   confirmation per inbox per day ("+tags" and Gmail's dots don't make a new inbox), marked before sending and kept
//   if the send may have gone. All three are checked and counted in one step in the ledger, so requests in parallel
//   can't slip past them. Only a definite refusal from Resend (a 4xx: nothing was sent) undoes the inbox's mark and
//   gives back the site's count. Someone who rotates networks can still spend the site's daily cap; no one can send
//   one inbox more than one confirmation a day.
// - One Confirm press at a time: the press takes the pending confirmation in the ledger, so a second press (a double
//   click, a second tab) waits rather than run alongside it.
// - An address whose contact in Resend is unsubscribed is never signed up again from here (see confirm).
import { esc, sha256hex, setting, normalizeEmail, inboxOf, inboxMark, log, originOf, siteOf, ready, signupOpen, seal, unseal } from './lib.js'
import { call } from './resend.js'
import { ledgerOf } from './ledger.js'

const TOKEN = /^[A-Za-z0-9_-]{43}$/
const token = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const DAY_MS = 86400_000
// After Resend's rate limit (429), the confirmation is asked for once more, after this long.
const RETRY_MS = 1000
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms))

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

/** Resend's answers to a request whose idempotency key it has seen: the confirmation went (or is going) already. */
const repeated = (r) => r.status === 409 && ['invalid_idempotent_request', 'concurrent_idempotent_requests'].includes(r.data?.name)

/**
 * POST /api/subscribe { email, website }: { status, body }. The answer is the same whether or not the address was
 * asked before; only a failed send says otherwise. `wait` is the pause before the retry after a 429 (the tests set it).
 */
export async function subscribe({ env, body, visitor, fetch: f = fetch, now = Date.now(), wait = pause }) {
  if (!signupOpen(env)) return NOT_OPEN
  if (!body || typeof body !== 'object') return { status: 400, body: { error: 'Send your email address.' } }
  const sent = { status: 200, body: { ok: true, note: 'Check your email for a link to confirm. Nothing comes until you do.' } }
  if (body.website) return sent // the honeypot: people never fill it in
  const email = normalizeEmail(body.email)
  if (!email) return { status: 400, body: { error: "That email address doesn't look right." } }
  const day = new Date(now).toISOString().slice(0, 10)
  const inbox = await inboxMark(env, inboxOf(email))
  const t = token()
  const tokenHash = await sha256hex(t)
  const ledger = ledgerOf(env)
  // one step in the ledger: the site's cap first (so its answer is the same for every address), then the visitor's,
  // then the inbox's mark; only if all three pass is the confirmation counted and kept pending
  const a = await ledger.admit({
    day, visitor, inbox, tokenHash, sealed: await seal(t, email), expires: now + 2 * DAY_MS,
    siteCap: setting(env.NEWSLETTER_CONFIRMS_DAILY, 100, { min: 1, max: 1000 }),
    visitorCap: setting(env.NEWSLETTER_PER_VISITOR_DAILY, 5, { min: 1, max: 100 }),
  })
  if (a.cap === 'site') return { status: 429, body: { error: 'Sign-ups are paused for the rest of today (UTC). Try again tomorrow.' } }
  if (a.cap === 'visitor') return { status: 429, body: { error: 'Too many sign-ups from here today. Try again tomorrow.' } }
  if (!a.send) return sent // this inbox was sent its confirmation today
  const mail = confirmationEmail({ link: `${originOf(env)}/confirm/#t=${t}`, site: siteOf(env) })
  // one key per inbox, per UTC day and per attempt (a new attempt only after Resend refused the last, sending nothing),
  // so Resend itself sends that inbox one confirmation a day whatever happens here
  const ask = () => call(env, 'POST', '/emails', { from: env.NEWSLETTER_FROM, to: [email], ...mail }, { fetch: f, idempotencyKey: `confirm/${inbox}/${day}/${a.attempt}` })
  let r = await ask()
  if (r.status === 429) { // Resend's rate limit: nothing was sent; once more, after a pause
    await wait(RETRY_MS)
    r = await ask()
  }
  if (r.ok || repeated(r)) return sent
  log({ step: 'confirmation', ok: false, status: r.status, error: r.data?.name || null })
  // A refusal (a 4xx, a second 429 included) sent nothing: the sign-up is undone in the ledger (the address forgotten,
  // the inbox's mark cleared, the site's count given back), so asking again sends one. After a timeout or a 5xx the
  // email may have gone: the mark stays (no second one today), and its link keeps working.
  if (r.status >= 400 && r.status < 500) {
    await ledger.refused({ day, inbox, tokenHash, attempt: a.attempt })
    return { status: 502, body: { error: "The confirmation email couldn't be sent. Try again in a little while." } }
  }
  return { status: 502, body: { error: "The confirmation email may not have been sent. If it hasn't come within the hour, try again tomorrow." } }
}

const down = (r) => r.status === 0 || r.status === 429 || r.status >= 500

/** What the confirm page says to an address that unsubscribed before. */
export const UNSUBSCRIBED = "This address has unsubscribed from these emails before, so it can't be signed up again from this page."

/**
 * POST /api/confirm { token }: the pending address in the segment, once.
 *
 * It reads the contact first. Only if Resend answers 404 is it created, with nothing but its address, and read back;
 * then it goes the normal way. A subscribed contact is added to the segment (if it isn't in it already).
 *
 * A contact that is unsubscribed is left exactly as it is. Resend's "unsubscribed" is one flag per contact for the
 * whole account, not one per list: clearing it would restart every list on the account that the address left. So this
 * page never clears it, never adds such a contact to the segment and never takes it out of any other: it says why
 * instead, and the pending confirmation is forgotten.
 */
export async function confirm({ env, body, fetch: f = fetch, now = Date.now() }) {
  if (!ready(env)) return NOT_OPEN
  const t = String(body?.token || '')
  if (!TOKEN.test(t)) return { status: 400, body: { error: "That link isn't complete. Open it again from the email." } }
  const ledger = ledgerOf(env)
  const tokenHash = await sha256hex(t)
  // this press takes the pending confirmation; a second press while it works is told to wait
  const p = await ledger.take(tokenHash, now)
  if (p?.busy) return { status: 429, body: { error: 'That link is being confirmed already. Wait a moment, then press Confirm again.' } }
  const email = p ? await unseal(t, p.sealed) : null
  if (!email) {
    if (p) await ledger.forget(tokenHash) // a record this token can't open never will
    return { status: 400, body: { error: 'That link has expired or was already used. Sign up again on this page.' } }
  }
  const seg = env.RESEND_SEGMENT_ID
  // a failed press gives the pending confirmation back, so the link works again
  const failed = async (step, r) => {
    log({ step: `confirm:${step}`, ok: false, status: r.status, error: r.data?.name || null })
    await ledger.putBack(tokenHash, p.at)
    return { status: 502, body: { error: "That didn't go through. Try the link again in a little while." } }
  }
  const api = (method, path, b) => call(env, method, path, b, { fetch: f })
  const read = () => api('GET', `/contacts/${encodeURIComponent(email)}`)
  let c = await read()
  if (c.status === 404) {
    const created = await api('POST', '/contacts', { email })
    if (down(created)) return failed('create', created)
    c = await read()
  }
  if (!c.ok || !c.data?.id) return failed('read', c)
  if (c.data.unsubscribed !== false) {
    await ledger.forget(tokenHash)
    log({ step: 'confirm', ok: false, reason: 'unsubscribed before' })
    return { status: 409, body: { error: UNSUBSCRIBED } }
  }
  const id = encodeURIComponent(c.data.id)
  // the segments it's in, a page at a time (a contact in more than ten pages of them fails closed)
  let inSegment = false
  for (let after = null, pages = 0; ; pages++) {
    if (pages >= 10) return failed('segments', { status: 0 })
    const r = await api('GET', `/contacts/${id}/segments?limit=100${after ? `&after=${encodeURIComponent(after)}` : ''}`)
    if (!r.ok) return failed('segments', r)
    const list = Array.isArray(r.data?.data) ? r.data.data : []
    if (list.some((x) => x?.id === seg)) { inSegment = true; break }
    if (!r.data?.has_more || !list.length) break
    after = list.at(-1)?.id
  }
  if (!inSegment) {
    const a = await api('POST', `/contacts/${id}/segments/${encodeURIComponent(seg)}`)
    if (!a.ok) return failed('segment', a)
  }
  await ledger.forget(tokenHash)
  return { status: 200, body: { ok: true, note: "You're subscribed. The next issue of Commons Wire comes by email." } }
}
