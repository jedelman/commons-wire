// The Worker's entry (wrangler.toml, main): the handlers (worker.js) and the ledger's Durable Object class. The main
// module exports nothing else: the Workers runtime reads every named export as an entrypoint.
//
// Ledger: one SQLite-backed Durable Object, one instance (named "ledger"), called over RPC. Its logic is LedgerState
// (ledger.js), over the object's synchronous key-value storage. Each method runs whole, with no await, so a check and
// the write it decides happen as one step (see ledger.js for why). Every method of LEDGER_METHODS is listed here; a
// test checks that none is missing.
import { DurableObject } from 'cloudflare:workers'
import handlers from './worker.js'
import { LedgerState } from './ledger.js'

export class Ledger extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    this.state = new LedgerState(ctx.storage.kv)
  }

  admit(a) { return this.state.admit(a) }
  pending(tokenHash, now) { return this.state.pending(tokenHash, now) }
  forget(tokenHash) { return this.state.forget(tokenHash) }
  claim(week, now) { return this.state.claim(week, now) }
  noteDraft(week, id) { return this.state.noteDraft(week, id) }
  record(week, status, id, now) { return this.state.record(week, status, id, now) }
  release(week, at) { return this.state.release(week, at) }
  week(week) { return this.state.week(week) }
  cleanup(now) { return this.state.cleanup(now) }
}

export default handlers
