// Commons Wire's email list, as one small Worker (Jason, 2026-12-15: "let's stick to just an email newsletter"; on
// where it lives: "yep, small worker"). main.js is the entry: it exports these handlers and the Ledger class.
//
// - The pages (email/public/): the sign-up page at / and the confirm page at /confirm/, served through this Worker so
//   every response carries a strict Content-Security-Policy (no inline script, no style attribute, no handler) and HSTS.
// - The API: GET /api/status (is the list open?), POST /api/subscribe and POST /api/confirm (signup.js). POSTs only
//   from this site, on its own host, with a small body, and at most API_LIMIT's rate per visitor (wrangler.toml,
//   [[ratelimits]]), checked before anything else is done with them.
// - The cron, hourly: tidy the ledger (expired confirmations, old counters) and send the newest published issue, once
//   (send.js). A run that fails says so in the error log, with an alert; the next hour's run tries again.
//
// Off unless the LEDGER binding (the Durable Object), RESEND_API_KEY (a secret), RESEND_SEGMENT_ID and NEWSLETTER_FROM
// are all set, and for sign-ups IP_SALT (a secret): until then the sign-up refuses and nothing is sent. Ported from
// autonomist (jedelman/autonomist, branch ccr-34af52aa-x6evh7, worker/index.js), where this routing was tested.
import { subscribe, confirm, NOT_OPEN } from './signup.js'
import { sendLatest } from './send.js'
import { signupOpen, visitorHash, originOf, log, alert, readCapped, TooLarge, SECURITY } from './lib.js'
import { ledgerOf } from './ledger.js'

// The largest request body the API reads: a form with an address, or a token.
const MAX_BODY = 2000

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY } })

function withSecurity(res) {
  const r = new Response(res.body, res)
  for (const [k, v] of Object.entries(SECURITY)) r.headers.set(k, v)
  return r
}

// POSTs must come from this site (the Origin header) and be made to it (the request's own host): a copy of the Worker
// on another host, such as its workers.dev address, signs no one up.
function sameSite(req, env) {
  const origin = req.headers.get('Origin')
  if (!origin || (origin !== new URL(req.url).origin && origin !== originOf(env))) return false
  return onHost(req, env)
}
const onHost = (req, env) => new URL(req.url).host === new URL(originOf(env)).host

/** The body as JSON, read no further than `max` bytes: a longer one (declared or not) is refused. */
async function readJson(req, max = MAX_BODY) {
  const declared = req.headers.get('Content-Length')
  if (declared !== null && !(Number(declared) <= max)) throw new TooLarge()
  return JSON.parse(new TextDecoder().decode(await readCapped(req.body, max)))
}

async function api(req, env, path) {
  if (req.method === 'GET' && path === '/api/status') return json({ open: signupOpen(env) && onHost(req, env) })
  if (req.method !== 'POST' || (path !== '/api/subscribe' && path !== '/api/confirm')) return json({ error: 'Not found.' }, 404)
  if (!sameSite(req, env)) return json({ error: 'Not from this site.' }, 403)
  if (!signupOpen(env)) return json(NOT_OPEN.body, NOT_OPEN.status)
  // Per visitor (an HMAC of the network address, as the daily limits use), before the body is read, anything is sealed
  // or the ledger is called: Cloudflare's rate limiter answers in the Worker, so a flood of either POST never reaches
  // the one Durable Object. Without the binding (the tests), only the ledger's daily limits apply.
  const visitor = await visitorHash(env.IP_SALT, req.headers.get('CF-Connecting-IP'))
  if (env.API_LIMIT && !(await env.API_LIMIT.limit({ key: visitor }))?.success) return json({ error: 'Too many requests from here. Try again in a minute.' }, 429)
  let body
  try { body = await readJson(req) } catch (e) {
    if (e instanceof TooLarge) return json({ error: 'That request is too large.' }, 413)
    return json({ error: 'Send the form as JSON.' }, 400)
  }
  const out = path === '/api/subscribe'
    ? await subscribe({ env, body, visitor })
    : await confirm({ env, body })
  return json(out.body, out.status)
}

export default {
  async fetch(req, env) {
    try {
      const path = new URL(req.url).pathname
      if (path.startsWith('/api/')) return await api(req, env, path)
      if (!env.ASSETS) return withSecurity(new Response('Not found.', { status: 404 }))
      return withSecurity(await env.ASSETS.fetch(req))
    } catch (e) {
      log({ step: 'fetch', ok: false, error: String(e?.message || e) })
      return json({ error: 'Something went wrong. Try again later.' }, 500)
    }
  },

  async scheduled(event, env, ctx) {
    // for the cleanup and the issue's age only: the claim on a week is timed by the ledger's own clock, since a run
    // delivered late carries a scheduled time from before it began
    const now = event.scheduledTime || Date.now()
    const run = (async () => {
      // tidy the ledger every hour, whether or not the list is open
      if (env.LEDGER) {
        await ledgerOf(env).cleanup(now)
          .then((r) => { if (r.pending || r.counts) log({ step: 'cleanup', ...r }) })
          .catch((e) => alert('the ledger could not be tidied; the next hourly run tries again', { step: 'cleanup', ok: false, error: String(e?.message || e) }))
      }
      await sendLatest({ env, now: new Date(now) })
        .then((r) => log({ step: 'send', ...r }))
        .catch((e) => alert('the send failed; the next hourly run tries again, until the issue is older than NEWSLETTER_MAX_AGE_DAYS', { step: 'send', ok: false, error: String(e?.message || e) }))
    })()
    ctx.waitUntil(run)
    await run
  },
}
