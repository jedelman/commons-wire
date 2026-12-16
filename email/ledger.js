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
// - per-week send state (`week:<week>`): the claim, how many tries, the draft's id, and what Resend said the broadcast
//   did (`status`) once it left or was found to have left;
// - daily counters (`count:<day>:site`, `count:<day>:v:<visitor>`, `count:<day>:i:<inbox>`): the site's confirmation
//   emails, each visitor's sign-ups (an HMAC of the network address) and each inbox's confirmations (an HMAC of the
//   inbox);
// - pending confirmations (`pending:<sha256 of the token>`): the address, encrypted under a key derived from the token
//   (signup.js), and when it expires. The cron removes what has expired, and old days' counters.

export const LEASE_MS = 15 * 60_000 // a claim older than this belonged to a run that died (a cron runs 15 minutes at most)
export const MAX_TRIES = 4

const DAY_MS = 86400_000

export class LedgerState {
  /** `kv` is ctx.storage.kv: synchronous get(key), put(key, value), delete(key), list({ prefix }). */
  constructor(kv) {
    this.kv = kv
  }

  // ── Signing up ────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * One sign-up, checked and counted at once. The site's cap is checked first, so its answer is the same for every
   * address; then the visitor's, whose count goes up on every attempt; then the inbox's: one confirmation per inbox per
   * day, marked here, before the email is sent, and never cleared that day. Only when all three pass is the pending
   * confirmation stored and `{ send: true }` returned.
   */
  admit({ day, visitor, inbox, siteCap, visitorCap, tokenHash, sealed, expires }) {
    const site = `count:${day}:site`, v = `count:${day}:v:${visitor}`, i = `count:${day}:i:${inbox}`
    if ((this.kv.get(site) || 0) >= siteCap) return { cap: 'site' }
    const seen = this.kv.get(v) || 0
    if (seen >= visitorCap) return { cap: 'visitor' }
    this.kv.put(v, seen + 1)
    if (this.kv.get(i)) return { asked: true }
    this.kv.put(i, 1)
    this.kv.put(site, (this.kv.get(site) || 0) + 1)
    this.kv.put(`pending:${tokenHash}`, { sealed, expires })
    return { send: true }
  }

  /** A pending confirmation's sealed address, or null if there's none or it has expired (and then it's removed). */
  pending(tokenHash, now) {
    const key = `pending:${tokenHash}`
    const p = this.kv.get(key)
    if (!p) return null
    if (!(p.expires > now)) {
      this.kv.delete(key)
      return null
    }
    return p.sealed
  }

  /** The pending confirmation removed: confirmed, refused, or never sent. */
  forget(tokenHash) {
    return this.kv.delete(`pending:${tokenHash}`)
  }

  // ── Sending ───────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * The right to send a week's issue, now. `{ state }` is:
   * - "sent": this week's broadcast has left (or was found to have left), with its `status`;
   * - "newer": a newer week's has, so this older one never goes;
   * - "busy": another run claimed it less than LEASE_MS ago;
   * - "gave-up": it has been tried MAX_TRIES times;
   * - "claimed": this run may go on, as try number `tries`, holding the claim `at` (now). It must end with record() or
   *   release(week, at).
   */
  claim(week, now) {
    const s = this.kv.get(`week:${week}`) || { tries: 0 }
    if (s.status) return { state: 'sent', status: s.status }
    const newer = [...this.kv.list({ prefix: 'week:' })].map(([k, v]) => [k.slice('week:'.length), v]).filter(([w, v]) => w > week && v?.status).map(([w]) => w).sort()
    if (newer.length) return { state: 'newer', newest: newer.at(-1) }
    if (s.claim != null && now - s.claim < LEASE_MS) return { state: 'busy', since: s.claim }
    if (s.tries >= MAX_TRIES) return { state: 'gave-up', tries: s.tries }
    this.kv.put(`week:${week}`, { ...s, claim: now, tries: s.tries + 1 })
    return { state: 'claimed', tries: s.tries + 1, at: now }
  }

  /** The draft this run created, kept for the record (the next run finds drafts by name in Resend, not here). */
  noteDraft(week, id) {
    const s = this.kv.get(`week:${week}`) || { tries: 0 }
    this.kv.put(`week:${week}`, { ...s, draft: id })
  }

  /** The week's broadcast left, or was found in a state that must not be sent again: kept for good. */
  record(week, status, id, now) {
    const s = this.kv.get(`week:${week}`) || { tries: 0 }
    this.kv.put(`week:${week}`, { ...s, claim: null, status: String(status), id: id ?? s.draft ?? null, at: now })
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
export const LEDGER_METHODS = ['admit', 'pending', 'forget', 'claim', 'noteDraft', 'record', 'release', 'week', 'cleanup']

/** The one ledger, from the binding. */
export const ledgerOf = (env) => env.LEDGER.get(env.LEDGER.idFromName('ledger'))
