# How it works

[Back to the README](../README.md)

## Why an agent, not a skill

A skill pulls every page it reads into your main session. The agent reads them in its own context and returns only
the lines you asked for.

Salesforce's own [sf-skills](https://github.com/forcedotcom/sf-skills) library already has a skill for the same job,
[`platform-docs-get`](https://github.com/forcedotcom/sf-skills/tree/main/skills/platform-docs-get). In its own words,
it is an "official Salesforce documentation retrieval skill" for the same five sites, "especially when pages are
JS-heavy, shell-rendered, or hard to extract with naive fetching."

Here is how the two compare:

| | platform-docs-get | sf-docs-agent |
|---|---|---|
| Runtime | Python, `playwright`, `playwright-stealth` | Node, `playwright-core` |
| Bot checks | spoofs a desktop user agent, optional stealth | neither |
| developer, architect and LDS pages | renders and scrapes the HTML | reads the `.md` copy where one exists |
| Finding pages | you give the URL | `llms.txt` indexes, sitemaps and link lists |
| What lands in your context | every page | a report of quotes |
| Checking an answer | re-read the page | `grep` one line |

The trade-off: your main session trusts the subagent. That is why the model only picks line numbers and the script
copies the lines. Every quote comes word for word from the page, not from the model's memory. The model then writes
the script's lines into its report, and in one of 136 quotes on 4 November 2026 it dropped one folder from a link in
a long table row. The hook now checks each quote in the report against the cached page before the agent hands the
report back, and it sends a quote that differs back to the agent with the line as it is on the page. You can also
check each quote with one `grep` against the cached copy, which saves curly quotes as straight ones and drops image
links and the padding in table rows.

## How sf-docs-agent reads each site

The table of every site, and how the agent reads each one, is in the [README](https://github.com/drsaavedra/sf-docs-agent#how-sf-docs-agent-reads-each-site). The details behind it:

- Give the script an `.html` or bare URL for a new developer docs, architect or LDS page and it fetches the `.md` copy
  instead. The same goes for an atlas URL that now redirects to the new docs.
- Atlas guides that moved: Apex, Object Reference, Metadata API, Tooling API and more. The atlas URL redirects to the
  new page (by 7 November 2026), and the agent reads that page's `.md` copy.
- Connect REST API moved to the new docs (seen on 5 December 2026): its atlas URLs redirect to a 404 page, and the
  agent finds its pages through `llms-connect-rest.txt`.
- Versioned Apex atlas pages (`atlas.en-us.262.0.*`, one release's copy) do not redirect: the agent reads the
  rendered page. A versioned Connect REST page gives a 404 like the current one.
- OpenAPI reference pages (`/references/<api>`, where UI API's atlas reference redirects) render the whole API as one
  page. The agent drops a `#tag/.../operation/...` fragment and finds the operation by searching the saved page.
- Component reference pages: the `.md` copy, with the attribute table from the rendered Specification tab.
- architect.salesforce.com: the `.md` copy also covers section pages and the home page (`/index.md`). Pages are found
  through `/llms.txt`.
- help.salesforce.com: articles and knowledge articles. Pages are found through links in other docs and articles, and
  Help's product sitemaps.
- admin.salesforce.com: a topic, tag or author page gives all its post cards. Pages are found through
  `/sitemap_index.xml` and its post sitemaps.

## API versions

`fetch-docs.mjs --org-version [<org alias>]` prints the org's API version. It asks the Salesforce CLI (`sf`) for the
org's version list, so no access token is printed. With no alias and no org that answers, it prints `sourceApiVersion`
from the nearest `sfdx-project.json`. The org comes first because a project file often trails it. An alias that does not
answer is reported, not replaced by the project's version.

`--api 67.0` reads each page at that version. What Salesforce keeps, checked on 22 December 2026:

| Docs | At an older version |
|---|---|
| Apex Developer Guide and Apex Reference | 68.0 as `.md`; older releases from the versioned atlas pages, in a browser |
| Object Reference, Metadata API, Tooling API | 68.0 as `.md`; before that only PDFs, which the agent does not read |
| Commerce Apex reference, Service Connector API, Metadata Coverage | the versions their index lists |
| REST API, SOQL and SOSL, and other guides with no version folder | none: the newest docs |
| Help, architect, admin, Lightning Design System | none: the newest docs |

When there is no copy, the script reads the newest page and says so, and the agent repeats that in its gaps. The script
takes an old Apex page's name from that release's own topic list. Of the new docs' page names, 99% of the Developer Guide's
and 98% of the Reference's are in the list for release 262.0; the rest are new since then or had another name. The agent itself cannot run
`--org-version`: its hook refuses it, so only Claude's main session asks an org.

## Limitations

- On help, admin, SLDS 1, API reference and versioned Apex atlas pages (`atlas.en-us.262.0.*`), the agent finds the
  article text by where it sits on the page. If Salesforce changes a layout, it reads the largest block of text instead,
  which can be one section of the article, and an article under 1,500 characters can't be read. A daily check in this
  repo flags the change.
- Some content is not text. The agent cannot read the live example on a component reference page. SLDS 2 keeps its
  icon list and its component markup on separate herokuapp and Storybook sites, which the agent does not read. On a
  page that is only a diagram image, such as a data model page, the agent reads only the alt text.
- Some old links go to a page with a different name. All old Integration Patterns links go to one architect page, and
  an old architect URL can go to the home page. The script does not save these pages under the old name. It names the
  page where the link went, and the agent reads that page if it holds the answer. Help hub pages (`/s/products/...`)
  hold only links, and the script refuses them.
- A rendered page can take up to 80 seconds before the agent gives up on it (45 s to load, 20 s for content, 15 s for the
  `.md` copy of a page it redirected to). A component reference page can take up to 65 seconds more, to render its
  Specification tab.
- No Help search. Help's `robots.txt` disallows it. Help's sitemaps list article ids but not titles.
- With no API version in the brief it reads the newest docs, which don't always name their release.
- From a page it found, it follows at most two more links in a row, and only toward a missing part of the answer. An
  answer that sits further away comes back as a gap.
- `--terms` and `--search` match `_` or `-` between letters or digits as a space, so `delete_components` finds "delete
  components". A term like `__c` matches as written, and the line prints as the page has it. On 100 questions this cut searches that found nothing from 34 and 35 to 30 (5 November
  2026); right answers stayed within the run-to-run spread.
- When a `--terms` match lands in a list or table, the script prints the whole block: markdown tables and lists,
  rendered table rows, and tables flattened to one paragraph a cell. It prints one block a page, the one whose matches
  hold the rarest terms. Up to 60 lines and 6,000 characters it prints the block; up to 200 lines it names the
  block's line range; past that it prints only the matching lines. A list on a rendered page has no markers, so the script cannot see
  it, and there the agent can still stop a row early. On the five-of-six integration patterns case, all six came back
  in 27 of 27 runs (2026-11-03, three builds).
- If a site starts blocking the headless browser, or answers 403 to a `.md` page asked for directly, the agent stops
  and reports it. It does not try to get around the block. A page asked as `.html` whose `.md` copy fails is rendered
  instead, as any page with no copy is.
- A Help article loads through scripts whose address holds an encoded slash. Some proxies decode it, and Help then
  answers 400 and the article stays blank, so the script encodes that slash twice. Help reads both forms the same
  today (measured 2026-12-17), which Salesforce does not document. If that stops, the daily site check fails on its
  Help articles.
- What leaves your machine: the pages the agent fetches from those sites, and what a rendered page loads by itself,
  such as scripts and analytics from other hosts. The agent sends no telemetry of its own. Installing downloads
  the agent from GitHub, `playwright-core` from npm and, if you agree, Chromium from Playwright's servers.
- A `PreToolUse` hook (`guard.mjs`, named in the agent file) limits Read to the install folder. It limits Bash to the
  script and to `grep` on absolute paths in that folder. grep can use only short options, a command can have no
  unquoted wildcards or `#`, and commands can join only with `&&`. The only redirect it allows is `2>&1`. The only
  variable it allows is `${CLAUDE_CONFIG_DIR:-$HOME/.claude}` in a double-quoted path, as in
  `"${CLAUDE_CONFIG_DIR:-$HOME/.claude}/sf-docs/cache/..."`. The hook expands it as the shell does, then checks the
  path that results. The hook
  stops all other commands, and each command that it cannot parse. It runs only for this agent and checks the command
  text before the command runs, so it is not an operating system sandbox.
- On the 20-question regression, the hook ran on 103 Bash and Read calls and stopped 3: a pipe, a `;` and a redirect.
  The agent changed those 3 calls, and the result stayed at 20 of 20. The guard at commit `8e12e06` stops the same 3
  calls when the 103 calls are replayed through it (2026-11-03).
- The same hook checks the agent's report before the agent hands it back. Each Evidence line must be the cited line
  of the cached page, and each Sources URL the page's own URL, so a quote or URL that the model typed wrong goes back to
  the agent with the text as it is on the page. Outside those two blocks, a `[n:line]` reference must name a line in
  Evidence, and a quote right before it must be on that line; a `[n]` source or a cache path there is sent back.
  Other text, quoted or not, is prose, and the hook cannot check it. Over 398 saved reports, these rules send back 8,
  each a report that changed the `--quote` output.
  On the 10 benchmark questions, 3 rounds, the hook sent no quote back in 30 runs and all 30 answers were right. The
  report with the wrong quote from 4 November is sent back when it is replayed through the hook (2026-11-04).
- The hook reads the cached page when the agent hands its report back. If another session fetches the same page
  again in that time and the page changed, a correct quote can be sent back. The check runs only when Claude Code
  gives the agent its hand-back tool (`SubagentHandback`); without that tool, the report comes back unchecked.
- For a `--project` install, Claude Code runs the hook only in a folder that you trust. In a folder that you did
  not trust, for example under `claude -p`, the agent runs without the hook (measured 2026-11-03). A user install,
  the default, runs the hook in every folder.
