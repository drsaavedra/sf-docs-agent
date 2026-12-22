#!/usr/bin/env node
// Fetch Salesforce doc pages (raw with Node fetch, the rest through headless Chromium) and write each unique body to disk.
// .md/.txt/.xml URLs, Help sitemaps and the .md twins of new docs, architect and LDS pages are fetched raw; any other
// URL is rendered and its main content extracted as text.
// Usage: node fetch-docs.mjs [--out <dir>] [--budget <s>] [--terms a,b] <url | /docs/path.md> ...   (default out: ./cache here)
//        node fetch-docs.mjs --api 67.0 <url> ...   (reads each page at that API version where the site has it)
//        node fetch-docs.mjs --org-version [<org alias>]   (prints the org's API version, else the project's)
//        node fetch-docs.mjs --search a,b [--site <host>]   (ranked matching lines across the cached pages)
//        node fetch-docs.mjs --quote <cache file>:<line>[,<line>...] ...   (prints Evidence and Sources verbatim)
import { chromium } from 'playwright-core';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// First selector with real text wins, so a wrapper of several topics (atlas nested0 or nested1, Help KB blocks)
// ranks above one topic; doc-amf-reference and doc-content serve pages whose text is all in shadow DOM.
const CONTENT = ['.slds-text-longform', 'div.container:has(.article-content)', '.post.entry', 'div.nested0',
  'div.container:has(> div.nested1)', 'div.body', 'doc-amf-reference', 'doc-content', 'article', 'main'];

const args = process.argv.slice(2);
let out = join(dirname(fileURLToPath(import.meta.url)), 'cache');
const oi = args.indexOf('--out');
if (oi >= 0) out = args.splice(oi, 2)[1];
// No page starts after the budget: each one left is printed 'not fetched (time limit)', so the caller can rerun it.
const bi = args.indexOf('--budget');
const deadline = bi >= 0 ? Date.now() + Number(args.splice(bi, 2)[1]) * 1000 : Infinity;
// Curly quotes are saved straight: a model that retypes a quote writes ' and ", and the grep check must still match.
const plain = text => text.replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"');
// _ and - between letters or digits match a space, so a slug-shaped term finds the words. Same length, so positions hold;
// a term like __c or - keeps its separators and matches the page as written.
const fold = text => text.replace(/(?<=[\p{L}\p{N}])[-_]+(?=[\p{L}\p{N}])/gu, m => ' '.repeat(m.length));
// --terms a,b: after the fetch, print each saved page's lines that hold a term, so the caller needs no grep.
const termsOf = v => plain(v ?? '').split(',').map(s => fold(s.trim().toLowerCase())).filter(Boolean); // the cache holds straight quotes
const ti = args.indexOf('--terms');
const terms = ti >= 0 ? termsOf(args.splice(ti, 2)[1]) : [];
// --org-version [alias]: the caller's API version, for its brief. The CLI's org commands print the access token beside the
// version, so this asks for the version list and prints one line. A project file often trails its org, so the org is first.
if (args[0] === '--org-version') {
  const org = args[1];
  if (args.length > 2 || (org !== undefined && !/^\w[\w.@+-]*$/.test(org))) { console.error('usage: node fetch-docs.mjs --org-version [<org alias or username>]'); process.exit(2); }
  // Windows runs sf.cmd only through a shell; the alias is checked above, so nothing in it reaches one.
  const r = spawnSync('sf', ['api', 'request', 'rest', '/services/data', ...(org ? ['-o', org] : [])], { encoding: 'utf8', timeout: 30000, shell: process.platform === 'win32' });
  let list = [];
  try { list = JSON.parse(r.stdout).map(v => Number(v.version)).filter(Number.isFinite); } catch { /* not a version list: the reason is printed below */ }
  if (list.length) { console.log(`API version ${Math.max(...list).toFixed(1)} (org ${org ?? 'set as default'})`); process.exit(0); }
  const why = r.error?.code ?? /Error[^\n]*/.exec((r.stderr ?? '').replace(/\x1b\[[\d;]*m/g, ''))?.[0] ?? (r.status === 0 ? 'sf printed no version list' : `sf exit ${r.status}`);
  // An org named by the caller that does not answer is not replaced by a project that may be for another org.
  for (let d = process.cwd(); !org; d = dirname(d)) {
    try {
      const v = JSON.parse(readFileSync(join(d, 'sfdx-project.json'), 'utf8')).sourceApiVersion;
      if (v) { console.log(`API version ${v} (sourceApiVersion in sfdx-project.json; no org answered: ${why})`); process.exit(0); }
      break;
    } catch (e) { if (e.code !== 'ENOENT') { console.error(`sfdx-project.json not read: ${e.message}`); break; } }
    if (dirname(d) === d) break;
  }
  console.log(`no API version found: ${why}`);
  process.exit(1);
}
// --api 67.0: read each page as that API version has it, where the site has a copy.
const ai = args.indexOf('--api'), api = ai >= 0 ? /^([1-9]\d{1,2})(\.0)?$/.exec(args.splice(ai, 2)[1] ?? '')?.[1] : '';
// --expanded: set only by expand() on its child run, so an index there is listed, not expanded again.
const ei = args.indexOf('--expanded'), expanded = ei >= 0 && !!args.splice(ei, 1);
if (!args.length || !out || api === undefined || Number.isNaN(deadline) || (ti >= 0 && !terms.length)) { console.error('usage: node fetch-docs.mjs [--out dir] [--budget seconds] [--api 67.0] [--terms a,b] <url | /docs/path.md> ...\n       node fetch-docs.mjs --org-version [<org alias>]\n       node fetch-docs.mjs [--out dir] --search a,b [--site <host>]\n       node fetch-docs.mjs [--out dir] --quote <cache file>:<line>[,<line>...] ...'); process.exit(2); }
const fileFor = u => join(out, u.host, (u.pathname + u.search.replace(/[^\w.-]+/g, '_')).replace(/\/$/, '/index') + (/\.(md|txt|xml)$/.test(u.pathname) ? '' : '.txt'));
// Cache window: SF_DOCS_CACHE_HOURS (default 24; 0 means always fetch). An empty value counts as unset.
const hours = Number(process.env.SF_DOCS_CACHE_HOURS || 24);
const MAX_AGE = (Number.isFinite(hours) && hours >= 0 ? hours : 24) * 3600 * 1000;
// Never delete a page younger than 10 minutes: a short window would otherwise remove pages another run, or this
// agent's own previous step, fetched moments ago. Serving still follows MAX_AGE.
const PRUNE_AGE = Math.max(MAX_AGE, 10 * 60 * 1000);
// A raw fetch that hangs (Help sitemaps do) would otherwise stall the whole call past the caller's tool timeout.
const RAW_TIMEOUT_MS = 30000;
// Node's default user agent ("node") gets 403 from these hosts on cloud IPs (measured on a GitHub runner, 2026-12-04).
// Name the agent instead: an honest user agent, not a browser's.
const UA = { 'user-agent': 'sf-docs-agent (+https://github.com/drsaavedra/sf-docs-agent)' };
// A cache file by real path, so no symlink leads out: its real path, and its path inside the cache or null when outside.
let root; // the cache's real path, resolved once
const located = f => {
  root ??= realpathSync(out);
  const real = realpathSync(f), inside = relative(root, real);
  return { real, inside: inside.startsWith('..') || isAbsolute(inside) ? null : inside };
};

// Every delete of a cached file: false, and nothing removed, when its folder is missing or a symlink leads it out of the cache.
const drop = f => {
  if (!existsSync(dirname(f)) || located(dirname(f)).inside === null) return false;
  rmSync(f, { force: true });
  return true;
};

// A file from before the Source: line existed is stale, so --quote can always name the official page. Only the first
// 8 bytes are read, once per URL per run: indexes run to megabytes.
const fresh = new Map();
const isFresh = u => {
  if (!fresh.has(u.href)) {
    let ok = false;
    try {
      if (Date.now() - statSync(fileFor(u)).mtimeMs < MAX_AGE && located(fileFor(u)).inside !== null) { // never opens one a symlink leads out to
        const fd = openSync(fileFor(u), 'r'), b = Buffer.alloc(8);
        try { readSync(fd, b, 0, 8, 0); } finally { closeSync(fd); }
        // A fallback read may be one section or a sidebar of a slow page: refetch it rather than trust it for a day.
        ok = b.toString() === 'Source: ' && !statSync(`${fileFor(u)}.fallback`, { throwIfNoEntry: false });
      }
    } catch { /* missing or unreadable: not fresh */ }
    fresh.set(u.href, ok);
  }
  return fresh.get(u.href);
};
// A twin that answered 404 or a shell leaves an empty <file>.missing, so later runs render without asking again;
// a transient failure (status 0, 5xx) leaves none and the twin is retried.
const noTwin = t => { try { return Date.now() - statSync(`${fileFor(t)}.missing`).mtimeMs < MAX_AGE; } catch { return false; } };
// Failing to write a marker only costs a retry later, so it is reported and the run goes on.
const markMissing = t => {
  const f = `${fileFor(t)}.missing`;
  try { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, ''); }
  catch (e) { console.error(`could not record missing twin ${slash(f)}: ${e.message}`); }
};
// The page a person would open: developer serves .md twins at .html, architect at the bare path.
const official = u => !u.pathname.endsWith('.md') ? u.href
  : u.href.replace(/\.md$/, u.host === 'developer.salesforce.com' ? '.html' : '').replace(/^(https:\/\/architect\.salesforce\.com\/)index$/, '$1');
const SOURCE = /^Source: [^\n]*\n/;
// An HTML app shell where text was expected (a .md path with no twin answers 200 with one).
const isShell = b => /^\s*<(!doctype|html)/i.test(b);
// A twin is missing (render instead, and remember it) on a 404, or a 200 whose body is an HTML shell or empty.
const missingTwin = (status, body) => status === 404 || (status === 200 && (isShell(body) || !body.trim()));
// One page, whatever the scheme (0.1.2 saved http:// Source lines), #anchor or trailing slash; a Help article is
// told apart by its ?id=.
// The highest exit code wins, so a missing browser (3) is never hidden by a later failure (1).
const fail = n => { process.exitCode = Math.max(process.exitCode || 0, n); };
const sameDoc = (a, b) => a.host === b.host && a.pathname.replace(/\/$/, '') === b.pathname.replace(/\/$/, '')
  && a.searchParams.get('id') === b.searchParams.get('id');
// Paths the agent will paste into Git Bash on Windows: forward slashes, which Node accepts too.
const slash = p => p.split(sep).join('/');

// --terms and --search: lines holding a term, numbered as --quote counts them; past a cap the rarest-term lines win, in
// page order. Caps set on a clean 20-question sample (looser caps printed twice the old grep's 2k chars a call).
const MAX_HITS = 20, MAX_LINKS = 10, SHORT_LINES = 40, SHORT_CHARS = 4000, PER_FILE = 3;
const matches = (name, text, t) => text.split('\n').flatMap((line, i, ls) => {
  // plain(): a sidecar and a page cached before quotes were saved straight still hold curly ones.
  const raw = i || !ls[0].startsWith('Source: ') ? plain(line).toLowerCase() : '', low = fold(raw), at = s => Math.max(low.indexOf(s), raw.indexOf(s));
  const hit = t.filter(s => at(s) >= 0); // a page's line 1 is its Source line; a sidecar has none
  return hit.length ? [{ name, n: i + 1, line, hit, at: Math.min(...hit.map(at)) }] : [];
});
const scorer = ms => {
  const df = Object.create(null); // a term like 'constructor' must not read Object.prototype
  for (const m of ms) for (const s of m.hit) df[s] = (df[s] || 0) + 1;
  return m => m.hit.reduce((a, s) => a + 1 / df[s], 0);
};
const rank = (ms, max = MAX_HITS, score = scorer(ms)) => {
  if (ms.length <= max) return ms;
  return ms.map((m, k) => [score(m), k, m]).sort((a, b) => b[0] - a[0] || a[1] - b[1]).slice(0, max)
    .sort((a, b) => a[1] - b[1]).map(x => x[2]);
};
const show = m => `${m.n}: ${m.line.length > 300 ? `...${m.line.slice(Math.max(0, m.at - 100), m.at + 200)}...` : m.line}`;
const more = (all, top) => all.length > top.length ? [`(${all.length - top.length} more lower-ranked lines: add a term to narrow)`] : [];

// A list or table a match lands in prints whole, so no reading window ends a row short. One block a page: three
// doubled the benchmark's output with short lists nobody asked about.
const BLOCKS = 1, BLOCK_LINES = 60, BLOCK_LINE = 1000, BLOCK_CHARS = 6000, BLOCK_MAX = 200;
const BOLD = /^\*\*[^*]+\*\*:?\s*$/, HEAD = new RegExp(`^#{1,6}\\s|${BOLD.source}`);
// Code fences, CommonMark: opened by ``` (no backtick after it) or ~~~, closed by a bare line of the same character, at
// least as long; [open, close] line pairs. An opener that never closes fences the rest of the page, or with skipStray
// is taken as stray text (rendered Help has them) and the scan goes on after it.
const fences = (ls, skipStray) => {
  const out = [];
  for (let i = 0; i < ls.length; i++) {
    const f = /^\s*(`{3,}(?=[^`]*$)|~{3,})/.exec(ls[i])?.[1];
    if (!f) continue;
    let j = i + 1;
    for (let c; j < ls.length; j++) if ((c = /^\s*(`{3,}|~{3,})\s*$/.exec(ls[j])?.[1]) && c[0] === f[0] && c.length >= f.length) break;
    if (j < ls.length) { out.push([i, j]); i = j; } else if (!skipStray) { out.push([i, ls.length - 1]); break; }
  }
  return out;
};
// Rows: markdown table and list lines, rendered table lines (tabs), and paragraphs that open with a link or are only
// bold or italic text (a table or term list flattened, as on the architect pages).
const rowKind = l => {
  if (/^\s*\|/.test(l)) return '|';
  if (l.includes('\t')) return '\t'; // before list markers: a rendered cell can start with '-' or '1.'
  const li = /^(\s*)(?:[-*+]|\d+[.)])\s/.exec(l);
  if (li) return `-${li[1].length}`; // a deeper item continues the one above it
  return /^\[[^\]]+\]\(/.test(l) ? '[' : BOLD.test(l) ? '**' : /^_[^_]+_\s*$/.test(l) ? '_' : '';
};
// Paragraph rows may have a description of up to two lines between them; other rows none.
const PARAS = new Set(['[', '**', '_']);
// A rendered cell spills over lines up to the next tab row when that row opens with a tab.
const spills = (ls, j) => { for (let n = j; n < Math.min(ls.length, j + 30); n++) if (ls[n].includes('\t')) return ls[n].startsWith('\t'); return false; };
// Blocks of 3 or more rows of one kind, as 1-based [first, last] lines; a rendered row ending in a tab has an open
// cell, which spills over up to 30 lines.
const blocksOf = ls => {
  // A fence is one unit, never rows (a doc comment's ' * ' lines read as a list). A stray opener is skipped here;
  // lean keeps it as code to the end, which leaves the text untouched.
  const fenced = ls.map(() => false), close = [];
  for (const [o, c] of fences(ls, true)) { fenced.fill(true, o, c + 1); close[o] = c; }
  const out = [];
  for (let i = 1; i < ls.length; i++) {
    const k = rowKind(ls[i]), indent = k[0] === '-' ? Number(k.slice(1)) : -1;
    if (!k) continue;
    let end = i, rows = 1, gap = 0, described = false, open = k === '\t' && ls[i].endsWith('\t') ? i : 0, j = i + 1;
    for (; j < ls.length; j++) {
      const l = ls[j];
      if (!l.trim()) continue;
      const deeper = indent >= 0 && /^\s*/.exec(l)[0].length > indent;
      if (close[j] !== undefined && deeper) { end = j = close[j]; continue; } // code under the item: skip it whole
      if (fenced[j]) break;
      const rk = rowKind(l);
      if (rk === k) { rows++; end = j; described ||= gap > 0; gap = 0; open = k === '\t' && l.endsWith('\t') ? j : 0; continue; }
      if ((open && j - open <= 30) || deeper || (k === '\t' && spills(ls, j))) { end = j; continue; }
      if (HEAD.test(l) || rk || ++gap > (PARAS.has(k) ? 2 : 0)) break; // a row of another kind starts its own run
    }
    if (described) for (let t = end + 1; t < j; t++) if (ls[t].trim()) end = t; // the last row's description
    if (rows >= 3) {
      // Lead-in: up to 2 caption lines, then a heading right above them (Q50 has both).
      let a = i;
      for (let t = i - 1, n = 0; t >= 1 && t > (out.at(-1)?.[1] ?? 0) - 1; t--) { // not into the block above
        if (fenced[t]) break;
        if (!ls[t].trim()) continue;
        if (HEAD.test(ls[t])) { a = t; break; } // before rowKind: a bold caption also reads as a bold-term row
        if (rowKind(ls[t]) || ls[t].length > 200 || n === 2) break;
        a = t; n++;
      }
      out.push([a + 1, end + 1]);
      i = end; // past a block only, to its last line: the line that broke the run may open the next one
    }
  }
  return out;
};
// The block whose matches score highest (rarer terms count more), then the densest, prints whole or as its range;
// one past BLOCK_MAX lines is left to its matching lines ("Read 1,300 lines" is no help).
const blockLines = (ls, all, score) => blocksOf(ls).filter(([a, b]) => b - a < BLOCK_MAX)
  .map(([a, b]) => ({ a, b, s: all.filter(m => m.n >= a && m.n <= b).reduce((t, m) => t + score(m), 0) }))
  .filter(x => x.s).sort((x, y) => y.s - x.s || y.s / (y.b - y.a) - x.s / (x.b - x.a) || x.a - y.a)
  .slice(0, BLOCKS).map(({ a, b }) => {
    // Never cut: a block that prints is whole, so a line past BLOCK_LINE makes it too long instead.
    const body = ls.slice(a - 1, b).map((l, i) => [a + i, l]).filter(([, l]) => l.trim());
    const fits = body.length <= BLOCK_LINES && body.every(([, l]) => l.length <= BLOCK_LINE)
      && body.reduce((s, [, l]) => s + l.length, 0) <= BLOCK_CHARS;
    return { a, b, out: fits ? [`(list or table, lines ${a}-${b}, shown whole)`, ...body.map(([n, l]) => `${n}: ${l}`)]
      : [`(list or table, lines ${a}-${b}, ${b - a + 1} lines: too long to show; Read ${a}-${b})`], fits };
  });
// A page this short is printed whole: its answer can sit on a line no term matches (a Help page's "95%" line).
// Index files by shape (Help's /apex/Help_*SiteMap* pages, *sitemap*.xml), on the path under the cache dir: a doc
// page about sitemaps, or an --out dir named for them, is neither.
const indexKind = rel => /(^|\/)apex\/Help_\w*SiteMapIndex|sitemap_index[^/]*\.xml$/i.test(rel) ? 'index'
  : /(^|\/)apex\/Help_\w*SiteMap|[^/]*sitemap[^/]*\.xml$/i.test(rel) ? 'map' : '';
// A sitemap index names page sitemaps, not articles, so --terms fetches them all in a child run of this script and
// prints its output without the 200 lines (failures kept) and the sitemaps with no match, up to a cap.
const expand = f => {
  const all = [...readFileSync(f, 'utf8').matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map(m => m[1]);
  if (!all.length) return console.log(`\n== ${slash(relative(out, f))}\nno sitemaps listed`); // a child given no URL prints usage
  // Off-site sitemaps are refused here, as the child would refuse them, so any child exit but 0 is a failure.
  const on = u => { const x = parse(u); return x && SITES.includes(x.host); }, locs = all.filter(on);
  for (const u of all.filter(u => !on(u))) console.log(`refused ${u}: not an official doc site`);
  if (!locs.length) { fail(1); return console.log(`\n== ${slash(relative(out, f))}\nno sitemap on a doc site`); }
  const left = Math.max(0, Math.floor((deadline - Date.now()) / 1000)), budget = deadline === Infinity ? [] : ['--budget', String(left)];
  // The budget only stops new fetches; the kill ends a hung one 60 s after the budget.
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--out', out, ...budget, '--terms', terms.join(','), '--expanded', ...locs],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 64 << 20,
      timeout: deadline === Infinity ? undefined : (left + 60) * 1000, killSignal: 'SIGKILL' });
  const [head, ...maps] = (r.stdout || '').split('\n== ');
  // 40 article lines in all, as one sitemap shows: a broad term across 46 sitemaps would print thousands. Whole
  // sitemaps only, so the cap can overrun by one sitemap's 40.
  let shown = 0, hidden = 0, cut = 0;
  const kept = maps.filter(s => {
    const n = s.split('\n').filter(l => /^\d+: /.test(l)).length;
    if (!n) return false;
    if (indexKind(s.slice(0, s.indexOf('\n'))) === 'index') return true; // a nested index's <loc> list, not articles
    if (shown < 40) { shown += n; return true; }
    hidden += n + Number(s.match(/^\((\d+) more lower-ranked lines/m)?.[1] ?? 0); cut++; return false; // and its own cut
  });
  // One line for the sitemaps the budget left, since a rerun of the same call reads the rest from the cache. With no
  // cache (SF_DOCS_CACHE_HOURS=0) a rerun fetches them all again, so each URL prints. Other failures print each.
  const status = [], collapse = MAX_AGE > 0;
  let late = 0;
  for (const l of head.split('\n')) {
    if (collapse && /^not fetched \(time limit\)/.test(l)) late++;
    else if (l && (!/^200 /.test(l) || / not saved/.test(l))) status.push(l);
  }
  if (late) status.push(`not fetched (time limit): ${late} sitemaps; rerun the same call, which reads the others from the cache`);
  console.log([`\n== ${slash(relative(out, f))}: its ${locs.length} sitemaps fetched, matches only`, ...status,
    ...kept.map(s => `\n== ${s.trimEnd()}`),
    ...(cut ? [`\n(${hidden} more matching lines in ${cut} more sitemaps: use a more specific word_word term)`] : [])].join('\n'));
  // A spawn error, a signal or a full buffer leaves status null: say so, or a cut-off run reads as no match.
  if (r.error || r.signal || r.status) {
    console.log(`sitemap run failed: ${r.error?.code || r.signal || `exit ${r.status}`}; the matches above may be incomplete`);
    fail(r.status || 1);
  }
};
// llms.txt and llms-<product>.txt, not a page whose cached name starts with llms (llms-overview.html.txt).
const isLlms = rel => /(^|\/)llms(-[\w-]+)?\.txt$/i.test(rel);
const HELP_MAP = /^\/apex\/Help_\w*SiteMap/i; // Help's sitemaps have no extension
const linkOf = line => /\]\(([^)\s]+)\)/.exec(line)?.[1] ?? '', VERSION = /\/(v\d+\.\d+)\//;
const grep = (file, t) => {
  const text = readFileSync(file, 'utf8'), lines = text.split('\n'), rel = slash(relative(out, file)), kind = indexKind(rel);
  const links = file.endsWith('.links.txt');
  // A sitemap's or an index's lines are URLs, so a short one prints its matches or <loc> lines only.
  if (!links && !kind && lines.length <= SHORT_LINES && text.length <= SHORT_CHARS)
    return ['(short page, shown whole)', ...lines.slice(1, text.endsWith('\n') ? -1 : undefined).map((l, i) => `${i + 2}: ${l}`)]; // line 1 is the Source line
  // A sitemap index names page sitemaps, not topics, so no term can pick among them: print every <loc> line.
  if (kind === 'index') return matches(null, text, ['<loc>']).map(show);
  // A sitemap lists each article twice (<loc> and its alternates): keep the <loc> line and show 40 articles.
  const map = kind === 'map', all = matches(null, text, t).filter(m => !map || m.line.includes('<loc>'));
  if (map || links) { const top = rank(all, map ? 40 : MAX_LINKS); return [...top.map(show), ...more(all, top)]; }
  if (isLlms(rel)) {
    // An llms.txt index is one long list of pages: its matching lines are the answer, not the list.
    // An index can list a page once more per API version (/v67.0/), which would fill the cap: show the plain link, the
    // newest docs, and name the versions with one URL. One whose plain link did not match prints, so a term can ask for it.
    const urls = new Set(all.map(m => linkOf(m.line))), hidden = new Map();
    const own = all.filter(m => {
      const url = linkOf(m.line), v = VERSION.exec(url)?.[1];
      if (!v || !urls.has(url.replace(VERSION, '/'))) return true;
      hidden.set(v, url);
      return false;
    });
    const top = rank(own);
    return [...top.map(show), ...more(own, top), ...(hidden.size ? [`(${all.length - own.length} links to these pages at one API version not shown: ${[...hidden.keys()].sort((a, b) => a.slice(1) - b.slice(1)).join(', ')}, such as ${[...hidden.values()].at(-1)}; the links above can be newer)`] : [])];
  }
  // Lines a printed block shows are not repeated; the rest are ranked as before, and both print in page order.
  const score = scorer(all), blocks = all.length ? blockLines(lines, all, score) : [], rest = all.filter(m => !blocks.some(x => x.fits && m.n >= x.a && m.n <= x.b));
  const top = rank(rest, MAX_HITS, score); // rarity over the whole page, not only the lines left
  return [...top.map(m => [m.n, [show(m)]]), ...blocks.map(x => [x.a, x.out])].sort((x, y) => x[0] - y[0])
    .flatMap(x => x[1]).concat(more(rest, top));
};

// --quote: the agent picks line numbers, the script copies the lines, so quotes are verbatim by construction.
if (args[0] === '--quote') {
  const files = new Map(), ev = []; // real path -> its [n] and the page's URL
  for (const spec of args.slice(1)) {
    const m = spec.match(/^(.+):(\d+(?:,\d+)*)$/); // greedy: a Windows C:\... colon stays in the path
    if (!m) { console.error(`not <cache file>:<line>[,<line>...]: ${spec}`); continue; }
    const typed = isAbsolute(m[1]) ? m[1] : join(out, m[1]);
    let file, inside, lines = [], why = 'no Source: line';
    // Only cached official pages: inside the cache dir and starting with their Source: line.
    try {
      ({ real: file, inside } = located(typed));
      if (inside !== null) lines = readFileSync(file, 'utf8').split('\n');
      else why = 'outside the cache';
    } catch (e) { why = e.message; }
    if (!lines[0]?.startsWith('Source: ')) { console.error(`not a cached page: ${slash(typed)} (${why})`); continue; }
    if (!files.has(file)) files.set(file, { i: files.size + 1, src: lines[0].slice(8).trim() });
    for (const n of m[2].split(',').map(Number)) {
      const text = (lines[n - 1] || '').trim();
      if (text && n > 1) ev.push(`- "${text}" [${files.get(file).i}:${n}]`);
      else console.error(`skipped ${slash(inside)}:${n}: empty, out of range or the Source line`);
    }
  }
  console.log(['Evidence:', ...ev, 'Sources:', ...[...files].map(([f, { i, src }]) => `[${i}] ${src}\n    cache: ${slash(f)}`)].join('\n'));
  process.exit(ev.length ? 0 : 1);
}

// The official doc sites: the only hosts fetched, saved or pruned, so every cached page and quote is Salesforce's own.
const SITES = ['developer.salesforce.com', 'architect.salesforce.com', 'help.salesforce.com', 'admin.salesforce.com',
  'www.lightningdesignsystem.com', 'v1.lightningdesignsystem.com'];
// Every file under the given site folders, sorted. A missing folder is a site not cached yet; any other error is printed.
const cacheFiles = (sites, label) => sites.flatMap(s => {
  try { return readdirSync(join(out, s), { recursive: true }).sort().map(rel => join(out, s, rel)); }
  catch (e) { if (e.code !== 'ENOENT') console.error(`${label}: ${e.message}`); return []; }
});

// --search: ranked lines across the cache, at most PER_FILE a file. It does not fetch, so it can see expired pages:
// fetch first in a run, which clears them.
if (args[0] === '--search') {
  const t = termsOf(args[1]?.startsWith('-') ? '' : args[1]);
  const si = args.indexOf('--site'), site = (si >= 0 ? args[si + 1] || '' : '').replace(/^lightningdesignsystem\.com$/, 'www.$&');
  // --site with no value is an error, not a search of every site.
  if (!t.length || (si >= 0 && !SITES.includes(site))) { console.error(`usage: --search a,b [--site <one of ${SITES.join(', ')}>]`); process.exit(2); }
  const all = [];
  let total = 0;
  for (const f of cacheFiles(site ? [site] : SITES, 'search')) {
    const rel = slash(relative(out, f));
    // Sidecars and markers are not pages; a file another run pruned mid-walk is skipped.
    if (/\.(links\.txt|missing|tmp|fallback)$/.test(rel) || !statSync(f, { throwIfNoEntry: false })?.isFile()) continue;
    if (isLlms(rel) || indexKind(rel)) continue; // indexes: --terms on the index searches what it lists
    // At most PER_FILE lines a file, so ties across files cannot all come from the one that sorts first.
    try {
      const { real, inside } = located(f);
      if (inside === null) { console.error(`skipped ${rel}: outside the cache`); continue; }
      const ms = matches(rel, readFileSync(real, 'utf8'), t); total += ms.length; all.push(...rank(ms, PER_FILE));
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  const top = rank(all), rest = total - top.length;
  console.log([...top.map(m => `${m.name}:${show(m)}`), ...(rest ? [`(${rest} more lower-ranked lines: add a term or --site to narrow)`] : [])].join('\n') || `no match in ${site || 'the cache'}`);
  process.exit(0);
}
// A scheme-less host would resolve as a developer.salesforce.com path; sitemap <loc> lines write & as &#38; or &amp;,
// and .md pages escape link punctuation (\& \_), which a URL never holds.
// Anything that is not an http(s) URL (a stray flag, 'https://', ftp:) is refused rather than crashing the call.
const parse = a => {
  const s = a.replace(/&(#38|amp);/g, '&').replace(/\\([!-/:-@[-`{-~])/g, '$1'), v = /^([\w-]+\.)*(salesforce|lightningdesignsystem)\.com([/?]|$)/i.test(s) ? `https://${s}` : s;
  if (s.startsWith('-') || !URL.canParse(v, 'https://developer.salesforce.com')) return null;
  const u = new URL(v, 'https://developer.salesforce.com');
  // lightningdesignsystem.com serves the same site as www., which the twin route and the cache prune expect.
  if (u.hostname === 'lightningdesignsystem.com') u.hostname = 'www.lightningdesignsystem.com';
  return /^https?:$/.test(u.protocol) ? u : null;
};
// One pass over the arguments: a URL on a doc site is fetched, anything else is refused with its reason.
const given = [], refused = [];
for (const a of args) {
  const u = parse(a);
  if (u && SITES.includes(u.host)) { u.protocol = 'https:'; given.push(u); } // all https: one key, one Source line
  else refused.push(u ? `${u.href}: not an official doc site` : `${a}: not a URL`);
}
// The guide of an atlas path, with or without a topic after it, whichever version it names.
const guide = p => p.match(/^\/docs\/atlas\.[^/]+\/([^/]+)(?:\/|$)/)?.[1];
// A moved atlas topic keeps its last word (object-account, index-api -> apis-overview); one with no new page lands on
// an index, never saved under its name. A Help article renames it in ?id=, so only an article is trusted there.
const words = p => p.replace(/\/$/, '').split('/').pop().replace(/\.(html?|md)$/, '').toLowerCase().split(/[_.-]+/).filter(Boolean);
const landsElsewhere = (u, to) => {
  // On any site, a deeper page that lands on the home page has no successor (old architect URLs do this).
  if (to.pathname.replace(/\/$/, '') === '' && u.pathname.replace(/\/(index(\.html?)?)?$/, '') !== '') return true;
  if (!/\.html?$/.test(u.pathname) || !guide(u.pathname)) return false;
  if (to.host === 'help.salesforce.com' && to.pathname === '/s/articleView' && to.searchParams.get('id')) return false;
  // A guide's top page ends _top (cli_reference_top -> cli_reference): its name is the word before.
  const own = words(u.pathname), w = own.at(-1) === 'top' && own.length > 1 ? own.at(-2) : own.at(-1), ws = words(to.pathname);
  // Consecutive slug words joined can spell it (content-document), with or without an s (apis).
  for (let i = 0; i < ws.length; i++) {
    let s = '';
    for (let j = i; j < ws.length; j++) { s += ws[j]; if (s === w || s === `${w}s` || `${s}s` === w) return false; }
  }
  return true;
};
// New developer docs, architect and LDS pages have a .md twin: fetch it raw rather than render the HTML page.
const twinOf = u => {
  const p = u.pathname.replace(/\.html$/, '').replace(/\/$/, '');
  // A component reference page opens on a ?type= tab, and its .md holds every tab; any other query names a part of a page.
  const tab = p.startsWith('/docs/platform/lightning-component-reference/') && [...u.searchParams.keys()].every(k => k === 'type');
  const has = (!u.search || tab) && !/\.(md|txt|xml|htm)$/.test(p) && (
    u.host === 'developer.salesforce.com' ? /^\/docs\/(?!atlas\.|component-library\/)[^/]+\/[^/]+\/[^/]+\/./.test(p)
      : u.host === 'architect.salesforce.com' ? !/\.[^/]+$/.test(p) // any page (home as /index.md), not a file
        : u.host === 'www.lightningdesignsystem.com' && /^\/\w+\/(v\/\d+\/)?p\/./.test(p));
  return has ? new URL(`${u.origin}${p || '/index'}.md`) : null;
};
// --api: Salesforce keeps a page's older versions in a folder before its file name (/v67.0/), and Apex ones from before
// those folders on atlas, by release number (API 67.0 is release 262). Neither: the page as given, and a line says so.
const versioned = p => VERSION.test(p) || /^\/docs\/atlas\.[^/]*\.\d+\.\d+\./.test(p);
const release = api * 2 + 128, atVersion = []; // [URL as given, URL read, why not]
const probed = new Map(); // a version's copy read by the check below, so the raw pass does not fetch it again
const read = u => fetch(u, { headers: UA, signal: AbortSignal.timeout(Math.max(1, Math.min(15000, deadline - Date.now()))) })
  .then(async x => ({ status: x.status, body: await x.text(), to: x.url })).catch(e => ({ status: 0, body: e.cause?.code || e.name }));
// Atlas topic names are case-sensitive (apex_enum_Schema_DisplayType) and the new docs' are lower case, so the name comes
// from the release's own topic list. ponytail: up to 2 MB, fetched once a run and not cached.
const topics = {};
const topicOf = async (g, slug) => {
  const list = () => read(`https://developer.salesforce.com/docs/get_document/atlas.en-us.${release}.0.${g}.meta`);
  const r = await (topics[g] ??= list().then(x => x.status || x.body === 'TimeoutError' ? x : list())); // one retry on a network error, none on a timeout, as raw reads
  if (r.status !== 200) return { why: `could not check release ${release}.0, ${r.status || r.body}` };
  const key = n => n.toLowerCase().replaceAll('-', '_');
  return { name: [...r.body.matchAll(/([\w-]+)\.htm/g)].map(m => m[1]).find(n => key(n) === key(slug)) };
};
const pick = async u => {
  if (/\.(txt|xml)$/.test(u.pathname) || HELP_MAP.test(u.pathname) || versioned(u.pathname) || Date.now() >= deadline) return u; // an index, a version already named, or no time left
  const keep = why => { atVersion.push([u, u, why]); return u; }, use = v => { atVersion.push([u, v]); return v; };
  if (u.host !== 'developer.salesforce.com') return keep('this site has only the newest docs');
  const old = /^\/docs\/atlas\.en-us\.apex(code|ref)\.meta\/[^/]+\/([^/]+)\.htm$/.exec(u.pathname);
  const g = old && (old[1] === 'code' ? 'apex-dev' : 'apex-ref');
  const t = old ? new URL(`/docs/platform/${g}/references/${g}/${old[2].toLowerCase().replaceAll('_', '-')}.md`, u) : u.pathname.endsWith('.md') ? u : twinOf(u);
  if (!t) return keep(guide(u.pathname) ? 'an old URL: give the page\'s new one, from its index' : 'no versions of this kind of page');
  const v = new URL(t.href.replace(/\/([^/]+)$/, `/v${api}.0/$1`));
  if (isFresh(v)) return use(v);
  if (!noTwin(v)) {
    const r = await read(v); // not HEAD: it answers 404 for pages GET serves
    const moved = r.to && !sameDoc(new URL(r.to), v); // redirected: not this version's copy
    if (r.status === 200 && !moved && !missingTwin(200, r.body)) { probed.set(v.href, r); return use(v); }
    if (!moved && missingTwin(r.status, r.body)) markMissing(v);
    else if (!old && !(moved && r.status === 200)) return keep(`could not check, ${r.status || r.body}`); // a 403 is not "no such page"
  }
  const apex = /^\/docs\/platform\/apex-(dev|ref)\/references\/apex-\1\/([^/]+)\.md$/.exec(t.pathname);
  if (!apex) return keep('no copy found at that version');
  // An old Apex URL holds an atlas name already: used as given when the topic list cannot be read.
  const book = apex[1] === 'dev' ? 'apexcode' : 'apexref', { name, why } = await topicOf(book, apex[2]), at = name ?? (why && old?.[2]);
  return at ? use(new URL(`/docs/atlas.en-us.${release}.0.${book}.meta/${book}/${at}.htm`, u)) : keep(why ?? 'no copy found at that version');
};
if (api) for (let i = 0; i < given.length; i += 5) given.splice(i, 5, ...await Promise.all(given.slice(i, i + 5).map(pick)));
const SPEC = /^::component-specification\{[^}\n]*\}$/m;
const asked = new Map(); // twin href -> URL as given, rendered instead when the twin is missing
// foo.html and foo are one page (one twin): fetch it once, and print 'same <arg> as <first arg>' for the others.
const urls = [], sameAs = [], first = new Map();
for (const u of given) {
  const t = twinOf(u), k = t ? t.href : u.href;
  // A .md given before its page: this page becomes the fallback (or is rendered now, if the twin is known missing).
  const mdFirst = t && !asked.has(t.href) && urls.some(x => x.href === t.href);
  if (mdFirst && noTwin(t)) { urls.push(u); continue; }
  if (mdFirst) asked.set(t.href, u);
  if (first.has(k)) { sameAs.push([u.href, first.get(k)]); continue; }
  if (!t || (!isFresh(t) && noTwin(t))) urls.push(u);
  else { asked.set(t.href, u); urls.push(t); }
  first.set(k, urls.at(-1).href); // the key whose result line the 'same' line points to
}

function extract([sels, fallback]) {
  const roots = [document];
  for (let i = 0; i < roots.length; i++) for (const el of roots[i].querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot);
  // Same-site links (nav and TOC included) so pages without an llms.txt index can still be discovered.
  const links = new Set();
  // Path and query: every Help article sits at /s/articleView and differs only by ?id=, and it links itself with
  // &language= added, so a link is the page itself when its id matches.
  const self = u => u.pathname + (new URLSearchParams(u.search).get('id') ?? u.search), here = self(location);
  for (const r of roots) for (const a of r.querySelectorAll('a[href]')) {
    if (a.host === location.host && self(a) !== here) links.add(`${a.pathname}${a.search} ${(a.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 80)}`);
  }
  const page = t => `# ${document.title}\n\n${t}\n`;
  const list = [...links].join('\n');
  // innerText stops at shadow roots (code samples, API references), so walk them in rendered order: hosts, then slots.
  // Like innerText: hidden elements skipped, cells tab-separated; code whitespace held as no-break spaces until the end.
  const SKIP = new Set(['STYLE', 'SCRIPT', 'NOSCRIPT', 'TEMPLATE']);
  const deep = (n, pre) => [...(n.shadowRoot ? n.shadowRoot.childNodes : n.tagName === 'SLOT' ? n.assignedNodes({ flatten: true })
    : n.childNodes)].map(c => {
    if (c.nodeType === 3) return pre ? c.textContent.replace(/ /g, '\u00a0') : c.textContent.replace(/\s+/g, ' ');
    if (c.nodeType !== 1 || SKIP.has(c.tagName)) return '';
    if (c.tagName === 'BR') return '\n';
    const st = getComputedStyle(c);
    if (st.display === 'none' || st.visibility === 'hidden') return '';
    const t = deep(c, pre || st.whiteSpace.startsWith('pre'));
    return /^(inline|contents)/.test(st.display) ? t : st.display === 'table-cell' ? `${t}\t` : `\n${t}\n`;
  }).join('');
  const hosts = roots.slice(1).map(r => r.host);
  // contains() stops at a shadow boundary, so climb each host's roots to see whether it sits anywhere under el.
  const under = (el, h) => { for (let n = h; n; n = n.getRootNode().host) if (el.contains(n)) return true; return false; };
  const text = el => !hosts.some(h => el.contains(h)) ? el.innerText || ''
    : deep(el).replace(/ +/g, ' ').replace(/ ?\t ?/g, '\t').replace(/^ | $|\t+$/gm, '').replace(/\n{2,}/g, '\n')
      .replace(/\u00a0/g, ' ').trim();
  for (const s of sels) for (const r of roots) {
    // Article cards (admin topic, tag and author pages) are all read, hidden ones never. One card over 2,000 chars with
    // 60% of the text is a post beside related cards: that card alone.
    if (s === 'article') {
      const cards = [...r.querySelectorAll(s)].filter(a => !a.parentElement?.closest('article') && a.checkVisibility())
        .map(a => (a.innerText || '').trim()).filter(Boolean), all = cards.reduce((n, c) => n + c.length, 0);
      const big = cards.reduce((a, c) => c.length > a.length ? c : a, '');
      if (all > 200) return { sel: s, text: page(big.length > 2000 && big.length >= all * 0.6 ? big : cards.join('\n\n')), links: list, pending: 0, hold: false };
      continue;
    }
    for (const el of r.querySelectorAll(s)) {
    // Landmarks hold the site's nav components too, so their shadow trees stay out.
    const mark = s === 'main';
    const t = mark ? el.innerText || '' : text(el);
    // 200 chars skips footer cards that also match div.body; doc-content holds only the topic, and some are one line.
    // pending: components inside it (code samples) not rendered yet. An API reference keeps empty hosts for good, so
    // it holds instead until an api-* documentation component exists.
    const amf = s === 'doc-amf-reference';
    if (t.length > (s === 'doc-content' || s === 'doc-specification-content' ? 20 : 200)) return { sel: s, text: page(t), links: list,
      pending: mark || amf ? 0 : hosts.filter(h => under(el, h) && !h.shadowRoot.childElementCount).length,
      hold: amf && !hosts.some(h => h.tagName.startsWith('API-') && under(el, h)) };
    }
  }
  // No known container (a layout change): take the block whose paragraphs hold the most text, outside nav and footers.
  // ponytail: 1,500-char floor keeps shells out (missing pages, Help's outage page: 400 to 1,200); a shorter article still fails.
  if (fallback) {
    const BLOCKS = 'p, li, pre, td, dd, h1, h2, h3', score = new Map(), up = n => n.parentElement || n.getRootNode().host;
    // closest() stops at a shadow root, so climb each host too: a nav component's own template may have no <nav>.
    const inNav = el => { for (let n = el; n; n = n.getRootNode().host) if (n.closest('nav, header, footer, [role=navigation]')) return true; return false; };
    for (const r of roots) for (const el of r.querySelectorAll(BLOCKS)) {
      if (inNav(el) || !el.checkVisibility()) continue; // a hidden block's innerText is its whole textContent
      // Its own visible text: nested blocks score on their own, so a nested list counts once and a step keeps its prose.
      const kids = [...el.querySelectorAll(BLOCKS)].filter(c => c.parentElement?.closest(BLOCKS) === el);
      const len = e => (e.innerText || '').trim().length, n = Math.max(0, len(el) - kids.reduce((a, c) => a + len(c), 0));
      const p = up(el), g = p && up(p);
      if (p) score.set(p, (score.get(p) || 0) + n);
      if (g) score.set(g, (score.get(g) || 0) + n / 2);
    }
    const best = [...score].sort((a, b) => b[1] - a[1])[0]?.[0], t = best ? text(best) : '';
    if (t.length >= 1500) return { sel: 'fallback', text: page(t), links: list };
  }
  return { sel: 'body', text: page(document.body.innerText), links: list };
}

// Delete expired pages first, so a grep or Read over the cache afterwards only sees fresh ones.
// Not in --quote mode: with a 0-hour window it would delete the pages this run just fetched.
// Only the site folders: --out may point anywhere, and nothing else in it is ours to delete.
let pruned = 0;
for (const f of cacheFiles(SITES, 'cache cleanup')) {
  try {
    const st = statSync(f);
    if (st.isFile() && Date.now() - st.mtimeMs >= PRUNE_AGE && drop(f)) pruned++;
  } catch (e) { if (e.code !== 'ENOENT') console.error(`cache cleanup: ${e.message}`); } // ENOENT: another run removed it
}
if (pruned) console.error(`removed ${pruned} expired cache files`);

// A stored Source unlike the URL asked for means the page redirected: say so again, as the first run did. A file that
// vanished or lost its Source line since the freshness check, or that a symlink leads out to, returns null and is fetched again.
const fromCache = u => {
  let t;
  try {
    const { real, inside } = located(fileFor(u));
    if (inside === null) return null;
    t = readFileSync(real, 'utf8');
  } catch { return null; }
  const m = t.match(SOURCE);
  if (!m) return null;
  const src = m[0].slice(8).trim(), to = URL.canParse(src) && new URL(src), hop = to && !sameDoc(to, new URL(official(u)));
  // Cached on another page before that was refused: refused again here, and emit removes the copy.
  return { p: u.origin + u.pathname + u.search, status: 200, body: t.slice(m[0].length), key: u.href, cached: true,
    note: ` (cached)${hop ? ` [redirected ${src}]` : ''}`, elsewhere: hop && landsElsewhere(u, to) };
};
// A reader never sees half a file: write a temp copy, then rename it into place. The pid in its name keeps two runs
// saving one page from renaming each other's copy. A folder symlink that leads out of the cache is not written through.
const put = (f, data) => {
  const t = `${f}.${process.pid}.tmp`;
  mkdirSync(out, { recursive: true });
  let dir = dirname(f); // the nearest folder that exists, so none is made outside
  while (!existsSync(dir)) dir = dirname(dir);
  if (located(dir).inside === null) throw new Error('outside the cache');
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(t, data); renameSync(t, f);
};
for (const r of refused) console.log(`refused ${r}`);
const results = [], seen = new Map(), saved = new Set(); // saved: files --terms prints matches from
let ok = 0;
// A saved page drops what is not doc text: image URLs (LDS signs S3 URLs of about 450 chars; the alt text stays) and
// the padding in markdown table rows. Code blocks and wording are untouched.
const lean = text => {
  const ls = text.split('\n'), code = ls.map(() => false);
  for (const [o, c] of fences(ls)) code.fill(true, o, c + 1);
  return ls.map((l, i) => {
    if (code[i]) return l;
    l = l.replace(/!\[([^\]]*)\]\(https?:\/\/[^)\s]+\)/g, '![$1]');
    // A table cell can only break its lines with HTML: <br> becomes a space, and each <li> a bullet, so a list in
    // a cell still reads as items.
    return /^\s*\|/.test(l) ? l.replace(/<li\s*>/gi, ' • ').replace(/<\/?(?:br|ul|ol|li)\s*\/?>/gi, ' ').replace(/ {2,}/g, ' ') : l;
  }).join('\n');
};
// Each page is saved and printed as it lands, so a call stopped part way keeps every page before the stop.
const emit = r => {
  results.push(r);
  const { p, status, links, key, src, note, cached, shell, offsite, within, elsewhere } = r;
  // Markdown only (a .md URL, or a twin read as r.md): rendered text has no code fences, so lean could reach a code
  // sample. Cached pages are lean already.
  const md = r.md || /\.md$/.test(new URL(key).pathname);
  const body = status === 200 && !cached ? plain(md ? lean(r.body) : r.body) : r.body;
  const h = createHash('sha1').update(body).digest('hex').slice(0, 12);
  const u = new URL(key);
  const file = fileFor(u);
  let tail = '';
  if (status === 0) tail = ` ${body}`;
  else if (offsite) tail = ' not saved: left the doc sites'; // a redirect to a login page or another domain
  else if (shell) tail = ' not saved: shell, login or missing page';
  else if ((within || elsewhere) && status === 200) {
    tail = ` not saved: ${within ? 'moved within its guide' : 'landed on another page'}, fetch the [redirected] URL if that is the page you want`;
    // A copy cached under this name before the refusal would still answer --search: remove it, its links and marker.
    for (const f of [file, `${file}.links.txt`, `${file}.fallback`]) {
      try { drop(f); } catch (e) { console.error(`refused copy not removed: ${slash(f)}: ${e.code || e.message}`); }
    }
  }
  else if (status === 200) {
    ok++;
    // Duplicates are written too, so a later run for that URL finds it; written whole (temp then rename), and one
    // unwritable page only loses its own line. Links go to a sidecar so a Read of the page costs only its content.
    let werr = '';
    if (!cached) {
      try { // a fallback marker goes on before its page and comes off only after a full read is on disk, so a failed
        // write never leaves a fallback page that reads as full
        if (r.fallback) put(`${file}.fallback`, '');
        put(file, `Source: ${src || official(u)}\n${body}`); // first line names the official page
      }
      catch (e) { werr = ` not saved: ${e.code || e.message}`; ok--; }
      // The page is saved either way; a marker left behind only means it is fetched again next time.
      try { if (!r.fallback && !werr) drop(`${file}.fallback`); }
      catch (e) { console.error(`fallback marker not removed for ${p}: ${e.code || e.message}`); }
      try { if (links && !werr) put(`${file}.links.txt`, `${links}\n`); else if (!werr) drop(`${file}.links.txt`); }
      catch (e) { console.error(`links not saved for ${p}: ${e.code || e.message}`); }
    }
    const rel = slash(relative(out, file));
    if (!werr && !seen.has(h)) saved.add(file); // a duplicate's matches are the first copy's
    tail = werr || (seen.has(h) ? ` duplicate-of ${seen.get(h)} -> ${rel}` : ` -> ${rel}`);
    if (!werr && !seen.has(h)) seen.set(h, p); // an unsaved body can never be the copy others point to
  }
  console.log(`${status} ${body.length} ${p}${note}${tail}`);
};
// The URL as given, so the caller reruns the page it asked for rather than its .md twin.
const skippedAs = new Map(), skippedWhy = {}; // key -> the URL its not-fetched line printed, for the same lines
const skip = (key, why = 'time limit') => {
  const at = asked.get(key)?.href ?? key; // with --api, the URL as given, so a rerun looks for the version again
  skippedAs.set(key, atVersion.find(([, v]) => v.href === at)?.[0].href ?? at); skippedWhy[why] = (skippedWhy[why] ?? 0) + 1;
  console.log(`not fetched (${why}) ${skippedAs.get(key)}`);
};
for (const u of urls.filter(isFresh)) { const r = fromCache(u); if (r) emit(r); else fresh.set(u.href, false); }

let browser = { close() {} };
// Chromium starts only for a page that must be rendered. A failed launch is reported once and exits 3 at the end,
// so the raw pages already read still print in full.
let noBrowser = false;
const launch = async () => {
  if (browser.newPage) return true;
  if (noBrowser) return false;
  try { browser = await chromium.launch({ headless: true }); return true; }
  catch (e) {
    noBrowser = true;
    console.error(`BLOCKED: headless Chromium did not start: ${e.message.split('\n')[0]}`);
    // The exact command, not "reinstall": a reinstall without a terminal skips the browser again.
    const cli = slash(join(dirname(fileURLToPath(import.meta.url)), 'node_modules/playwright-core/cli.js'));
    console.error(`Install the browser with: node "${cli}" install --only-shell chromium`);
    console.error(`On Linux, also run once: node "${cli}" install-deps chromium`);
    fail(3);
    return false;
  }
};
try {
  // Cached: a page written in the last 24 h is read from disk, so later agents and sessions skip the fetch.
  const todo = urls.filter(u => !isFresh(u));
  // Help serves its sitemaps (and the KB ones, Help_DocSiteMap...) from extensionless /apex/ URLs; others end .xml.
  const raw = todo.filter(u => /\.(md|txt|xml)$/.test(u.pathname) || HELP_MAP.test(u.pathname));
  const rendered = todo.filter(u => !raw.includes(u));
  // A twin that failed (some API reference pages have none) falls back to the URL as given, rendered at the end.
  // A component page's .md holds a ::component-specification placeholder where its attribute table is: the read waits
  // for one render of the Specification tab, which fills it in.
  const specs = new Map(); // Specification tab URL -> the .md reads waiting for its table (one per argument)
  const deferSpec = (r, md) => {
    if (r.status !== 200 || r.elsewhere || !md.startsWith('/docs/platform/lightning-component-reference/') || !SPEC.test(r.body)) return false;
    const at = `https://developer.salesforce.com${md.replace(/\.md$/, '.html')}?type=Specification`;
    if (!specs.has(at)) { specs.set(at, []); rendered.push(new URL(at)); } // a read after the render queues it again
    specs.get(at).push(r);
    return true;
  };
  const settle = r => {
    if (deferSpec(r, new URL(r.key).pathname)) return;
    if (!asked.has(r.key) || (r.status === 200 && !r.shell && !r.elsewhere)) return emit(r);
    if (!r.elsewhere && missingTwin(r.status, r.body)) markMissing(new URL(r.key)); // a redirect says nothing of the twin
    const u = asked.get(r.key);
    const c = isFresh(u) && fromCache(u);
    if (c) emit(c); else rendered.push(u);
  };

  // Raw: Node fetch, five in flight a host (refused in October 2026, served since). A 403 on a URL asked as .md is
  // reported; a twin's falls back to rendering the page as given, as any failed twin does.
  for (const origin of new Set(raw.map(u => u.origin))) {
    const paths = raw.filter(u => u.origin === origin).map(u => u.pathname + u.search), got = [];
    // A host that never answered and has no address or refuses connections fails its queued paths at once.
    let next = 0, down = '', answered = false;
    await Promise.all(Array.from({ length: 5 }, async () => {
      while (next < paths.length) {
        const k = next++, p = paths[k], had = probed.get(origin + p);
        if (had) { got[k] = { p, ...had }; continue; }
        if (Date.now() >= deadline) { got[k] = { p, late: true }; continue; }
        if (down) { got[k] = { p, status: 0, body: down }; continue; }
        // One retry on a network error (Node's fetch sees a connect timeout now and then), never on our own 30 s
        // timeout or past the budget; an HTTP status is final.
        const get = () => fetch(origin + p, { headers: UA, signal: AbortSignal.timeout(RAW_TIMEOUT_MS) });
        const again = e => { if (e.name === 'TimeoutError' || Date.now() >= deadline) throw e; return get(); };
        try { const r = await get().catch(again); answered = true; got[k] = { p, status: r.status, body: await r.text(), to: r.url }; }
        catch (e) {
          got[k] = { p, status: 0, body: `error: ${e.cause?.code || e.message}` };
          if (!answered && /^(ENOTFOUND|ECONNREFUSED)$/.test(e.cause?.code)) down = got[k].body; // not a timeout, which can clear
        }
      }
    }));
    // A .md path with no twin (all atlas.en-us.* pages) answers 200 with the HTML app shell: never cache that.
    // Fetch follows any redirect: it is cited, and judged as the render path judges one (a successor is kept).
    for (const r of got) {
      if (r.late) { skip(origin + r.p); continue; }
      const to = r.to && new URL(r.to), away = !!to && !sameDoc(to, new URL(origin + r.p));
      settle({ ...r, key: origin + r.p, note: away ? ` [redirected ${to.href}]` : '', src: away && to.href,
        offsite: away && !SITES.includes(to.host), elsewhere: away && landsElsewhere(asked.get(origin + r.p) ?? new URL(origin + r.p), to), shell: isShell(r.body) || !r.body.trim() });
    }
  }

  // Rendered: load, give client-side content up to 20 s to appear, then take the first matching container.
  for (const u of rendered) {
    const spec = specs.get(u.href);
    specs.delete(u.href);
    // Saved as read, with a fallback marker so the next call fetches it again rather than serving it from cache.
    const unfilled = why => spec.forEach(r => emit({ ...r, fallback: true, note: `${r.note} [nospec: ${why}]` }));
    if (Date.now() >= deadline) { if (spec) unfilled('time limit'); else skip(u.href); continue; }
    if (!await launch()) { if (spec) unfilled('no browser'); else skip(u.href, 'no browser'); continue; }
    const page = await browser.newPage();
    // Help answers 400 to its own app scripts when a proxy decodes the %2F in their path, and the article stays blank.
    // Encoded twice, the slash survives such a proxy, and Help reads both forms the same. Set on every page: another site can redirect to Help.
    await page.route(/^https:\/\/help\.salesforce\.com\/s\/sfsites\/l\/[^?]*%2F/i, r => r.fallback({ url: r.request().url().replace(/^[^?]+/, p => p.replace(/%2F/gi, '%252F')) }));
    let navErr = '';
    const nav = await page.goto(u.href, { waitUntil: 'load', timeout: 45000 }).catch(e => { navErr = e.message.split('\n')[0]; return null; });
    // The table renders in a shadow root after load: up to 20 s, as for any page. A miss keeps the .md as read.
    if (spec) {
      // Rows can arrive over several frames: take the table once 1 s of polls read the same, as the main loop does, or
      // the last read at the cap.
      let table = '', last = '', same = 0;
      for (const end = Date.now() + 20000; !navErr && same < 2 && Date.now() < end; await page.waitForTimeout(500)) {
        const got = await page.evaluate(extract, [['doc-specification-content'], false]).catch(() => null);
        const t = got?.sel === 'doc-specification-content' && !got.pending ? got.text : '';
        same = t && t === last ? same + 1 : 0;
        last = t;
      }
      if (last) table = last.replace(/^# .*\n\n/, '').trim();
      if (table) spec.forEach(r => emit({ ...r, body: r.body.replace(SPEC, () => table), note: `${r.note} [specification]` }));
      else unfilled(navErr || 'no table');
      await page.close();
      continue;
    }
    if (navErr) { emit({ p: u.href, status: 0, body: `error: ${navErr}`, key: u.href, note: '' }); await page.close(); continue; }
    // Old atlas URLs (and the LDS home) redirect to pages that have a .md twin: true once it is emitted. Any failure
    // (late navigation, body error, 15 s hang) keeps the rendered text and sets the note that says why.
    let failed = '', tried = '';
    // A release's URL that lands on the newest page is saved as that page, never as the release a later --search would trust.
    // A refused page keeps its own key: emit deletes the copy under the key it is given.
    const newest = to => versioned(u.pathname) && !versioned(to.pathname) && !landsElsewhere(u, to);
    const readTwin = async (to, links) => {
      const moved = !sameDoc(to, u) && twinOf(to);
      if (!moved || moved.href !== tried) failed = ''; // a note from load does not describe a page the render ended on
      if (!moved || noTwin(moved) || moved.href === tried) return false;
      tried = moved.href;
      // Node fetch, as raw reads are. 15 s, not RAW_TIMEOUT_MS: a rendered page's budget has to hold this read.
      const tw = await fetch(moved.href, { headers: UA, signal: AbortSignal.timeout(15000) })
        .then(async r => ({ status: r.status, body: await r.text(), to: new URL(r.url) })).catch(e => ({ why: e.cause?.code || e.name }));
      if (tw.to && !sameDoc(tw.to, moved)) tw.why = `redirected ${tw.to.href}`; // fetch follows any redirect: not this twin
      const gone = !tw.why && missingTwin(tw.status, tw.body);
      if (gone) markMissing(moved);
      if (!tw.why && !gone && tw.status === 200) {
        const r = { p: u.href, status: 200, body: tw.body, md: true, links, key: u.href, src: official(moved), note: ` [twin ${moved.pathname}] [redirected ${official(moved)}]`,
          elsewhere: landsElsewhere(u, to), ...(newest(to) && { key: moved.href }) }; // only once read: a redirect at load can be a stop on the way
        if (!deferSpec(r, moved.pathname)) emit(r);
        return true;
      }
      failed = ` [twin failed: ${tw.why || (gone ? (tw.status === 404 ? 'status 404' : isShell(tw.body) ? 'shell' : 'empty') : `status ${tw.status}`)}]`;
      return false;
    };
    // An atlas redirect is known at load, so the 20 s render is only the fallback; the page loses its nav links, not the
    // .md's inline ones. The LDS home keeps the render: its rendered links are how its pages are found.
    if (guide(u.pathname) && await readTwin(new URL(page.url()))) { await page.close(); continue; }
    // Poll from Node: waitForFunction needs string eval, which some sites' CSP refuses (zeroheight does).
    let got = { sel: 'body', text: '' }, mainAt = 0, matchAt = 0, last = '', same = 0;
    const peak = {};
    for (const end = Date.now() + 20000; Date.now() < end; await page.waitForTimeout(500)) {
      got = await page.evaluate(extract, [CONTENT, false]).catch(e => ({ sel: 'body', text: `extract failed: ${e.message}` }));
      // `main` can be only the site nav while the article still renders (LDS): give a better match 5 s to appear.
      if (got.sel === 'main' && Date.now() - (mainAt ||= Date.now()) < 5000) continue;
      // A container can appear before it is filled (API reference nav first, code samples last): wait for 1 s
      // unchanged with nothing pending, 4 s if a component never renders, 8 s after it last grew if it never settles.
      same = `${got.text.length}/${got.pending}` === last ? same + 1 : 0;
      last = `${got.text.length}/${got.pending}`;
      // The cap restarts only when a container passes its own peak: body text is ignored, and flips do not restart it.
      if (got.sel !== 'body' && got.text.length > (peak[got.sel] || 0)) { peak[got.sel] = got.text.length; matchAt = Date.now(); }
      if (got.sel !== 'body' && !got.hold && (same >= (got.pending ? 8 : 2) || Date.now() - matchAt > 8000)) break;
    }
    // Only after the wait: inside it, the fallback would win before the real container rendered.
    if (got.sel === 'body') got = await page.evaluate(extract, [CONTENT, true])
      .catch(e => { console.error(`fallback failed on ${u.href}: ${e.message.split('\n')[0]}`); return got; });
    const { sel, text, links, hold } = got;
    // A redirect is shown and cited: a mistyped atlas topic lands on its guide's landing page with status 200 (a 404 in
    // a guide that moved to the new docs), and a Help article can move to another ?id= on the same path.
    const to = new URL(page.url()), hop = sameDoc(to, u) ? '' : ` [redirected ${to.href}]`;
    if (await readTwin(to, links)) { await page.close(); continue; }
    // A mistyped atlas topic lands on another topic of its guide at 200, and a rename looks the same: never cached under the asked name.
    const within = hop && /\.html?$/.test(u.pathname) && guide(u.pathname) && guide(u.pathname) === guide(to.pathname);
    // A shell (no container, extract failed, or API docs still not loaded at 20 s) is reported but never cached.
    emit({ p: u.origin + u.pathname + u.search, status: nav?.status() ?? 0, body: text, links, key: hop && newest(to) && SITES.includes(to.host) && !within ? to.href : u.href,
      src: hop && to.href, note: ` [${sel}]${hold ? ' [api docs did not load]' : ''}${hop}${failed}`, offsite: !SITES.includes(to.host), shell: sel === 'body' || hold, within,
      elsewhere: !!hop && landsElsewhere(u, to), fallback: sel === 'fallback' });
    await page.close();
  }

  // Name the line actually printed for the first argument: a twin that fell back prints under the page it rendered.
  const shown = new Map(results.map(r => [r.key, r.p]));
  for (const [g, k] of sameAs) console.log(`same ${g} as ${shown.get(k) ?? shown.get(asked.get(k)?.href) ?? skippedAs.get(k) ?? skippedAs.get(asked.get(k)?.href) ?? k}`);
  // What each page asked for at a version was read as: an atlas URL can still redirect to the newest page, or be refused.
  for (const [u, v, why] of atVersion) {
    const r = results.find(x => x.key === v.href || x.key === twinOf(v)?.href || x.p === v.href), to = /\[redirected ([^\]\s]+)\]/.exec(r?.note ?? '')?.[1];
    if (!r) continue; // not fetched: its own line says so
    if (r.status !== 200 || r.shell || r.within || r.elsewhere || r.offsite) { if (!why) console.log(`api ${api}.0: no copy read of ${u.href}; for the newest docs, fetch it without --api`); }
    else if (why) console.log(`api ${api}.0: NEWEST docs read for ${u.href} (${why})`);
    else if (to && !versioned(new URL(to).pathname)) console.log(`api ${api}.0: NEWEST docs read for ${u.href} (its ${api}.0 URL redirects there)`);
    else console.log(`api ${api}.0: ${u.href} read at that version${v.pathname.startsWith('/docs/atlas.') ? ` (atlas release ${release}.0 is API ${api}.0)` : ''}`);
  }
  const late = skippedAs.size;
  console.log(`fetched ${urls.length - late}, 200 ${ok}, unique bodies ${seen.size}${refused.length ? `, refused ${refused.length}` : ''}${Object.entries(skippedWhy).map(([why, n]) => `, not fetched ${n} (${why})`).join('')}, out ${slash(out)}`);
  if (!urls.length && refused.length) fail(1); // nothing on a doc site was asked for
  // Every page is fetched: close the browser now, or it idles beside a sitemap child run's own browser.
  // A close that fails (Chromium crashed) must not cost the matches: every page is already saved.
  try { await browser.close(); } catch (e) { console.error(`browser close failed: ${e.message.split('\n')[0]}`); }
  browser = { close() {} };
  for (const f of terms.length ? saved : []) {
    // In the child run (--expanded) an index lists its <loc> lines: one level only, so an index of indexes or one
    // that lists itself cannot spawn without end.
    if (indexKind(slash(relative(out, f))) === 'index' && !expanded) { expand(f); continue; }
    console.log(`\n== ${slash(relative(out, f))}\n${grep(f, terms).join('\n') || 'no match'}`);
    const side = `${f}.links.txt`, name = slash(relative(out, side));
    try {
      if (located(side).inside === null) { console.error(`skipped ${name}: outside the cache`); continue; }
      const links = grep(side, terms);
      if (links.length) console.log(`== ${name}\n${links.join('\n')}`);
    } catch (e) { if (e.code !== 'ENOENT') throw e; } // no links file, or another run removed it
  }
} finally {
  await browser.close();
}
