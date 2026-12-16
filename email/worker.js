// Commons Wire's email list, as one small Worker (Jason, 2026-12-15: "let's stick to just an email newsletter"; on
// where it lives: "yep, small worker").
//
// - The pages (email/public/): the sign-up page at / and the confirm page at /confirm/, served through this Worker so
//   every response carries a strict Content-Security-Policy: no inline script, no style attribute, no handler.
// - The API: GET /api/status (is the list open?), POST /api/subscribe and POST /api/confirm (signup.js). POSTs only
//   from this site.
// - The cron, hourly: send the newest published issue, once (send.js).
//
// Off unless the KV binding, RESEND_API_KEY (a secret), RESEND_SEGMENT_ID and NEWSLETTER_FROM are all set, and for
// sign-ups IP_SALT (a secret): until then the sign-up refuses and nothing is sent. Ported from autonomist
// (jedelman/autonomist, branch ccr-34af52aa-x6evh7, worker/index.js), where this routing was tested.
import { subscribe, confirm, NOT_OPEN } from './signup.js'
import { sendLatest } from './send.js'
import { signupOpen, visitorHash, originOf, log, SECURITY } from './lib.js'

// The main module exports only its handlers: the Workers runtime reads every named export as an entrypoint.
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY } })

function withSecurity(res) {
  const r = new Response(res.body, res)
  for (const [k, v] of Object.entries(SECURITY)) r.headers.set(k, v)
  return r
}

// POSTs must come from this site
function sameOrigin(req, env) {
  const origin = req.headers.get('Origin')
  if (!origin) return false
  return origin === new URL(req.url).origin || origin === originOf(env)
}

async function readJson(req, max = 2000) {
  const text = await req.text()
  if (text.length > max) throw new Error('too large')
  return JSON.parse(text)
}

async function api(req, env, path) {
  if (req.method === 'GET' && path === '/api/status') return json({ open: signupOpen(env) })
  if (req.method !== 'POST' || (path !== '/api/subscribe' && path !== '/api/confirm')) return json({ error: 'Not found.' }, 404)
  if (!sameOrigin(req, env)) return json({ error: 'Not from this site.' }, 403)
  if (!signupOpen(env)) return json(NOT_OPEN.body, NOT_OPEN.status)
  let body
  try { body = await readJson(req) } catch { return json({ error: 'Send the form as JSON.' }, 400) }
  const out = path === '/api/subscribe'
    ? await subscribe({ env, body, visitor: await visitorHash(env.IP_SALT, req.headers.get('CF-Connecting-IP')) })
    : await confirm({ env, body })
  return json(out.body, out.status)
}

export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname
    if (path.startsWith('/api/')) return api(req, env, path)
    if (!env.ASSETS) return withSecurity(new Response('Not found.', { status: 404 }))
    return withSecurity(await env.ASSETS.fetch(req))
  },

  async scheduled(event, env, ctx) {
    const run = sendLatest({ env, now: new Date(event.scheduledTime || Date.now()) })
      .then((r) => log({ step: 'send', ...r }))
      .catch((e) => log({ step: 'send', ok: false, error: String(e?.message || e) }))
    ctx.waitUntil(run)
    await run
  },
}
