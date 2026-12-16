#!/usr/bin/env node
// Writes each weekly issue's pages from issues/YYYY-Www.md, and the list of issues on the front page.
//
//   node scripts/render.mjs           write them
//   node scripts/render.mjs --check   exit 1 if any is behind its issue
//
// For each issue it writes issues/<week>.html (the site's look, from scripts/generate_index.py), an email-ready
// issues/<week>.email.html (inline styles, no stylesheet, absolute links) and issues/<week>.txt. On index.html it
// fills the "Weekly issues" list between its markers, above the daily archive, which stays as it is. And it writes
// issues/index.json, the manifest of published issues that the email Worker (email/) reads to send each one once.
// Every piece of text is escaped; no page carries a script. An issue is rendered only once scripts/verify.mjs has
// recorded every one of its quotes in issues/verified.json (as the research watch's render.mjs refuses an
// unverified item).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, SITE, esc, parseFrontMatter, blocks, quotesIn, normalize, longDate, issueFiles, readJSON, WEEK_FILE } from './lib.mjs';

export const START = '<!-- weekly-issues:start (written by scripts/render.mjs) -->';
export const END = '<!-- weekly-issues:end -->';
const POWER_EXPLAINED = 'https://power-explained.jason-edelman.org/';
const SOURCE = 'https://github.com/jedelman/commons-wire';
const FRAMEWORK = 'https://github.com/jedelman/commons-wire/blob/main/FRAMEWORK.md';
/** The sign-up page of the email list (email/, the Worker that sends each issue). */
export const BY_EMAIL = 'https://commons-wire.jason-edelman.org/';
/**
 * Where the email Worker puts its notice and unsubscribe link in an issue's email (email/send.js, NOTICE_MARK): a
 * row of its own at the end. Content is escaped, so no issue can write this comment.
 */
export const NOTICE_MARK = '<!-- commons-wire:email-notice -->';

/** An issue as the pages need it, or throws with what's wrong. */
export function loadIssue(src, week) {
  const { meta, body, problems } = parseFrontMatter(src);
  if (problems.length) throw new Error(`${week}: ${problems[0]} (run node scripts/verify.mjs)`);
  if (meta.week !== week) throw new Error(`${week}: its front matter says week ${meta.week}`);
  return { week, title: meta.title, summary: meta.summary, date: meta.date, items: meta.items || [], body };
}

/** Whether every quote in the issue is in issues/verified.json's record for its week. */
export function isVerified(issue, record) {
  if (!record?.quotes) return false;
  const have = new Set(record.quotes.map((q) => normalize(q.quote)));
  const quotes = blocks(issue.body).flatMap((b) => (b.type === 'ul' ? b.items : [b.text || ''])).flatMap((t) => quotesIn(t).map((q) => normalize(q.quote)));
  return quotes.every((q) => have.has(q));
}

// ── Markdown, escaped: ## and ### headings, paragraphs, - lists; **bold**, *italic*, [text](https://…).
// After the research watch's renderer (research-watch/lib.mjs markdown), with the styling passed in.
function inline(s, link) {
  const links = [];
  let out = esc(s).replace(/\[([^\]\n]+)\]\((https:\/\/[^)\s]+)\)/g, (_, t, u) => `\u0000${links.push(link(t, u)) - 1}\u0000`);
  out = out
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(“])\*([^*\s][^*]*)\*(?=[\s).,;:!?”]|$)/g, '$1<em>$2</em>');
  return out.replace(/\u0000(\d+)\u0000/g, (_, i) => links[Number(i)]);
}

function bodyHtml(body, st) {
  return blocks(body).map((b) => {
    if (b.type === 'h2') return `<h2${st.h2}>${inline(b.text, st.link)}</h2>`;
    if (b.type === 'h3') return `<h3${st.h3}>${inline(b.text, st.link)}</h3>`;
    if (b.type === 'ul') return `<ul${st.ul}>${b.items.map((i) => `<li${st.li}>${inline(i, st.link)}</li>`).join('')}</ul>`;
    if (b.type === 'quote') return `<blockquote${st.quote}>${inline(b.text, st.link)}</blockquote>`;
    if (b.type === 'p') return `<p${st.p}>${inline(b.text, st.link)}</p>`;
    return `<p${st.p}>${inline(b.text, st.link)}</p>`;
  }).join('\n      ');
}

const readNote = (it) => (it.read === 'page' ? 'read in full' : 'read from its abstract');
/** An item's source, publication date and how it was read, joined by `sep`. */
const itemNote = (it, sep) => [it.source, it.published ? longDate(it.published) : '', readNote(it)].filter(Boolean).join(sep);

// ── The site's look (scripts/generate_index.py)
const FONTS = `  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,400;0,600;0,700;1,400;1,600&family=DM+Mono:wght@400;500&family=Lora:ital,wght@0,400;0,500;1,400&display=swap" rel="stylesheet" />`;

const SHARED_CSS = `
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    :root {
      --ink: #1a1714; --paper: #f2ece0; --paper-mid: #e8dfc8;
      --red: #a0291c; --rule: rgba(26,23,20,0.18); --rule-strong: rgba(26,23,20,0.45);
      --display: 'Cormorant Garamond', Georgia, serif;
      --body: 'Lora', Georgia, serif; --mono: 'DM Mono', monospace;
      --max: 680px; --gutter: clamp(1.5rem, 5vw, 4rem);
    }
    html { font-size: 18px; scroll-behavior: smooth; }
    body { background: var(--paper); color: var(--ink); font-family: var(--body); line-height: 1.75; -webkit-font-smoothing: antialiased; }
    header { border-bottom: 2px solid var(--ink); padding: 1.25rem var(--gutter) 1rem; }
    .header-inner { max-width: var(--max); margin: 0 auto; display: flex; align-items: baseline; justify-content: space-between; gap: 1rem; flex-wrap: wrap; }
    .site-name { font-family: var(--display); font-size: clamp(1rem,2.5vw,1.2rem); font-weight: 600; letter-spacing: 0.08em; text-transform: uppercase; color: var(--ink); text-decoration: none; }
    .site-name:hover { color: var(--red); }
    .header-links { display: flex; gap: 1.5rem; align-items: baseline; }
    .header-link { font-family: var(--mono); font-size: 0.6rem; letter-spacing: 0.1em; text-transform: uppercase; color: rgba(26,23,20,0.45); text-decoration: none; }
    .header-link:hover { color: var(--red); }
    .page-wrap { max-width: var(--max); margin: 0 auto; padding: 0 var(--gutter); }
    .xl { color: var(--red); text-decoration: none; border-bottom: 1px solid rgba(160,41,28,0.28); transition: border-color 0.15s; }
    .xl:hover { border-bottom-color: var(--red); }
    footer { border-top: 1px solid var(--rule); padding: 2rem 0 3rem; display: flex; flex-direction: column; gap: 0.5rem; }
    .footer-note { font-family: var(--mono); font-size: 0.6rem; letter-spacing: 0.08em; text-transform: uppercase; color: rgba(26,23,20,0.35); }
    .footer-link { color: rgba(26,23,20,0.35); text-decoration: none; }
    .footer-link:hover { color: var(--red); }`;

const ISSUE_CSS = `
    .kicker { padding: clamp(2rem,5vw,3.5rem) 0 1.5rem; border-bottom: 1px solid var(--rule-strong); margin-bottom: 2rem; }
    .kicker-label { font-family: var(--mono); font-size: 0.62rem; letter-spacing: 0.14em; text-transform: uppercase; color: var(--red); display: flex; align-items: center; gap: 0.75rem; margin-bottom: 1rem; }
    .kicker-label::before { content: ''; display: block; width: 2rem; height: 1px; background: var(--red); flex-shrink: 0; }
    .kicker-date { font-family: var(--mono); font-size: 0.6rem; letter-spacing: 0.1em; text-transform: uppercase; color: rgba(26,23,20,0.4); }
    h1 { font-family: var(--display); font-size: clamp(2rem,7vw,3.2rem); font-weight: 700; line-height: 1.05; margin-bottom: 1rem; }
    .dek { font-family: var(--display); font-size: clamp(1.05rem,2.5vw,1.25rem); font-style: italic; color: rgba(26,23,20,0.7); line-height: 1.55; }
    .body-text { padding: 2rem 0; }
    .body-text p { margin-bottom: 1.4rem; font-size: 1rem; line-height: 1.85; }
    .body-text h2 { font-family: var(--display); font-size: 1.5rem; font-weight: 700; margin: 2rem 0 0.75rem; }
    .body-text h3 { font-family: var(--display); font-size: 1.2rem; font-weight: 700; margin: 1.5rem 0 0.5rem; }
    .body-text ul { margin: 0 0 1.4rem 1.2rem; }
    .body-text li { margin-bottom: 0.6rem; line-height: 1.8; }
    .read-list { padding: 1.5rem 0 2.5rem; border-top: 1px solid var(--rule); }
    .read-list h2 { font-family: var(--mono); font-size: 0.62rem; font-weight: 500; letter-spacing: 0.14em; text-transform: uppercase; color: var(--red); margin-bottom: 1rem; }
    .read-list ol { margin-left: 1.2rem; }
    .read-list li { margin-bottom: 0.9rem; line-height: 1.5; font-size: 0.92rem; }
    .read-meta { display: block; font-family: var(--mono); font-size: 0.58rem; letter-spacing: 0.08em; text-transform: uppercase; color: rgba(26,23,20,0.45); margin-top: 0.2rem; }
    @keyframes fadeUp { from { opacity: 0; transform: translateY(12px); } to { opacity: 1; transform: translateY(0); } }
    .kicker { animation: fadeUp 0.6s ease both; }
    @media (prefers-reduced-motion: reduce) { .kicker { animation: none; } }`;

const webStyle = {
  h2: '', h3: '', ul: '', li: '', p: '', quote: '',
  link: (t, u) => `<a href="${u}" class="xl" target="_blank" rel="noopener">${t}</a>`,
};

export function issuePage(issue) {
  const items = issue.items.map((it) => `        <li><a href="${esc(it.url)}" class="xl" target="_blank" rel="noopener">${esc(it.title)}</a><span class="read-meta">${esc(itemNote(it, ' · '))}</span></li>`).join('\n');
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${esc(issue.title)} — Commons Wire</title>
  <meta name="description" content="${esc(issue.summary)}" />
${FONTS}
  <style>
${SHARED_CSS}
${ISSUE_CSS}
  </style>
</head>
<body>

  <header>
    <div class="header-inner">
      <a href="../index.html" class="site-name">Commons Wire</a>
      <nav class="header-links">
        <a href="${BY_EMAIL}" class="header-link">Get it by email</a>
        <a href="${POWER_EXPLAINED}" class="header-link">Power Explained</a>
        <a href="${SOURCE}" class="header-link">Source</a>
      </nav>
    </div>
  </header>

  <main class="page-wrap">
    <div class="kicker">
      <div class="kicker-label">Weekly issue · ${esc(issue.week)}</div>
      <div class="kicker-date">${esc(longDate(issue.date))}</div>
    </div>

    <h1>${esc(issue.title)}</h1>
    <p class="dek">${esc(issue.summary)}</p>

    <div class="body-text">
      ${bodyHtml(issue.body, webStyle)}
    </div>

    <section class="read-list" aria-labelledby="read-h">
      <h2 id="read-h">What this issue read</h2>
      <ol>
${items}
      </ol>
    </section>
  </main>

  <footer class="page-wrap">
    <span class="footer-note">
      <a href="../index.html" class="footer-link">← All issues</a> · <a href="${BY_EMAIL}" class="footer-link">Get it by email</a>
    </span>
    <span class="footer-note">
      Commons Wire is weekly, and part of <a href="${POWER_EXPLAINED}" class="footer-link">Power Explained</a>. Read through <a href="${FRAMEWORK}" class="footer-link">its framework</a>.
    </span>
    <span class="footer-note">Quotations are their authors'; each links to its source.</span>
  </footer>

</body>
</html>
`;
}

// ── Email: one column of tables, every style inline, links absolute, fonts the reader already has
const C = { ink: '#1a1714', paper: '#f2ece0', red: '#a0291c', mute: '#6b645c', rule: '#cfc6b4' };
const SERIF = "Georgia, 'Times New Roman', serif";
const MONO = "'Courier New', Courier, monospace";
const emailStyle = {
  h2: ` style="font-family:${SERIF};font-size:22px;line-height:1.25;font-weight:bold;color:${C.ink};margin:28px 0 10px;"`,
  h3: ` style="font-family:${SERIF};font-size:18px;line-height:1.3;font-weight:bold;color:${C.ink};margin:22px 0 8px;"`,
  ul: ` style="margin:0 0 16px 20px;padding:0;"`,
  li: ` style="font-family:${SERIF};font-size:16px;line-height:1.65;color:${C.ink};margin:0 0 8px;"`,
  p: ` style="font-family:${SERIF};font-size:16px;line-height:1.7;color:${C.ink};margin:0 0 16px;"`,
  quote: ` style="font-family:${SERIF};font-size:16px;line-height:1.7;color:${C.ink};margin:0 0 16px;padding-left:14px;border-left:2px solid ${C.rule};"`,
  link: (t, u) => `<a href="${u}" style="color:${C.red};text-decoration:underline;">${t}</a>`,
};

export function issueEmail(issue) {
  const web = `${SITE}issues/${issue.week}.html`;
  const items = issue.items.map((it) => `<li style="font-family:${SERIF};font-size:15px;line-height:1.5;color:${C.ink};margin:0 0 10px;"><a href="${esc(it.url)}" style="color:${C.red};text-decoration:underline;">${esc(it.title)}</a><br><span style="font-family:${MONO};font-size:11px;letter-spacing:1px;text-transform:uppercase;color:${C.mute};">${esc(itemNote(it, ' · '))}</span></li>`).join('\n');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="color-scheme" content="light">
<title>${esc(issue.title)} — Commons Wire</title>
</head>
<body style="margin:0;padding:0;background:${C.paper};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:${C.paper};">${esc(issue.summary)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.paper};">
<tr><td align="center" style="padding:24px 14px;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;">
<tr><td style="border-bottom:2px solid ${C.ink};padding:0 0 10px;font-family:${SERIF};font-size:15px;font-weight:bold;letter-spacing:2px;text-transform:uppercase;color:${C.ink};">Commons Wire</td></tr>
<tr><td style="padding:26px 0 6px;font-family:${MONO};font-size:11px;letter-spacing:1.5px;text-transform:uppercase;color:${C.red};">Weekly issue · ${esc(issue.week)} · ${esc(longDate(issue.date))}</td></tr>
<tr><td style="padding:0 0 8px;"><h1 style="font-family:${SERIF};font-size:32px;line-height:1.1;font-weight:bold;color:${C.ink};margin:0 0 12px;">${esc(issue.title)}</h1>
<p style="font-family:${SERIF};font-size:18px;line-height:1.5;font-style:italic;color:${C.mute};margin:0 0 8px;">${esc(issue.summary)}</p></td></tr>
<tr><td style="padding:8px 0 8px;border-top:1px solid ${C.rule};">
      ${bodyHtml(issue.body, emailStyle)}
</td></tr>
<tr><td style="padding:16px 0 8px;border-top:1px solid ${C.rule};">
<p style="font-family:${MONO};font-size:11px;letter-spacing:1.5px;text-transform:uppercase;color:${C.red};margin:0 0 12px;">What this issue read</p>
<ol style="margin:0 0 8px 20px;padding:0;">
${items}
</ol></td></tr>
<tr><td style="padding:16px 0 0;border-top:1px solid ${C.rule};font-family:${SERIF};font-size:13px;line-height:1.6;color:${C.mute};">
Read this issue on the web: <a href="${web}" style="color:${C.mute};text-decoration:underline;">${web}</a><br>
Commons Wire is weekly, and part of <a href="${POWER_EXPLAINED}" style="color:${C.mute};text-decoration:underline;">Power Explained</a>. Quotations are their authors'; each links to its source.
</td></tr>
${NOTICE_MARK}
</table>
</td></tr>
</table>
</body>
</html>
`;
}

// ── Plain text
const plainInline = (s) => String(s)
  .replace(/\[([^\]\n]+)\]\((https:\/\/[^)\s]+)\)/g, '$1 <$2>')
  .replace(/\*\*([^*]+)\*\*/g, '$1')
  .replace(/(^|[\s(“])\*([^*\s][^*]*)\*(?=[\s).,;:!?”]|$)/g, '$1$2');

/** Words wrapped at `width`, never breaking a word or an address. */
export function wrap(text, width = 72, indent = '') {
  const lines = [];
  let line = '';
  for (const w of String(text).split(/\s+/).filter(Boolean)) {
    if (line && (indent + line + ' ' + w).length > width) { lines.push(indent + line); line = w; } else line = line ? `${line} ${w}` : w;
  }
  if (line) lines.push(indent + line);
  return lines.join('\n');
}

export function issueText(issue) {
  const out = [`COMMONS WIRE · ${issue.week} · ${longDate(issue.date)}`, '', issue.title.toUpperCase(), '', wrap(issue.summary), ''];
  for (const b of blocks(issue.body)) {
    if (b.type === 'h2') out.push('', b.text.toUpperCase(), '');
    else if (b.type === 'h3') out.push(b.text, '');
    else if (b.type === 'ul') { for (const i of b.items) out.push(wrap(plainInline(i), 72, '  ').replace(/^ {2}/, '- ')); out.push(''); }
    else out.push(wrap(plainInline(b.text)), '');
  }
  out.push('', 'WHAT THIS ISSUE READ', '');
  issue.items.forEach((it, i) => out.push(wrap(`${i + 1}. ${it.title}`, 69).replace(/\n/g, '\n   '), wrap(itemNote(it, ', '), 72, '   '), `   ${it.url}`, ''));
  out.push('--', wrap(`On the web: ${SITE}issues/${issue.week}.html`), wrap(`Commons Wire is weekly, and part of Power Explained: ${POWER_EXPLAINED}`), wrap("Quotations are their authors'; each links to its source."), '');
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}

// ── The manifest the email Worker reads (email/send.js): every published issue, newest first, with absolute links
export function manifest(issues) {
  const list = [...issues].sort((a, b) => b.week.localeCompare(a.week)).map((i) => ({
    week: i.week,
    date: i.date,
    title: i.title,
    summary: i.summary,
    url: `${SITE}issues/${i.week}.html`,
    email_html: `${SITE}issues/${i.week}.email.html`,
    email_text: `${SITE}issues/${i.week}.txt`,
  }));
  return `${JSON.stringify({ site: SITE, issues: list }, null, 2)}\n`;
}

// ── The front page's list of issues
export function weeklyBlock(issues) {
  if (!issues.length) return `${START}\n    ${END}`;
  const cards = issues.map((i) => `
        <article class="post-card">
          <div class="post-meta">
            <span class="post-label">Weekly issue · ${esc(i.week)}</span>
            <span class="post-date">${esc(longDate(i.date))}</span>
          </div>
          <h2 class="post-title">
            <a href="issues/${esc(i.week)}.html" class="post-link">${esc(i.title)}</a>
          </h2>
          <p class="post-lede">${esc(i.summary)}</p>
        </article>`).join('');
  return `${START}
    <section class="weekly" aria-label="Weekly issues">
      <div class="posts-header">
        <span class="posts-count">Weekly issues</span>
        <span class="posts-count">${issues.length} issue${issues.length === 1 ? '' : 's'}</span>
      </div>
      <div class="posts">${cards}
      </div>
    </section>
    ${END}`;
}

/** index.html with its weekly list replaced (or put above the daily archive, the first time). */
export function updateIndex(html, issues) {
  const block = weeklyBlock(issues);
  const s = html.indexOf(START), e = html.indexOf(END);
  if (s >= 0 && e > s) return html.slice(0, s) + block + html.slice(e + END.length);
  const at = html.indexOf('<div class="posts-header">');
  if (at < 0) throw new Error('index.html has neither the weekly-issues markers nor the daily archive\'s posts-header to put the list above');
  return html.slice(0, at) + block + '\n    ' + html.slice(at);
}

/** Every file render writes, as { path: content }, and the problems that stopped any issue. */
export function build(root = ROOT, records = readJSON(join(root, 'issues/verified.json'), {})) {
  const files = {}, problems = [], issues = [];
  for (const file of issueFiles(root)) {
    const week = basename(file).match(WEEK_FILE)[1];
    let issue;
    try { issue = loadIssue(readFileSync(file, 'utf8'), week); } catch (e) { problems.push(e.message); continue; }
    if (!isVerified(issue, records[week])) { problems.push(`${week}: not verified; run node scripts/verify.mjs until it passes`); continue; }
    issues.push(issue);
    files[`issues/${week}.html`] = issuePage(issue);
    files[`issues/${week}.email.html`] = issueEmail(issue);
    files[`issues/${week}.txt`] = issueText(issue);
  }
  issues.sort((a, b) => b.week.localeCompare(a.week));
  files['issues/index.json'] = manifest(issues);
  const indexFile = join(root, 'index.html');
  if (existsSync(indexFile)) files['index.html'] = updateIndex(readFileSync(indexFile, 'utf8'), issues);
  return { files, problems, issues };
}

function main(args) {
  const { files, problems } = build();
  for (const p of problems) console.error(`✗ ${p}`);
  if (args.includes('--check')) {
    const behind = Object.entries(files).filter(([p, c]) => !existsSync(join(ROOT, p)) || readFileSync(join(ROOT, p), 'utf8') !== c).map(([p]) => p);
    for (const p of behind) console.error(`✗ ${p} is behind its issue; run node scripts/render.mjs`);
    if (!behind.length && !problems.length) console.log('rendered pages are current');
    return behind.length || problems.length ? 1 : 0;
  }
  for (const [p, c] of Object.entries(files)) {
    const full = join(ROOT, p);
    if (!existsSync(full) || readFileSync(full, 'utf8') !== c) { writeFileSync(full, c); console.log(`wrote ${p}`); }
  }
  return problems.length ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) process.exit(main(process.argv.slice(2)));
