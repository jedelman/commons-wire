// Shared by the email Worker's modules. No dependencies.
//
// Ported from autonomist (jedelman/autonomist, branch ccr-34af52aa-x6evh7), where each was tested: setting and
// visitorId/visitorHash (worker/limits.js), normalizeEmail and sha256hex (worker/invites.js), and inboxOf, count and
// the HMAC under IP_SALT (worker/newsletter.js).

/** Commons Wire on GitHub Pages: where the published issues and their manifest are. */
export const SITE = 'https://jedelman.github.io/commons-wire/'
/** This Worker's own address (Jason's proposed host); PUBLIC_ORIGIN overrides it. */
export const ORIGIN = 'https://commons-wire.jason-edelman.org'

/** Every response's headers: a strict Content-Security-Policy (no inline script, style or handler) and the rest. */
export const CSP = "default-src 'none'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
export const SECURITY = { 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), interest-cohort=()' }

export const originOf = (env) => String(env.PUBLIC_ORIGIN || ORIGIN).replace(/\/$/, '')
export const siteOf = (env) => String(env.SITE_URL || SITE).replace(/\/?$/, '/')

/**
 * Whether the list is open: Resend's key (a secret), the segment subscribers are added to, the sender, and the KV
 * namespace. Without every one, the sign-up refuses and nothing is sent (fails closed). Signing up also needs IP_SALT.
 */
export const ready = (env) => Boolean(env?.KV && env.RESEND_API_KEY && env.RESEND_SEGMENT_ID && env.NEWSLETTER_FROM)
export const signupOpen = (env) => ready(env) && Boolean(env.IP_SALT)

export const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')

const enc = new TextEncoder()
export async function sha256hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', enc.encode(s))
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

async function hmacHex(secret, data, bytes = 16) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(data)))
  return [...sig.slice(0, bytes)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** A numeric setting. A typo must not switch a limit off: anything not a finite number >= min falls back. */
export function setting(value, fallback, { min = 0, max = Infinity } = {}) {
  const n = Number(value)
  if (value === undefined || value === '' || !Number.isFinite(n) || n < min) return fallback
  return Math.min(n, max)
}

/** Who a visitor is, for per-visitor limits: the /64 for IPv6, the address for IPv4. */
export function visitorId(ip) {
  if (!ip) return 'unknown'
  if (!ip.includes(':')) return ip
  const [head, tail = ''] = ip.toLowerCase().split('::')
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const groups = [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`
}

/** A visitor's id hashed under a salt, so the limits never store a network address. */
export const visitorHash = (salt, ip) => hmacHex(salt, visitorId(ip))

/** An inbox's mark, keyed with IP_SALT, so no one reading KV can test a guessed address against it. */
export const inboxMark = (env, inbox) => hmacHex(env.IP_SALT, `inbox:${inbox}`)

const EMAIL = /^[^\s@<>()",;:]+@[^\s@<>()"',;:]+\.[A-Za-z0-9-]{2,}$/
const clip = (s, n) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n)

/** A plausible email address, trimmed and lowercased, or null. */
export function normalizeEmail(input) {
  const email = clip(input, 254).toLowerCase()
  return EMAIL.test(email) ? email : null
}

/** The inbox an address reaches, so "name+1@" and "name+2@" (and Gmail's dotted spellings) count as one. */
export function inboxOf(email) {
  const [local, domain] = String(email).toLowerCase().split('@')
  const l = local.replace(/\+.*$/, '')
  return domain === 'gmail.com' || domain === 'googlemail.com' ? `${l.replace(/\./g, '')}@gmail.com` : `${l}@${domain}`
}

// Workers KV takes one write a second per key, and a second write throws. So nothing in this Worker writes a key twice
// in a request or a run: counters are one key per event, counted by listing, and each step of a send has its own key.
export async function count(kv, prefix, max = 1000) {
  let n = 0, cursor
  do {
    const page = await kv.list({ prefix, cursor })
    n += page.keys.length
    cursor = page.list_complete || n >= max ? undefined : page.cursor
  } while (cursor)
  return n
}

/** Every key under a prefix (for the few, small lists this Worker keeps). */
export async function keysOf(kv, prefix, max = 1000) {
  const names = []
  let cursor
  do {
    const page = await kv.list({ prefix, cursor })
    names.push(...page.keys.map((k) => k.name))
    cursor = page.list_complete || names.length >= max ? undefined : page.cursor
  } while (cursor)
  return names
}

export const nonce = () => crypto.randomUUID().slice(0, 8)

/** Anything that looks like an email address, taken out of a line before it's logged. */
export const scrub = (s) => String(s ?? '').replace(/[^\s@<>"'(),;:]+@[^\s@<>"'(),;:]+/g, '[address]')

/** One log line, as JSON, with every string scrubbed of addresses. Addresses never go in a log. */
export function log(fields) {
  const out = {}
  for (const [k, v] of Object.entries(fields)) out[k] = typeof v === 'string' ? scrub(v).slice(0, 300) : v
  console.log(JSON.stringify({ worker: 'commons-wire-email', ...out }))
}
