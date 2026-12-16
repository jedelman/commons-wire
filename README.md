# Commons Wire

A weekly read of research and economic analysis through one framework: who holds shared things, how they get enclosed,
and what works instead. Commons Wire is part of [Power Explained](https://power-explained.jason-edelman.org/), and
reads the week through its framework, set out here in [`FRAMEWORK.md`](FRAMEWORK.md).

Each week a Claude Code routine that Jason Edelman runs reads the research feeds in
[`wire/sources.json`](wire/sources.json) and searches for new studies on its subjects (commons governance, co-ops and
limited equity, land trusts, housing finance and rents, public money, labor and ownership). It writes an issue,
checks every quotation against its source, and opens a pull request. **An issue is published when Jason merges it**,
on https://jedelman.github.io/commons-wire/. It's meant as an email newsletter: each issue is also rendered as an
email-ready page and as plain text, and who sends it is not decided yet.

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
styles, for an email) and `issues/<week>.txt`, and the "Weekly issues" list on `index.html`.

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
npm test                                 # the scripts' own tests (offline)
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

## The daily archive

From March to December 2026 Commons Wire was a daily digest: Python scripts and a GitHub Action read news feeds,
scored each day's stories against `FRAMEWORK.md`, and wrote posts. That pipeline is retired and its workflow is gone.
Its record stays: the posts in `posts/` (still listed on the front page, below the weekly issues), the daily scores
in `scored/`, and the scripts, `feeds.yaml`, `config.yaml` and `requirements.txt`, which are no longer run.
`scripts/generate_index.py` still rebuilds the daily archive's pages, and keeps the weekly list as it finds it.

## Pages

GitHub Pages serves the repo's files as they are (`.nojekyll`): `index.html`, the issue pages in `issues/`, and the
daily posts in `posts/`.

## License

Public domain. Fork it, run it, change the framework entirely. Quotations in the issues belong to their authors; each
links to its source.
