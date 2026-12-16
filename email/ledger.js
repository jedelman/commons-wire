// The ledger: everything the email Worker must decide once, in one place. It runs as one SQLite-backed Durable Object
// (main.js, class Ledger, one instance named "ledger"), and this is its logic, over the object's synchronous key-value
// storage (ctx.storage.kv: get, put, delete, list), so it can be tested without the Workers runtime.
//
// Why one Durable Object and not Workers KV: a KV read followed by a KV write is not a lock. Two runs (or two sign-ups)
// can both read "not yet" and both go on; the review that replaced KV proved it for the send, the per-visitor limit and
// the per-inbox limit. A Durable Object runs one method at a time, and every method here is synchronous: it checks and
// writes with no await, and no outbound fetch, in between. So each check-and-write is atomic.
//
// It holds:
// - per-week send state (`week:<week>`): the claim (when it was taken, by the ledger's own clock), how many tries, the
//   draft's id, and what Resend said the broadcast did (`status`) once it left or was found to have left;
// - daily counters (`count:<day>:site`, `count:<day>:v:<visitor>`, `count:<day>:i:<inbox>`): the site's confirmation
//   emails, each visitor's sign-ups (an HMAC of the network address) and each inbox's confirmations (an HMAC of the
//   inbox);
// - pending confirmations (`pending:<sha256 of the token>`): the address, encrypted under a key derived from the token
//   (signup.js), when it expires, and while a Confirm press is working on it, when that press took it. The cron removes
//   what has expired, and old days' counters.

// A claim on a week lasts this long, timed by the ledger's clock when the claim is taken (not by the cron event's
// scheduled time, which a late run carries from an hour before). A cron run lasts 15 minutes at most, so a claim this
// old belonged to a run that has died.
export const LEASE_MS = 20 * 60_000
// A Confirm press holds its pending confirmation this long at most (a press makes a few calls to Resend).
export const TAKE_MS = 60_000

const DAY_MS = 86400_000

export class LedgerState {
  /**
   * `kv` is ctx.storage.kv: synchronous get(key), put(key, value), delete(key), list({ prefix }). `clock` is the
   * ledger's own time (the tests set it).
   */
  constructor(kv, clock = () => Date.now()) {
    this.kv = kv
    this.clock = clock
  }

  // ── Signing up ────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * One sign-up, checked and counted at once. The site's cap is checked first, so its answer is the same for every
   * address; then the visitor's, whose count goes up on every attempt; then the inbox's: one confirmation per inbox per
   * day, marked here, before the email is sent, and kept that day unless Resend refuses the email (refused). Only when
   * all three pass is the pending confirmation stored and `{ send: true, attempt }` returned.
   *
   * The inbox's mark is a number: positive (the attempt) while a confirmation went, or may have gone, today; after a
   * refusal, minus the attempts refused, so the next attempt has a number (and an idempotency key) of its own.
   */
  admit({ day, visitor, inbox, siteCap, visitorCap, tokenHash, sealed, expires }) {
    const site = `count:${day}:site`, v = `count:${day}:v:${visitor}`, i = `count:${day}:i:${inbox}`
    if ((this.kv.get(site) || 0) >= siteCap) return { cap: 'site' }
    const seen = this.kv.get(v) || 0
    if (seen >= visitorCap) return { cap: 'visitor' }
    this.kv.put(v, seen + 1)
    const mark = this.kv.get(i) || 0
    if (mark > 0) return { asked: true }
    const attempt = 1 - mark
    this.kv.put(i, attempt)
    this.kv.put(site, (this.kv.get(site) || 0) + 1)
    this.kv.put(`pending:${tokenHash}`, { sealed, expires })
    return { send: true, attempt }
  }

  /**
   * Resend refused the confirmation email (a 4xx: nothing was sent). The sign-up is undone, but for the visitor's
   * count: the pending confirmation is forgotten, the inbox's mark cleared (so asking again sends one) and the site's
   * count given back. Only for the attempt that is marked: a stale call changes nothing.
   */
  refused({ day, inbox, tokenHash, attempt }) {
    this.kv.delete(`pending:${tokenHash}`)
    const i = `count:${day}:i:${inbox}`, site = `count:${day}:site`
    if (this.kv.get(i) !== attempt) return false
    this.kv.put(i, -attempt)
    const n = this.kv.get(site) || 0
    if (n > 0) this.kv.put(site, n - 1)
    return true
  }

  /**
   * A pending confirmation, taken by one Confirm press: `{ sealed, at }`; `{ busy: true }` while another press holds
   * it (TAKE_MS at most); or null if there's none or it has expired (and then it's removed). The press ends with
   * forget() or putBack(tokenHash, at).
   */
  take(tokenHash, now) {
    const key = `pending:${tokenHash}`
    const p = this.kv.get(key)
    if (!p) return null
    if (!(p.expires > now)) {
      this.kv.delete(key)
      return null
    }
    if (p.taken != null && now - p.taken < TAKE_MS) return { busy: true }
    this.kv.put(key, { ...p, taken: now })
    return { sealed: p.sealed, at: now }
  }

  /** A pending confirmation given back after a failed press, so the link works again. Only the press that took it. */
  putBack(tokenHash, at) {
    const key = `pending:${tokenHash}`
    const p = this.kv.get(key)
    if (!p || p.taken !== at) return false
    const { taken, ...rest } = p
    this.kv.put(key, rest)
    return true
  }

  /** The pending confirmation removed: confirmed, refused, or never sent. */
  forget(tokenHash) {
    return this.kv.delete(`pending:${tokenHash}`)
  }

  // ── Sending ───────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * The right to send a week's issue, now (by the ledger's clock). `{ state }` is:
   * - "sent": this week's broadcast has left (or was found to have left), with its `status`;
   * - "newer": a newer week's has, so this older one never goes;
   * - "busy": another run claimed it less than LEASE_MS ago;
   * - "claimed": this run may go on, as try number `tries`, holding the claim `at`, with the `draft` an earlier run
   *   noted, if any. It must end with record() or release(week, at); noteDraft and record take `at` too, and refuse a
   *   run whose claim has passed to another.
   * There's no limit on tries: the run stops trying when the issue is older than NEWSLETTER_MAX_AGE_DAYS (send.js).
   */
  claim(week) {
    const now = this.clock()
    const key = `week:${week}`
    const s = this.kv.get(key) || { tries: 0 }
    if (s.status) return { state: 'sent', status: s.status }
    const newer = [...this.kv.list({ prefix: 'week:' })].map(([k, v]) => [k.slice('week:'.length), v]).filter(([w, v]) => w > week && v?.status).map(([w]) => w).sort()
    if (newer.length) return { state: 'newer', newest: newer.at(-1) }
    if (s.claim != null && now - s.claim < LEASE_MS) return { state: 'busy', since: s.claim }
    const { lapsed, ...rest } = s
    this.kv.put(key, { ...rest, claim: now, tries: s.tries + 1 })
    return { state: 'claimed', tries: s.tries + 1, at: now, ...(s.draft ? { draft: s.draft } : {}) }
  }

  /** Whether the claim `at` is still this run's, and not past its lease: checked right before the broadcast is sent. */
  held(week, at) {
    const s = this.kv.get(`week:${week}`)
    return Boolean(s && !s.status && s.claim === at && this.clock() - at < LEASE_MS)
  }

  /** The draft this run created, noted so the next run knows it for its own. False if the claim isn't this run's. */
  noteDraft(week, at, id) {
    const key = `week:${week}`
    const s = this.kv.get(key)
    if (!s || s.status || s.claim !== at) return false
    this.kv.put(key, { ...s, draft: id })
    return true
  }

  /**
   * The week's broadcast left, or was found in a state that must not be sent again: kept for good. False if the claim
   * isn't this run's (the run that holds it finds the broadcast in Resend and records it).
   */
  record(week, at, status, id) {
    const key = `week:${week}`
    const s = this.kv.get(key)
    if (!s || s.status || s.claim !== at) return false
    this.kv.put(key, { ...s, claim: null, status: String(status), id: id ?? s.draft ?? null, done: this.clock() })
    return true
  }

  /**
   * The claim given back after a failed try, so the next hourly run may try again. Only the run that holds it can give
   * it back: a run that outlived its claim doesn't free a newer run's.
   */
  release(week, at) {
    const s = this.kv.get(`week:${week}`)
    if (!s || s.claim !== at) return false
    this.kv.put(`week:${week}`, { ...s, claim: null })
    return true
  }

  /**
   * A week that ran out of time: tried, never sent, and now older than NEWSLETTER_MAX_AGE_DAYS. Marked once, so the
   * give-up is reported once: `{ tries }` the first time, null after (or if it was never tried, was sent, or a run is
   * still on it). A new claim clears the mark.
   */
  lapse(week) {
    const key = `week:${week}`
    const s = this.kv.get(key)
    if (!s || s.status || !s.tries || s.lapsed) return null
    if (s.claim != null && this.clock() - s.claim < LEASE_MS) return null
    this.kv.put(key, { ...s, lapsed: true })
    return { tries: s.tries }
  }

  /** A week's state, for tests and for reading by hand. */
  week(week) {
    return this.kv.get(`week:${week}`) || null
  }

  // ── Housekeeping, on the cron ─────────────────────────────────────────────────────────────────────────────────

  /** Expired pending confirmations and counters from before yesterday, removed. */
  cleanup(now) {
    let pending = 0, counts = 0
    for (const [k, v] of [...this.kv.list({ prefix: 'pending:' })]) {
      if (!(v?.expires > now)) { this.kv.delete(k); pending++ }
    }
    const keep = new Date(now - DAY_MS).toISOString().slice(0, 10)
    for (const [k] of [...this.kv.list({ prefix: 'count:' })]) {
      if (k.slice('count:'.length, 'count:'.length + 10) < keep) { this.kv.delete(k); counts++ }
    }
    return { pending, counts }
  }
}

/** The Durable Object's methods, as main.js exposes them over RPC (a test checks that each one is there). */
export const LEDGER_METHODS = ['admit', 'refused', 'take', 'putBack', 'forget', 'claim', 'held', 'noteDraft', 'record', 'release', 'lapse', 'week', 'cleanup']

/** The one ledger, from the binding. */
export const ledgerOf = (env) => env.LEDGER.get(env.LEDGER.idFromName('ledger'))
