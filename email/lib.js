// Shared by the email Worker's modules. No dependencies.
//
// Ported from autonomist (jedelman/autonomist, branch ccr-34af52aa-x6evh7), where each was tested: setting and
// visitorId/visitorHash (worker/limits.js), normalizeEmail and sha256hex (worker/invites.js), and inboxOf and the HMAC
// under IP_SALT (worker/newsletter.js).

/** Commons Wire on GitHub Pages: where the published issues and their manifest are. */
export const SITE = 'https://jedelman.github.io/commons-wire/'
/** This Worker's own address (Jason's proposed host); PUBLIC_ORIGIN overrides it. */
export const ORIGIN = 'https://commons-wire.jason-edelman.org'

/**
 * Every response's headers: a strict Content-Security-Policy (no inline script, style or handler), HTTPS only from the
 * first visit on (HSTS), and the rest.
 */
export const CSP = "default-src 'none'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
export const SECURITY = { 'Content-Security-Policy': CSP, 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), interest-cohort=()' }

export const originOf = (env) => String(env.PUBLIC_ORIGIN || ORIGIN).replace(/\/$/, '')
export const siteOf = (env) => String(env.SITE_URL || SITE).replace(/\/?$/, '/')

/**
 * Whether the list is open: Resend's key (a secret), the segment subscribers are added to, the sender, and the ledger
 * (the Durable Object binding, ledger.js). Without every one, the sign-up refuses and nothing is sent (fails closed).
 * Signing up also needs IP_SALT.
 */
export const ready = (env) => Boolean(env?.LEDGER && env.RESEND_API_KEY && env.RESEND_SEGMENT_ID && env.NEWSLETTER_FROM)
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

/** An inbox's mark, keyed with IP_SALT, so no one reading the ledger can test a guessed address against it. */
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

// ── A pending address, sealed ─────────────────────────────────────────────────────────────────────────────────────
// While a confirmation is pending, the ledger holds its address encrypted (AES-GCM) under a key derived (HKDF) from the
// confirmation's token. The token is only in the email's link, and the ledger keeps only its SHA-256, so what the ledger
// holds can't be read without the link.

const b64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)))
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))

async function tokenKey(token) {
  const ikm = await crypto.subtle.importKey('raw', enc.encode(token), 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode('commons-wire'), info: enc.encode('commons-wire pending address') }, ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}

/** An address sealed under a token: { iv, data }, both base64. */
export async function seal(token, email) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await tokenKey(token), enc.encode(email))
  return { iv: b64(iv), data: b64(data) }
}

/** The address a token opens, or null (the wrong token, or a damaged record). */
export async function unseal(token, sealed) {
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(sealed.iv) }, await tokenKey(token), unb64(sealed.data))
    return new TextDecoder().decode(plain)
  } catch {
    return null
  }
}

/** Anything that looks like an email address, plain or URL-encoded (a%40b.org), taken out of a line before it's logged. */
export const scrub = (s) => String(s ?? '').replace(/[^\s@<>"'(),;:]+@[^\s@<>"'(),;:]+/g, '[address]').replace(/[^\s@<>"'(),;:/?=&]+%40[^\s@<>"'(),;:/?=&]+/gi, '[address]')

const scrubbed = (fields) => Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, typeof v === 'string' ? scrub(v).slice(0, 300) : v]))

/** One log line, as JSON, with every string scrubbed of addresses. Addresses never go in a log. */
export function log(fields) {
  console.log(JSON.stringify({ worker: 'commons-wire-email', ...scrubbed(fields) }))
}

/**
 * A line a person must see: to the error log, scrubbed the same way, with `alert` saying what happened and what to do.
 * (Every line meant for a person carries "alert", so one filter on the Worker's logs finds them all.)
 */
export function alert(message, fields = {}) {
  console.error(JSON.stringify({ worker: 'commons-wire-email', ...scrubbed(fields), alert: scrub(message).slice(0, 300) }))
}

// ── Bodies, read no further than a limit ──────────────────────────────────────────────────────────────────────────

export class TooLarge extends Error {}

/**
 * A body's bytes (a ReadableStream, or null), read no further than `max` bytes: a longer one throws TooLarge, and the
 * rest is never read. Bytes, not characters: a page of three-byte characters counts three for each.
 */
export async function readCapped(body, max) {
  if (!body) return new Uint8Array(0)
  const reader = body.getReader()
  const chunks = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > max) {
      await reader.cancel().catch(() => {})
      throw new TooLarge(`larger than ${max} bytes`)
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let at = 0
  for (const c of chunks) { bytes.set(c, at); at += c.byteLength }
  return bytes
}
