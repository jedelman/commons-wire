// The Worker's entry (wrangler.toml, main): the handlers (worker.js) and the ledger's Durable Object class. The main
// module exports nothing else: the Workers runtime reads every named export as an entrypoint.
//
// Ledger: one SQLite-backed Durable Object, one instance (named "ledger"), called over RPC. Its logic is LedgerState
// (ledger.js), over the object's synchronous key-value storage and the object's own clock (Date.now(), so a claim is
// timed where it's taken). Each method runs whole, with no await, so a check and the write it decides happen as one
// step (see ledger.js for why). Every method of LEDGER_METHODS is listed here; a test checks that none is missing.
import { DurableObject } from 'cloudflare:workers'
import handlers from './worker.js'
import { LedgerState } from './ledger.js'

export class Ledger extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    this.state = new LedgerState(ctx.storage.kv)
  }

  admit(a) { return this.state.admit(a) }
  refused(a) { return this.state.refused(a) }
  take(tokenHash, now) { return this.state.take(tokenHash, now) }
  putBack(tokenHash, at) { return this.state.putBack(tokenHash, at) }
  forget(tokenHash) { return this.state.forget(tokenHash) }
  claim(week) { return this.state.claim(week) }
  held(week, at) { return this.state.held(week, at) }
  noteDraft(week, at, id) { return this.state.noteDraft(week, at, id) }
  record(week, at, status, id) { return this.state.record(week, at, status, id) }
  release(week, at) { return this.state.release(week, at) }
  lapse(week) { return this.state.lapse(week) }
  week(week) { return this.state.week(week) }
  cleanup(now) { return this.state.cleanup(now) }
}

export default handlers
