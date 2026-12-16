# The weekly routine

Commons Wire is written once a week by a Claude Code routine that Jason Edelman runs, and published when he merges its
pull request. This file is the routine's protocol: a fresh session follows it from top to bottom, and its rules bind.
It's modelled on the research watch Jason runs for Mithlond and Abolish Lawns (jedelman/jason-edelman.org,
`research-watch/README.md` and `ROUTINES.md`).

Jason, 2026-12-15: "Weekly is good, and let's stick to just an email newsletter. Sources are valuable, but let's have
the run identify new sources as part of its task. Then I can approve." And on where it lives: "It's really part of
power-explained, not autonomist - they're related but commons-wire can be its own thing".

## What it is

Each week's issue reads the week's **research and economic analysis** on its subjects (in `wire/sources.json`)
through this repo's `FRAMEWORK.md`. Not the day's news, and not opinion. Every quotation is checked against its source by
`scripts/verify.mjs`, and every figure must appear in a source the issue quotes. The issue is a markdown file,
`issues/<YYYY-Www>.md`, rendered to a web page, an email-ready page and plain text by `scripts/render.mjs`. The routine
sends nothing. Once Jason merges an issue and Pages publishes it, the email Worker in `email/` sends it to the list
(README, "The email").

## The scheduled task

Not set up yet; Jason sets it up and chooses the day. Its prompt only needs to point here, for example:

```
Weekly job: write this week's Commons Wire. Add the repository jedelman/commons-wire to this session with the
add_repo tool (access "push"), clone it, check out main, and follow ROUTINE.md in it from top to bottom. Its rules
bind you. Finish with the note ROUTINE.md describes.
```

---

## Setup

1. If jedelman/commons-wire isn't in this session, add it with the add_repo tool (owner jedelman, repo commons-wire,
   access "push"). Clone it and check out main. It needs Node 20 or later and nothing installed: no dependencies.
2. Read in full: this file, `FRAMEWORK.md` (the lens), `wire/sources.json` (subjects and sources), `wire/issue.json`
   (the sections), and the two newest issues in `issues/`.
3. Run `npm test`. If it fails, stop and report it; change nothing.
4. If you have no way to open a pull request, stop and report that; change nothing.

## The week

5. The issue's date is today in America/New_York; its week is that date's ISO week (`YYYY-Www`, Monday to Sunday).
   The window is the seven days before the issue's date, through the issue's date: an item counts if it was published
   in it. **Publication date is the date the source gives for the item**: the date on its page, or in a feed its
   `<published>`, `<pubDate>` or `<dc:date>`, never `<updated>` (journals revise entries after publishing them; the
   W51 test issue first took a paper published four days before the window by its updated date). `read.mjs --feed`
   shows the publication date. Where a page and its citation disagree, look for evidence inside the work (a later
   event it reports) and say in the PR which you used and why. Skip any item an earlier issue already carried (search
   `issues/*.md` for its url).

## Reading

6. **Take only what's offered.** Before you fetch any page, run `node scripts/verify.mjs --can <url>`. It checks
   robots.txt and Content-Signal (a site with `ai-input=no` is closed) on every redirect hop. Never fetch a closed
   URL. Never get around a block: no CAPTCHA solving, no disguised user agent, no archive, cache or mirror of a page
   its publisher closed. A closed page is unreachable; say so in the PR.
7. Read through `scripts/read.mjs`, which fetches as commons-wire and only where `--can` allows:
   - `node scripts/read.mjs --feed <feed> --since <first day of the window>`: a feed's items, with dates, links and
     abstracts;
   - `node scripts/read.mjs --text <url>`: a page's text, a feed's, or a PDF's, to quote from;
   - `node scripts/read.mjs --links <url>`: the links a page carries, research-looking ones marked `*`;
   - `node scripts/read.mjs --discover <url>`: a site's feed, found the way a reader's app finds one;
   - `node scripts/read.mjs --refs <DOI or arXiv page>`: the works an item cites, from OpenAlex, an open index of
     research;
   - `node scripts/read.mjs --work <DOI, or title words>`: a cited work in OpenAlex, with its authors, its abstract
     (where OpenAlex has one) and the `text_url` to check it at.
8. Read the feed of every source in `wire/sources.json` whose status is **reviewed** or **approved**. Its `notes`
   say where its abstracts are and what to watch for (newsletters that point elsewhere, tracking parameters).
9. Then search for recent studies on each of the subjects (web search, restricted to the window). A result from a
   site not in `wire/sources.json` may be an item if it qualifies and `--can` allows it. If this session has the
   Consensus connector (its `search` tool), you may search with it too, but what it returns is a lead: read each
   study on its own page or through `read.mjs` before it can be an item, and never quote Consensus or link to it.
10. **A proposed source is never read as a source until Jason approves it.** Don't read its feed, and don't take an
    item from its site. A rejected source's feed is never read either.

## What counts

11. An item is **research or economic analysis with a study or data behind it**: a paper, a working paper, a report,
    a brief that brings evidence, a research post. Not news, not opinion, not an event, a newsletter or a roundup (if
    one points to a study, the study is the item). It's on one of the subjects, and it would score high under
    `FRAMEWORK.md` ("What high-relevance looks like"); something only the framework forced onto it doesn't count.
12. No PDFs, unless `--can` allows the PDF and `read.mjs --text` gets its text out.
13. Up to about 12 items, at most 3 from one source; quality over volume. An issue needs quotes from at least 3 items.
    **If the week genuinely yields fewer than 3 qualifying items, publish nothing**: no issue and no PR. Say so in
    the final note, with what you read. Never force an item in.
14. Each item is read either on its own page (`read: page`) or, where its pages are closed or hold no more, from its
    abstract (`read: abstract`), in the feed or on an abstract page. The issue says which, and never claims more
    than the text read supports.

## Quoting

15. Quote exactly. Copy each quotation from what `read.mjs` printed for that item: one contiguous passage, at least
    two words and at most 600 characters, with no elisions, brackets or changes. Put it in curly quotes, “like this”,
    and follow it, before any other link and in the same paragraph, with a markdown link to its item's `url`.
    **Never end a quote before a condition or hedge that changes it**: if the sentence goes on “without additional
    investment”, “in our sample” or “if current trends continue”, quote through it, or don't use the sentence.
16. Curly double quotes are only for verbatim quotations. Don't use straight double quotes, single quotation marks,
    « » or „ anywhere in the body; for a term, use none, or *italics*. No blockquotes.
17. Never edit a quote to make it match, and never quote from memory or from someone else's summary.

## Writing

18. Write `issues/<YYYY-Www>.md`:

    ```markdown
    ---
    title: "A plain title"
    summary: "One sentence: what this week's research says, through the framework."
    week: 2026-W51
    date: 2026-12-15
    items:
      - id: short-id
        title: "The work's own title"
        url: https://publisher.example/the-study/
        source: "The source's name, as in wire/sources.json, or the publisher's for an item found by search"
        published: 2026-12-14
        read: page
        text_url: https://publisher.example/the-study/
    proposed:
      - host: example.org
        pointed_by: [short-id]
    citations:
      - item: short-id
        claim: "the item's own words that rest on another work"
        work: "The cited work's own title"
        url: https://doi.org/10.0000/the-cited-work
        text_url: https://api.openalex.org/works/doi:10.0000/the-cited-work
        found_via: "read.mjs --refs"
        result: supports
    ---

    ## What the research found
    ...
    ```

    - Double-quote every title, summary and source value. `published` is the date the source gives for the item
      (step 5), as YYYY-MM-DD; verify fails any item published outside the window. `read` is `page` or `abstract`.
      For `page`, `text_url` is the `url`. For `abstract`, it's where the abstract's text can be checked: the feed, or
      the abstract page.
    - `url` is the item's own https address, without tracking parameters (`utm_…`, `?source=…`).
    - `proposed` lists this week's new source proposals (below), or is left out when there are none.
    - `citations` lists the borrowed claims you checked (steps 23a to 23c), at most 3, or is left out when there are
      none. `claim` is the item's own words, verbatim; `url` is the cited work's address (its doi.org link, or its own
      page); `text_url` is where its text was read (the `text_url` that `read.mjs --work` prints, or its own page);
      `found_via` says how you found it; `result` is `supports`, `differs`, `not-found` or `unreadable`.
19. The body has the sections in `wire/issue.json`, in order, as `##` headings and nothing else at that level (`###`
    is fine inside one). About 600 to 1,200 words in all, written to `FRAMEWORK.md`'s writing principles: concrete
    first, no jargon left untranslated, a point of view without polemic.
    - **What the research found**: each item's finding, attributed to who did the work and where, in quotes. Name
      the authors as the item's own page gives them (its byline or citation; confirm each name there), and say what
      kind of work it is: a paper, a preprint, a brief, or a blog post summarising a report you didn't read.
    - **Content or routing?**: `FRAMEWORK.md`'s key question, asked of the week: is this a content-level or a
      routing-level change? Use one or two of its tools, not all of them.
    - **The commune layer**: where the research shows people routing care, knowledge or resources through each other
      rather than through market or state intermediaries. If it shows none, say so plainly.
    - **What we don't know**: what was read only as an abstract, what's preliminary, what data would settle it, what
      the item cites that we didn't check, and when an item summarises a longer work we didn't read. This is where
      the citation check (step 23b) usually reports, unless it changes how a finding reads.
    - **A question to carry**: one question for the reader to take into their own week.
20. **Attribution and labels.** Every finding says whose it is. Interpretation is always labelled as ours ("our
    reading", "we read this as"); never present a reading as a finding. That holds for the summary, and for sentences
    that join items ("X draws the same line", "Y is about Z"): a link between two works is a reading. **Where a
    reading leans against the source's own position, state the source's position too**, in its words: if the authors
    call something a trade-off, or argue for the tool the reading doubts, say so. Don't fit the evidence to the
    framework: a reading the source's data can't carry (household claims from area data, a general rule from a
    "sometimes") is cut or softened.
21. **Figures.** State a figure only if it appears in the text of an item the issue quotes; prefer figures inside
    quotations. Dates and week numbers are the only exception. Never compare figures the sources don't compare.
    **Give each figure's base and units as the source does**: what was counted (all policies, or single-family homes),
    where, over what period, and in what unit; and where the source says the change was concentrated, say so. If a
    source's own figures disagree (its text says seven cities, its table lists six), don't repeat the slip: use the
    figure its data support, or attribute the figure to the source's own estimate. **Dates and actors** are as the
    source gives them: who acted (the agency, not the program it runs) and when (“late 2021 and early 2022”, not a
    tidier date).
22. **Links** go only to the items, the cited works in `citations`, https://power-explained.jason-edelman.org/ and
    this repo's pages (https://jedelman.github.io/commons-wire/… and https://github.com/jedelman/commons-wire/…).
    Absolute https links only. No @handles, no raw HTML.
23. **No private people.** Name authors of published work, officials and organizations; never a private person (a
    commenter, an interviewee a source doesn't name as public, a resident), even if a source names them.

## Checking what carries weight

An item often leans on other work: "a common reading of the literature", "the consensus value", "an estimate by
Bartik (2026)". The issue repeats it, and nothing has checked it. These steps check the one or two that matter most,
against the cited work's own words.

23a. **Find the borrowed claims.** Look for what the issue says that an item takes from other work rather than from
     its own data: a consensus, a literature, an estimate attributed to someone else, a figure the item cites. Pick
     the one or two that carry the most weight (a finding stands on it, the issue repeats its figure, a reading leans
     on it); at most 3. If none carries weight, check none, and say so in the PR.
23b. **Check each against the cited work.**
     - **Find it**: in the item's reference list (`read.mjs --refs <the item's DOI or arXiv page>`), in a link in
       the item, or with `read.mjs --work <title words, authors, year>`, which is a search: confirm the title and
       authors. Consensus's `search`, if this session has it, may help find it; it is a lead, never the check. A
       finder that comes up empty is not evidence the work doesn't exist: indexes lag and miss reports. Before
       recording `not-found`, try the item's references, `read.mjs --work` with the year, and the publisher's site.
     - **Read it**: `read.mjs --work <its DOI>` prints the abstract OpenAlex holds and the `text_url` to check it at.
       Or read the work's own page with `--text`, where `--can` allows it.
     - **Compare**: does the work say what the item, and the issue, say it says, for the same thing, in the same
       scope, with the same numbers? Look for a figure for a package cited as a figure for one part of it, a range
       rounded to a point ("around 0.1" for "0.05–0.15"), a condition dropped, or a different population or period.
     - **Record it** in `citations` (step 18), with one result:
       - `supports`: its own words say it. Quote them in the body, a short exact passage linked to the work's `url`.
       - `differs`: it says something narrower, broader or different. Quote what it says, linked to its `url`, and
         say plainly how it differs.
       - `not-found`: you couldn't identify the work. Say so.
       - `unreadable`: you found it, but couldn't read it (closed, or no abstract anywhere `--can` allows). Say so.
     - **Write it** where the claim is discussed: usually under "What we don't know", or next to the finding when
       the check changes how it reads. The same rules hold: exact quotes, readings labelled, the work's authors named
       as its own record gives them, and its figures stated with their base and units. When you read only the
       abstract, say so: an abstract is not the paper.
23c. **Only the work's own text is a check.** A search engine's or a research assistant's summary (Consensus's
     answers included), a secondary source's account of the work, or your memory of it never counts. `verify.mjs`
     checks every `claim` against its item's text and every quote of a cited work against its `text_url`.

## Proposing sources

24. Propose up to 3 new sources a week, from the research sites this issue's items link to. For each item, run
    `node scripts/read.mjs --links <url>` and take the research-looking links (`*`) to sites that aren't the item's own
    and aren't in `wire/sources.json` at any status. Rank the sites by how many items point to them.
25. For each, in that order, run `node scripts/read.mjs --discover <the link>`. It tries the feeds that page offers
    (`<link rel="alternate">`), then the site's home page's, then a few common paths, https only, every hop under
    `--can`. Propose a site only if it prints `FEED`: the feed parsed, has 3 or more items, and its newest is under 90
    days old. Otherwise leave it, and note it in the PR.
26. **Never re-propose a rejected source**, and never propose a host that's already in `wire/sources.json`. A site that's
    still waiting from an earlier week gains evidence (add to its `evidence.pointed_by`), and isn't proposed again.
27. Write each proposal into `wire/sources.json`: `id`, `name` (the feed's title, or the site's name), `status:
    "proposed"`, `host`, `site`, `feed`, `read` (`page` if `--can` allows one of its item pages and `read.mjs --text`
    reads it, else `abstract`), `checked` and `proposed` (today), `notes` (a sentence on what it publishes, from its
    feed's titles), and `evidence`: `pointed_by` (each pointing item's `issue`, `item` id, `title` and `url`), `sample`
    (3 to 5 of its feed's titles), `items` (how many its feed had) and `newest` (its newest item's date). Then list it
    under `proposed` in the issue's front matter. It isn't read until Jason sets its status to `approved`.

## Checks

28. Run `node scripts/verify.mjs --week <YYYY-Www> --fresh`. Fix every failure: correct the quote's item or link, or
    drop the quote, the figure or the item. Never edit a quote to make it match, and never keep what you couldn't
    verify. Repeat until it passes; then `node scripts/verify.mjs` (every issue) must pass too.
29. Run `node scripts/render.mjs`, then `node scripts/render.mjs --check` and `npm test`. All must pass.
30. **Try to break your own work.** Start a fresh-context subagent (one that hasn't seen this session) and give it the
    issue file, `wire/sources.json`, this file, and this brief, with every category named:

    > Check `issues/<week>.md` against its sources. Read each item with `node scripts/read.mjs --text <url>` (and
    > `--feed` for abstract-only items), only where `node scripts/verify.mjs --can <url>` allows. For every quote,
    > figure and sentence, report each problem with the line, what the source says (quoted), and a fix. Check:
    > 1. **Figure base and units**: what each figure counts (which policies, homes, units, places), over what period,
    >    in what unit, and whether the issue says so; whether the source says where a change was concentrated.
    > 2. **Dates and actors**: who acted and when, as the source says it (the agency or the program; one date or two).
    > 3. **Quotes cut before a condition or hedge**: does the source's sentence go on (“without…”, “if…”, “in our
    >    sample”) in a way that changes what the quoted part means?
    > 4. **The source's own position**: where a reading leans against what the authors argue or how they frame it (a
    >    trade-off, a tool they defend), does the issue state their position?
    > 5. **Interpretation labelled**: every reading, in the body and the summary, including sentences that join items,
    >    marked as ours; nothing a source didn't find presented as a finding; nothing forced onto the framework.
    > 6. **Authors named**: each item's authors as its own page gives them, and the kind of work (a post summarising a
    >    report, a preprint, an abstract) stated.
    > 7. **The window by publication date**: each item's `published` is the date the source gives (not an updated
    >    date) and falls in the issue's window; flag any page whose dates disagree.
    > 8. **Checked citations**: for each entry in `citations`, read the cited work at its `text_url` (and its own
    >    page, where `--can` allows). Does the quoted passage say what the issue says it says, in the same scope? Is
    >    the result (`supports`, `differs`, `not-found`, `unreadable`) the right one? Is there a borrowed claim that
    >    carries more weight than the ones checked?
    > Also: does each item count (research with data, on a subject)? Is anyone private named? Is each proposal's
    > evidence true? Is anything the sources cite but the issue didn't check presented as checked?

    Fix or drop what fails, then repeat steps 28 and 29. Keep its findings, and what you fixed, for the PR.
    **If this session can't start a subagent**, say so in the PR and in the final note. You may check the issue
    yourself against the same list, but say that it was your own pass, not an independent one, and open the PR as a
    draft.

## Publishing

31. `git status` must show changes only in `issues/`, `wire/sources.json` and `index.html`. If anything else changed,
    stop and report it. Commit on the branch your session instructions name (or `wire/<YYYY-Www>` if none). Don't
    change git user.name or user.email, and put no model names in commits or the PR. Push.
32. Open a pull request titled `Commons Wire: <YYYY-Www>`. Its body:
    - the issue's title and summary;
    - the items: title, source, read in full or from the abstract, and link;
    - **proposals waiting for Jason**: each new one (host, feed, what pointed to it, its sample titles), any still
      waiting from earlier weeks, and how to decide (set its `status` in `wire/sources.json` to `approved` or
      `rejected`, with a note);
    - sites that items pointed to but that offered no feed, and any unreachable pages;
    - the citation check: each claim checked, the work, how you found it, and the result; or that none carried
      weight, and why;
    - the checks: verify's last line, `render.mjs --check`, `npm test`, and the fresh-context check: whether it ran,
      what it found in each category, and what you fixed (or that it couldn't run, and your own pass isn't independent);
    - that the email-ready files (`issues/<week>.email.html`, `.txt`) are ready and nothing was sent, and that once the
      list is open, merging publishes the issue and the email Worker sends it to the list within the hour.

    End the body with:

        🤖 Generated with [Claude Code](https://claude.com/claude-code)

33. If every check passed, open it ready for review; if any failed, open it as a draft and say what failed. **Don't
    merge: Jason merges.** Merging publishes it on https://jedelman.github.io/commons-wire/.

## Never

- Name a private person.
- State a figure that isn't in a source the issue quotes.
- Present interpretation as finding: label readings "our reading".
- Present your own check as an independent one.
- Count a search tool's or a research assistant's summary (Consensus's included) as checking a source, or quote it.
- Post or send anything: no email, no social post, no comment anywhere. The final note is the only message.
- Get around a block, read a proposed source before Jason approves it, or re-propose a rejected one.
- Change anything outside `issues/`, `wire/sources.json` and `index.html`, including this file, `FRAMEWORK.md` and
  `scripts/`. Suggest changes in the PR instead.
- Merge.

## The final note

Your final message reaches Jason as a push notification. Begin and end it with a kaomoji (Jason reads tone through
them), with a few plain lines between:

- the issue's one-sentence summary;
- the PR link;
- the proposals waiting for him (host and feed), or that there are none;
- if the fresh-context check couldn't run, that it didn't.

If nothing was published, say so first and plainly: a quiet week (with what was read), or what failed.
