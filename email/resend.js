// Resend's API, as autonomist calls it (worker/newsletter.js, resend and fail), and the guard that keeps content from
// becoming a Resend template tag (noTags).

const API = 'https://api.resend.com'

/** Resend's unsubscribe placeholder: in a broadcast it becomes each recipient's own one-click unsubscribe link. */
export const UNSUBSCRIBE = '{{{RESEND_UNSUBSCRIBE_URL}}}'

/** One call to Resend's API: { ok, status, data }. Resend refuses a request without a User-Agent. */
export async function resend(env, method, path, body, { fetch: f = fetch, idempotencyKey } = {}) {
  const headers = { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'User-Agent': 'commons-wire/1.0' }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey
  const res = await f(`${API}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  let data = null
  try { data = await res.json() } catch { /* an empty or non-JSON body */ }
  return { ok: res.ok, status: res.status, data }
}

/** The same call, with a network failure answered as status 0 instead of thrown. */
export const call = (env, method, path, body, opts) => resend(env, method, path, body, opts).catch((e) => ({ ok: false, status: 0, data: { message: String(e?.message || e) } }))

export const fail = (what, r) => new Error(`${what}: Resend ${r.status}${r.data?.name ? ` ${r.data.name}` : ''}${r.data?.message ? `: ${String(r.data.message).slice(0, 200)}` : ''}`)

/**
 * Resend reads {{...}} in a broadcast as a template tag. Nothing from an issue may become one: a zero-width space goes
 * after every brace that's followed by another, so no run of braces survives.
 */
export const noTags = (s) => String(s).replace(/\{(?=\{)/g, '{​').replace(/\}(?=\})/g, '}​')

/** Control characters out (all but tab, newline and carriage return). */
export const clean = (x) => String(x ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
