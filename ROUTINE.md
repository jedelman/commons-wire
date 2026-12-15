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
`issues/<YYYY-Www>.md`, rendered to a web page, an email-ready page and plain text by `scripts/render.mjs`. Nothing is
sent: who sends the email is not decided yet.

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
   in it. Skip any item an earlier issue already carried (search `issues/*.md` for its url).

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
   - `node scripts/read.mjs --discover <url>`: a site's feed, found the way a reader's app finds one.
8. Read the feed of every source in `wire/sources.json` whose status is **reviewed** or **approved**. Its `notes`
   say where its abstracts are and what to watch for (newsletters that point elsewhere, tracking parameters).
9. Then search for recent studies on each of the subjects (web search, restricted to the window). A result from a
   site not in `wire/sources.json` may be an item if it qualifies and `--can` allows it.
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
        read: page
        text_url: https://publisher.example/the-study/
    proposed:
      - host: example.org
        pointed_by: [short-id]
    ---

    ## What the research found
    ...
    ```

    - Double-quote every title, summary and source value. `read` is `page` or `abstract`. For `page`, `text_url` is
      the `url`. For `abstract`, it's where the abstract's text can be checked: the feed, or the abstract page.
    - `url` is the item's own https address, without tracking parameters (`utm_…`, `?source=…`).
    - `proposed` lists this week's new source proposals (below), or is left out when there are none.
19. The body has the sections in `wire/issue.json`, in order, as `##` headings and nothing else at that level (`###`
    is fine inside one). About 600 to 1,200 words in all, written to `FRAMEWORK.md`'s writing principles: concrete
    first, no jargon left untranslated, a point of view without polemic.
    - **What the research found**: each item's finding, attributed to who did the work and where, in quotes.
    - **Content or routing?**: `FRAMEWORK.md`'s key question, asked of the week: is this a content-level or a
      routing-level change? Use one or two of its tools, not all of them.
    - **The commune layer**: where the research shows people routing care, knowledge or resources through each other
      rather than through market or state intermediaries. If it shows none, say so plainly.
    - **What we don't know**: what was read only as an abstract, what's preliminary, what data would settle it.
    - **A question to carry**: one question for the reader to take into their own week.
20. **Attribution and labels.** Every finding says whose it is. Interpretation is always labelled as ours ("our
    reading", "we read this as"); never present a reading as a finding.
21. **Figures.** State a figure only if it appears in the text of an item the issue quotes; prefer figures inside
    quotations. Dates and week numbers are the only exception. Never compare figures the sources don't compare.
22. **Links** go only to the items, https://power-explained.jason-edelman.org/ and this repo's pages
    (https://jedelman.github.io/commons-wire/… and https://github.com/jedelman/commons-wire/…). Absolute https links
    only. No @handles, no raw HTML.
23. **No private people.** Name authors of published work, officials and organizations; never a private person (a
    commenter, an interviewee a source doesn't name as public, a resident), even if a source names them.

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
30. **Try to break your own work.** Have a fresh-context subagent check every quote, figure and reading against its
    source, using `read.mjs`: does the sentence around each quote say only what the quote and its source say? Is every
    figure in its source, in the same sense? Is every interpretation labelled as ours? Does each item count (research
    with data, in the window, on a subject)? Is anyone private named? Is each proposal's evidence true? Fix or drop what
    fails, then repeat steps 28 and 29.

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
    - the checks: verify's last line, `render.mjs --check`, `npm test`, and the subagent's findings and what you fixed;
    - that the email-ready files (`issues/<week>.email.html`, `.txt`) are ready, and nothing was sent.

    End the body with:

        🤖 Generated with [Claude Code](https://claude.com/claude-code)

33. If every check passed, open it ready for review; if any failed, open it as a draft and say what failed. **Don't
    merge: Jason merges.** Merging publishes it on https://jedelman.github.io/commons-wire/.

## Never

- Name a private person.
- State a figure that isn't in a source the issue quotes.
- Present interpretation as finding: label readings "our reading".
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
- the proposals waiting for him (host and feed), or that there are none.

If nothing was published, say so first and plainly: a quiet week (with what was read), or what failed.
