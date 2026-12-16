# Commons Wire

A weekly read of research and economic analysis through one framework: who holds shared things, how they get enclosed,
and what works instead. Commons Wire is part of [Power Explained](https://power-explained.jason-edelman.org/), and
reads the week through its framework, set out here in [`FRAMEWORK.md`](FRAMEWORK.md).

Each week a Claude Code routine that Jason Edelman runs reads the research feeds in
[`wire/sources.json`](wire/sources.json) and searches for new studies on its subjects (commons governance, co-ops and
limited equity, land trusts, housing finance and rents, public money, labor and ownership). It writes an issue,
checks every quotation against its source, and opens a pull request. **An issue is published when Jason merges it**,
on https://jedelman.github.io/commons-wire/. It's an email newsletter: each issue is also rendered as an email-ready
page and as plain text, and a small Worker in `email/` sends each new one to the list, once ([The email](#the-email)).

The routine's protocol, which binds it, is [`ROUTINE.md`](ROUTINE.md).

## An issue

`issues/<YYYY-Www>.md` is the issue: front matter that lists every item it read (with the date the source gives
for it, and where its quoted text can be checked), then five sections, set in [`wire/issue.json`](wire/issue.json):

- What the research found
- Content or routing?
- The commune layer
- What we don't know
- A question to carry

Text in curly quotes (“…”) is always a verbatim quotation, followed by a link to its item. Every figure appears in a
source the issue quotes, and every interpretation is labelled as ours.

`scripts/render.mjs` writes, for each issue, `issues/<week>.html` (the site), `issues/<week>.email.html` (inline
styles, for an email) and `issues/<week>.txt`; the "Weekly issues" list on `index.html`; and `issues/index.json`, the
manifest of published issues that the email Worker reads.

## Sources: proposed, then approved

Each source in `wire/sources.json` has a `status`:

- **reviewed**: on the list checked when the weekly Wire began (2026-12-15);
- **proposed**: found by the routine and waiting for Jason;
- **approved**: proposed, and approved by Jason;
- **rejected**: checked and left out, with the reason. It's never proposed again.

The routine reads only reviewed and approved sources. Each week it may propose up to three new ones: research sites
that the week's items link to, whose feed it found the way a reader's app finds one (https only), that robots.txt and
Content-Signal allow on every hop, and that parse, have three or more items, and published within ninety days. A
proposal carries its evidence: which items pointed to the site, and a sample of its feed's titles.

**To decide on a proposal**, set its `status` in `wire/sources.json` to `approved` or `rejected`, and say why in its
`notes`. An approved source is read from the next week; a rejected one is never proposed again.

## Checking

Node 20 or later, and nothing to install.

```bash
node scripts/verify.mjs                  # check every issue against its sources; exits 1 on any failure
node scripts/verify.mjs --week 2026-W51  # one issue
node scripts/verify.mjs --can <url>      # may commons-wire read this URL? robots.txt and Content-Signal, every hop
node scripts/render.mjs                  # write the issue pages and the front page's list
node scripts/render.mjs --check          # exits 1 if any page is behind its issue
npm test                                 # the scripts' and the email Worker's tests (offline)
```

`verify.mjs` checks each issue's front matter and sections; that every item was published in the issue's window
(the seven days before its date, through its date); that every quotation is verbatim in its item's text (after
whitespace and entity normalisation), fetched only where robots.txt and Content-Signal allow on every redirect hop;
that quotes come from at least three items, each followed by a link to its item; that every figure in the body is in
the text of an item the issue quotes (dates and week numbers excepted); that each checked citation's claim is verbatim
in its item's text, and each quote of a cited work is verbatim in that work's text (usually its abstract in OpenAlex,
an open index of research) and linked to it; and that there are no @handles and no links but the items, the cited
works, Power Explained and this repo's pages. A passing issue is recorded in `issues/verified.json`, so an old
issue doesn't fail when a feed moves on; `--recheck` fetches everything again. Fetched pages are cached in `.cache/`
(not committed); `--fresh` skips the cache.

`scripts/read.mjs` is how the routine reads: a feed's items (`--feed`), a page's text (`--text`), a page's links
(`--links`), and a site's feed (`--discover`), each only where `--can` allows; and, from OpenAlex, the works an item
cites (`--refs`) and a cited work's abstract (`--work`).

The scripts port Jason's own code: the research watch in
[jedelman/jason-edelman.org](https://github.com/jedelman/jason-edelman.org) (`research-watch/`) and autonomist's
journal checks. Each part says where it came from.

## The email

Jason, 2026-12-15: "let's stick to just an email newsletter", and on where it lives, "yep, small worker": its own
Cloudflare Worker, apart from autonomist's. `email/` is that Worker: the sign-up page, double opt-in, and each new issue
sent once through [Resend](https://resend.com). It ports autonomist's newsletter code (jedelman/autonomist,
`worker/newsletter.js`, tested there), simplified to one list. Plain JavaScript, no dependencies.

- **Signing up is double opt-in.** The page at https://commons-wire.jason-edelman.org/ (`email/public/`) sends an
  address, and one confirmation email goes to it with a link to `/confirm/#t=<token>`. Only pressing Confirm on that
  page adds the address to the Resend segment. The token rides in the link's #fragment, which never reaches a server,
  so a mail scanner that fetches the link confirms nothing.
- **The ledger.** What must be decided once is kept in one place: a SQLite-backed Durable Object (`email/ledger.js`,
  class `Ledger` in `email/main.js`, one instance). It holds each week's send (who has the claim, how many tries, what
  left), the day's sign-up counts, and pending confirmations. Each check and the write it decides are one step in it,
  with nothing in between, so requests or runs in parallel can't both pass a check. (Workers KV, used before, couldn't
  do that: two runs could each read "not sent" and each send.)
- **Bounds.** A honeypot field; at most 10 POSTs a minute per visitor (Cloudflare's rate limiter, the `API_LIMIT`
  binding in `wrangler.toml`), checked in the Worker before anything else, so a flood never reaches the ledger;
  confirmation emails per UTC day for the whole site (`NEWSLETTER_CONFIRMS_DAILY`, 100), checked first in the ledger;
  sign-ups per visitor per day (`NEWSLETTER_PER_VISITOR_DAILY`, 5, by an HMAC of the network address); and one
  confirmation per inbox per day (`+tags` and Gmail's dots don't make a new inbox), marked before sending with an HMAC
  under `IP_SALT`, and kept if the email may have gone (a timeout or a 5xx). If Resend refuses it (a 4xx: nothing was
  sent), the sign-up is undone: the address is forgotten, the inbox's mark cleared and the site's count given back, so
  asking again sends one. After a 429 (Resend's rate limit) the email is asked for once more, a second later, before
  that counts as a refusal. The confirmation is sent with Resend's idempotency key
  `confirm/<inbox's HMAC>/<day>/<attempt>`, where a new attempt comes only after a refusal, so Resend too sends an inbox
  one a day. The answer is the same whether or not an address was seen before; only a failed send says otherwise.
  Sign-up and confirm answer only on the Worker's own host (`PUBLIC_ORIGIN`), to POSTs from it, with a small body. One
  Confirm press works on a link at a time: a second press while the first is at work (a double click, a second tab) is
  told to wait, and adds nothing.
- **Addresses are private.** Resend holds them. The ledger holds an address only while its confirmation is pending, for
  two days, encrypted (AES-GCM) under a key derived from the link's token, and kept under a hash of the token. No
  address goes in a log, a record or a page.
- **Each issue is sent once.** Every hour the Worker reads `issues/index.json` from the live site (no redirects
  followed, at most a megabyte). The newest issue there is the one that may go; if its entry is malformed (an
  impossible date included), nothing goes (an older issue never goes in its place), and the run says so in the error
  log. A run first takes the week's claim in the ledger, timed by the ledger's own clock; another run while it's held
  (20 minutes, longer than a cron run can last) does nothing. Then Resend is checked as a second record, in this
  list's segment only, and no further back than the issue's date. The Worker names each broadcast
  `Commons Wire <week> [auto]: <title>` (the name is internal to Resend; the subject is `Commons Wire: <title>`). One of
  its own that has left (queued, scheduled or sent) is recorded and nothing more is done, and so is one named
  `Commons Wire <week>: …` that a person sent to this segment by hand, since it reached the list. One of its own that's
  canceled, or in a state Resend's docs don't name, is recorded, not sent again, and reported in the error log for a
  person to look at; a draft of its own left by a run cut short is deleted. Anything else (a test sent to another
  segment, a draft or a canceled broadcast made by hand) is left alone and doesn't count. A fresh draft is built from
  the page as it is now, its status is read again, and it's sent only while it still reads "draft" and the run still
  holds its claim (a run that outlives its claim deletes its draft and says so). An older issue is never sent after a
  newer one; an issue dated more than `NEWSLETTER_MAX_AGE_DAYS` (14) ago isn't sent; and no week before
  `NEWSLETTER_FIRST_WEEK`, if it's set, is ever sent. The email is the issue's own `issues/<week>.email.html` and
  `.txt`, with a notice and Resend's unsubscribe link at the end. **So once the list is open, merging an issue's pull
  request sends it**, within the hour after Pages publishes it.
- **A failed send is tried again** every hour, for as long as the issue is within `NEWSLETTER_MAX_AGE_DAYS`. Each
  failure goes to the Worker's error log as a line with an `alert` field. An issue that runs out of time unsent is
  reported once, the same way ("gave up on <week> after N failed tries").
- **It fails closed.** Until the ledger's binding, `RESEND_API_KEY`, `RESEND_SEGMENT_ID` and `NEWSLETTER_FROM` are all
  set (and `IP_SALT`, for sign-ups), the sign-up page says the list isn't open, and nothing is sent. It ships with the
  vars empty.
- **The pages** carry a strict Content-Security-Policy (no inline script, style or handler; the script and stylesheet
  are files, and the only outside sources are the site's Google Fonts) and HSTS.

### Unsubscribing is account-wide

One Resend account keeps one unsubscribe for each address, shared by every list the account sends. Every email carries
Resend's one-click unsubscribe link, and it sets that one flag. So if the account that sends Commons Wire also sends
another list (autonomist's daily digest is sent through Resend too, and may share the account), unsubscribing from
either stops both. The sign-up page and every email say so.

This Worker never touches that flag, and never takes anyone out of another list. An address that unsubscribed can't be
signed up again from the confirm page: confirming adds nothing, and the page says "This address has unsubscribed from
these emails before, so it can't be signed up again from this page."

The way out is a separate Resend account for Commons Wire, or Resend's Topics
(https://resend.com/docs/dashboard/topics/introduction). With Topics, each list gets its own opt-out: Resend's
unsubscribe page lets a person leave one Topic and keep the others, and a broadcast sent to a Topic goes only to the
contacts still in it. The account-wide flag still stops everything for whoever sets it. Topics aren't built here.

### Setting it up

What Jason sets, in this order:

1. **A sending domain**, verified in Resend (Domains), for the From address, e.g. a subdomain of jason-edelman.org kept
   for sending.
2. **Click tracking off** for that domain: in Resend, Domains → the domain → the Configuration tab, under "Enable
   tracking metrics". It's off by default; leave it off, or turn it off if it was turned on. Click tracking rewrites
   every link in an email to pass through a tracking address, and the confirmation link carries its token.
3. **A segment** in Resend for Commons Wire's subscribers. Its id goes in `RESEND_SEGMENT_ID`.
4. **The secrets.** From `email/`: `npx wrangler secret put RESEND_API_KEY`, and `npx wrangler secret put IP_SALT` (any
   long random string).
5. **The vars**, in the dashboard (the Worker, `commons-wire` → Settings → Variables and Secrets), as plain text:
   `RESEND_SEGMENT_ID`, and `NEWSLETTER_FROM`, an address on the verified domain, e.g. `Commons Wire <wire@…>`. They're
   left out of `email/wrangler.toml` on purpose: a var listed there overrides the dashboard's on every deploy, and
   `keep_vars` keeps the ones it doesn't list.
6. **The host.** The route for commons-wire.jason-edelman.org is in `email/wrangler.toml` (on since 2026-12-16). It
   needs the jason-edelman.org zone in the same Cloudflare account; Cloudflare creates the DNS record. `PUBLIC_ORIGIN`, where the
   confirmation links point and the only host that signs anyone up, is already that address.
7. **Deploy**: connect Workers Builds to this repository with root directory `email/` (its deploy command,
   `npx wrangler deploy`, as it is), or run `npx wrangler deploy` from `email/`. The first deploy creates the ledger
   (the Durable Object, from the migration `v1` in `wrangler.toml`); there's nothing to create by hand.

The first hourly run after the list opens sends the newest issue, if it's dated within `NEWSLETTER_MAX_AGE_DAYS` (14)
and hasn't gone. To start with the next issue instead, set `NEWSLETTER_FIRST_WEEK` in `email/wrangler.toml` to that
issue's week (e.g. `"2026-W52"`) when you open the list: no week before it is ever sent, whatever the window. (Don't
shrink `NEWSLETTER_MAX_AGE_DAYS` to skip an issue: a skip for age isn't recorded, so widening the window again would
send it late.) The manifest is read from `https://jedelman.github.io/commons-wire/`, and a redirect stops the send: if
Pages ever moves to another address, set `SITE_URL` to the new one. The rate limiter (`[[ratelimits]]` in
`wrangler.toml`) needs nothing set up: its `namespace_id` is a number chosen for this Worker. To check the Worker builds
without deploying: `npx wrangler deploy --dry-run --outdir <a scratch directory>`, from `email/`.

### When a send goes wrong

Look in the Worker's logs (Cloudflare dashboard → the Worker → Logs) for lines with an `alert` field; each says what
happened. No public route changes a week: everything is done from the config, or in Resend.

- **A send that keeps failing** is tried every hour while the issue is within `NEWSLETTER_MAX_AGE_DAYS`. Fix the cause
  (often the sending domain, or `NEWSLETTER_FROM`); the next hourly run sends it.
- **An issue that ran out of time** ("gave up on <week>"): to try it again, raise `NEWSLETTER_MAX_AGE_DAYS` in
  `email/wrangler.toml` so the issue is inside the window, and deploy. The next hourly run tries it (the give-up isn't
  a record that blocks anything). Set the window back once it has gone.
- **A broadcast stopped in Resend** (canceled, or a status Resend's docs don't name) is recorded for good, and the
  Worker never sends that week again. To send the issue after all, send it from Resend's dashboard. A broadcast made by
  hand counts as the week's send only once it has left to this segment, named `Commons Wire <week>: …`: until then the
  Worker may send its own.
- **A run that outlived its claim** (it ran past 20 minutes, so another run may have taken the week) sends nothing more
  and deletes its draft; the run holding the claim, or the next one, finds the week in Resend and goes on.

### Limits

- Someone who rotates networks can spend the site's daily cap of confirmation emails; no one can send one inbox more
  than one a day.
- A sign-up for an address that was asked for today answers a little sooner than one that sends an email (no call to
  Resend is made). The words are the same; the timing isn't. It's left as it is.
- One Durable Object handles every sign-up and every send. That's far more than this list needs (Cloudflare's
  guidance is about a thousand requests a second for one object), and it keeps every decision in one place. The rate
  limiter in front of it counts at each Cloudflare location and loosely, so a flood from many networks could still
  reach it: if that happens, add a rate limiting rule in the zone's WAF (Security → WAF → Rate limiting rules) on
  `/api/subscribe` and `/api/confirm`, by IP, which counts across locations.
- A refused confirmation gives back the site's daily count, so while Resend refuses every email (a sending domain not
  yet verified, say), only the per-visitor limits bound how often it's asked. Nothing is sent meanwhile.

## The daily archive

From March to December 2026 Commons Wire was a daily digest: Python scripts and a GitHub Action read news feeds,
scored each day's stories against `FRAMEWORK.md`, and wrote posts. That pipeline is retired and its workflow is gone.
Its record stays: the posts in `posts/` (still listed on the front page, below the weekly issues), the daily scores
in `scored/`, and the scripts, `feeds.yaml`, `config.yaml` and `requirements.txt`, which are no longer run.
`scripts/generate_index.py` still rebuilds the daily archive's pages, and keeps the weekly list as it finds it.

## Pages

GitHub Pages serves the repo's files as they are (`.nojekyll`): `index.html`, the issue pages in `issues/`, and the
daily posts in `posts/`. The front page and every issue link to the email sign-up page ("Get it by email"); that link
is in `scripts/generate_index.py` and `scripts/render.mjs`, so it survives re-rendering. `email/` holds the Worker and
its own pages, which Cloudflare serves, not Pages.

## License

Public domain. Fork it, run it, change the framework entirely. Quotations in the issues belong to their authors; each
links to its source.
