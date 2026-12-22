// The site check's drift rule, offline: importing the module fetches nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HELP_CHILD, HELP_INDEX, URLS, check, drifted, judge, moved, newIndexes, parse, PIN_HEADING, report, unpinned, products, retry, targets, unfit } from '../site-check/site-check.mjs';
import { tempDir } from './harness.mjs';

const page = { status: 200, chars: 5000, kinds: '.slds-text-longform', saved: true };

test('the same read is not drift, and a length inside the band is not either', () => {
  assert.equal(drifted(page, { ...page }), false);
  assert.equal(drifted(page, { ...page, chars: 6000 }), false);
});

test('a new container, status or saved state is drift, and so is any fallback read', () => {
  assert.equal(drifted(page, { ...page, kinds: 'main' }), true);
  assert.equal(drifted(page, { ...page, status: 0 }), true);
  assert.equal(drifted(page, { ...page, saved: false }), true);
  const fb = { ...page, kinds: 'fallback' };
  assert.equal(drifted(fb, { ...fb }), true); // even against a baseline that recorded one
  assert.equal(drifted(page, undefined), true);
});

test('a saved page outside the length band is drift; a refused shell of any length is not', () => {
  assert.equal(drifted(page, { ...page, chars: 2000 }), true);
  const shell = { status: 200, chars: 412, kinds: 'body', saved: false };
  assert.equal(drifted(shell, { ...shell, chars: 55 }), false);
});

test('a URL the baseline does not hold is drift, not a crash', () => {
  assert.equal(drifted(undefined, page), true);
});

test('a fallback read, a failed fetch or an unsaved article is no baseline; a page meant to be refused is', () => {
  const u = 'https://help.salesforce.com/s/articleView?id=001096524&type=1';
  assert.equal(unfit(page, u), false);
  assert.equal(unfit({ ...page, kinds: 'fallback' }, u), true);
  assert.equal(unfit({ status: 0, chars: 30, kinds: '', saved: false }, u), true);
  const shell = { status: 200, chars: 600, kinds: 'body', saved: false };
  assert.equal(unfit(shell, u), true); // Help's outage page in place of a real article
  assert.equal(unfit(shell, 'https://developer.salesforce.com/docs/apis'), false);
  // a missing atlas topic now answers 404 and is not saved, which is the result it must keep giving
  const missing = { status: 404, chars: 38, kinds: 'body redirected twin failed:', saved: false };
  assert.equal(unfit(missing, 'https://developer.salesforce.com/docs/atlas.en-us.apexcode.meta/apexcode/apex_no_such_topic_xyz.htm'), false);
});

test('a component page whose Specification tab did not render is drift', () => {
  const u = 'https://developer.salesforce.com/docs/platform/lightning-component-reference/guide/lightning-button.html?type=Specification';
  const at = note => parse([u], `200 14675 /docs/platform/lightning-component-reference/guide/lightning-button.md ${note} -> a.md`)[u];
  assert.equal(drifted(at('[specification]'), at('[specification]')), false);
  assert.equal(drifted(at('[specification]'), at('[nospec: no table]')), true);
  assert.deepEqual([unfit(at('[nospec: no table]'), u), unfit(at('[specification]'), u)], [true, false]); // never a baseline
});

test('a raw line is matched back to its URL, including the .md copy fetched in its place', () => {
  const urls = ['https://help.salesforce.com/apex/Help_SiteMapIndexExternal?producttype=ai',
    'https://developer.salesforce.com/docs/commerce/commerce-api/references/shopper-baskets?meta=getBasket',
    'https://developer.salesforce.com/docs/commerce/commerce-api/references/shopper-baskets',
    'https://v1.lightningdesignsystem.com/components/toast/',
    'https://developer.salesforce.com/docs/platform/lightning-component-reference/guide/lightning-button.html?type=Specification'];
  const got = parse(urls, [
    '200 3137 /apex/Help_SiteMapIndexExternal?producttype=ai -> help.salesforce.com/x.txt',
    '200 9000 /docs/commerce/commerce-api/references/shopper-baskets.md -> developer.salesforce.com/x.md',
    '200 14820 https://developer.salesforce.com/docs/commerce/commerce-api/references/shopper-baskets?meta=getBasket [doc-amf-reference] -> developer.salesforce.com/y.txt',
    '200 5779 https://v1.lightningdesignsystem.com/components/toast/ [main] -> v1.lightningdesignsystem.com/x.txt',
    '200 12984 /docs/platform/lightning-component-reference/guide/lightning-button.md -> developer.salesforce.com/z.md',
  ].join('\n'));
  assert.deepEqual(Object.keys(got).sort(), [...urls].sort());
  assert.equal(got[urls[2]].chars, 9000); // the bare page's .md copy, not its ?meta= sibling
  assert.equal(got[urls[3]].kinds, 'main');
  assert.equal(got[urls[4]].chars, 12984); // a ?type= tab is read as its page's .md
});

test('a page still on the outage page after 1 minute is fetched again 3 minutes later', async () => {
  const outage = { status: 200, chars: 249, kinds: 'body', saved: false }, waits = [], reads = [outage, page];
  const { bad } = await retry({ a: page }, { a: outage }, ['a'], () => ({ a: reads.shift() }), ms => waits.push(ms));
  assert.deepEqual(waits, [60000, 180000]);
  assert.deepEqual(bad, []);
});

test('a retry stops once nothing drifts, and a URL with no result line stays drifted', async () => {
  const outage = { status: 200, chars: 249, kinds: 'body', saved: false }, waits = [];
  const fixed = await retry({ a: page }, { a: outage }, ['a'], () => ({ a: page }), ms => waits.push(ms));
  assert.deepEqual([waits, fixed.bad], [[60000], []]);
  const lost = await retry({ a: page }, { a: outage }, ['a'], () => ({}), () => {});
  assert.deepEqual(lost.bad, ['a']);
});

test('an index new in llms.txt is retried and judged on reading, other URLs on the baseline', async () => {
  const D = 'https://developer.salesforce.com/docs', N = `${D}/llms-new.txt`, idx = { status: 200, chars: 900, kinds: '', saved: true, guides: ['/docs/x/guide'] };
  const llms = { indexes: ['/docs/llms-platform.txt', '/docs/llms-old.txt', '/docs/llms-new.txt', 'https://architect.salesforce.com/llms-x.txt'] };
  const fresh = newIndexes(llms, [...URLS, `${D}/llms-old.txt`]);
  assert.deepEqual(fresh, [N]); // not one the baseline holds, nor one on another host
  const check = (now, refetch = () => ({}), waits = []) => retry({ a: page }, now, ['a', ...fresh], refetch, () => {}, waits, judge({ a: page }, fresh));
  const missing = { status: 404, chars: 12882, kinds: '', saved: false };
  assert.deepEqual((await check({ a: page, [N]: idx })).bad, []);
  assert.deepEqual((await check({ a: page, [N]: missing })).bad, [N]);
  assert.deepEqual((await check({ a: page, [N]: { ...idx, guides: [] } })).bad, [N]);
  assert.deepEqual((await check({ a: page })).bad, [N]); // no result line
  assert.deepEqual((await check({ a: { ...page, kinds: 'main' }, [N]: idx })).bad, ['a']); // the baseline still rules the rest
  assert.deepEqual((await check({ a: page, [N]: missing }, () => ({ [N]: idx }), [60000])).bad, []); // retried like any other page
  assert.deepEqual(newIndexes({ indexes: null }, URLS), []); // an unreadable llms.txt is already its own drift
});

test('a daily check reads the indexes new to llms.txt and fails only on an unreadable one', async () => {
  const L = 'https://developer.salesforce.com/docs/llms.txt', N = 'https://developer.salesforce.com/docs/llms-new.txt';
  const base = { ...Object.fromEntries(URLS.map(u => [u, page])), [L]: { ...page, indexes: ['/docs/llms-platform.txt'] } };
  const today = { ...base, [L]: { ...page, indexes: ['/docs/llms-platform.txt', '/docs/llms-new.txt'] } };
  const idx = { status: 200, chars: 900, kinds: '', saved: true, guides: ['/docs/x/guide'] }, missing = { status: 404, chars: 12882, kinds: '', saved: false };
  const site = pages => urls => Object.fromEntries(urls.filter(u => pages[u]).map(u => [u, pages[u]]));
  const ok = await check(base, site({ ...today, [N]: idx }), () => {});
  assert.deepEqual([ok.fresh, ok.bad], [[N], []]);
  assert.deepEqual((await check(base, site({ ...today, [N]: missing }), () => {})).bad, [N]);
  assert.deepEqual((await check(base, site(base), () => {})).fresh, []); // nothing new, nothing extra fetched
  // An outage read of llms.txt hides the new index until the retry heals it; it is still read.
  let calls = 0; const healing = urls => site({ ...today, [N]: missing, ...(calls++ ? {} : { [L]: { ...page, indexes: null } }) })(urls);
  const late = await check(base, healing, () => {});
  assert.deepEqual([late.fresh, late.bad], [[N], [N]]);
});

test('a green run lists what the baseline does not pin, a new index once', () => {
  const D = 'https://developer.salesforce.com/docs', L = `${D}/llms.txt`, X = `${D}/llms-x.txt`;
  const base = { [L]: { ...page, indexes: ['/docs/llms-x.txt'] }, [X]: { ...page, guides: ['/docs/a/guide'] }, p: page };
  const same = { ...base };
  assert.deepEqual(unpinned(base, same, [L, X, 'p']), []); // nothing new, no pin issue
  const grown = { ...base, [L]: { ...page, indexes: ['/docs/llms-new.txt', '/docs/llms-x.txt'] }, [X]: { ...page, guides: ['/docs/a/guide', '/docs/b/guide'] } };
  assert.deepEqual(unpinned(base, grown, [L, X, 'p']), [`- ${L}: +/docs/llms-new.txt`, `- ${X}: +/docs/b/guide`]);
  const shrunk = { ...base, [X]: { ...page, guides: [] } };
  assert.deepEqual(unpinned(base, shrunk, [L, X, 'p']), []); // a drop is drift, never something to pin
});

test('the pin section appears only on a green run with additions, under the heading the workflow greps for', () => {
  const D = 'https://developer.salesforce.com/docs', X = `${D}/llms-x.txt`, base = { [X]: { ...page, guides: ['/docs/a/guide'] } };
  const grown = { [X]: { ...page, guides: ['/docs/a/guide', '/docs/b/guide'] } };
  assert.match(report(base, { urls: [X], fresh: [], now: grown, bad: [] }, ''), new RegExp(`^${PIN_HEADING}$`, 'm'));
  assert.doesNotMatch(report(base, { urls: [X], fresh: [], now: base, bad: [] }, ''), /Not in the baseline/);
  assert.doesNotMatch(report(base, { urls: [X], fresh: [], now: grown, bad: [X] }, ''), /Not in the baseline/); // a red run is the failure issue
  const yml = readFileSync(new URL('../.github/workflows/site-check.yml', import.meta.url), 'utf8');
  assert.ok(yml.includes(`grep -qx '${PIN_HEADING}' report.md`), 'site-check.yml greps for PIN_HEADING as a whole line');
});

test('a saved Help article whose sidecar holds no article links is drift, and never a baseline', () => {
  const out = mkdtempSync(join(tmpdir(), 'site-check-test-')), u = 'https://help.salesforce.com/s/articleView?id=a.htm&type=5';
  mkdirSync(join(out, 'help.salesforce.com/s'), { recursive: true });
  const line = '200 5000 https://help.salesforce.com/s/articleView?id=a.htm&type=5 [.slds-text-longform] -> help.salesforce.com/s/a.txt';
  writeFileSync(join(out, 'help.salesforce.com/s/a.txt.links.txt'), '/s/articleView?id=b.htm&language=en_US&type=5 B\n/s/articleView?language=en_US&id=c.htm&type=5 C\n/s/login Log in\n');
  const good = parse([u], line, out)[u];
  assert.equal(good.links, 2); // the id first or after language
  assert.equal(drifted(page, good), false);
  writeFileSync(join(out, 'help.salesforce.com/s/a.txt.links.txt'), '/s/login Log in\n/s/products Products\n');
  const navOnly = parse([u], line, out)[u];
  assert.deepEqual([navOnly.links, drifted(page, navOnly), unfit(navOnly, u)], [0, true, true]);
  assert.equal(parse([u], line, join(out, 'missing'))[u].links, 0); // no sidecar at all
  assert.equal(parse([u], line)[u].links, undefined); // no out dir: the parse tests above are unchanged
  rmSync(out, { recursive: true, force: true });
});

test('an async refetch is merged by its result, not its Promise', async () => {
  const outage = { status: 200, chars: 249, kinds: 'body', saved: false };
  const { bad } = await retry({ a: page }, { a: outage }, ['a'], async () => ({ a: page }), () => {});
  assert.deepEqual(bad, []);
});

test('a sidecar that cannot be read is an error, not 0 article links', () => {
  const out = mkdtempSync(join(tmpdir(), 'site-check-test-')), u = 'https://help.salesforce.com/s/articleView?id=a.htm&type=5';
  mkdirSync(join(out, 'help.salesforce.com/s/a.txt.links.txt'), { recursive: true }); // a directory: EISDIR on read
  const line = '200 5000 https://help.salesforce.com/s/articleView?id=a.htm&type=5 [.slds-text-longform] -> help.salesforce.com/s/a.txt';
  try { assert.throws(() => parse([u], line, out), { code: 'EISDIR' }); }
  finally { rmSync(out, { recursive: true, force: true }); }
});

// A copy of the check beside a fake fetch-docs, which writes one Help page's sidecar and its result line, and fails while a 'fail' file exists.
const FAKE = `import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const out = process.argv[process.argv.indexOf('--out') + 1], url = process.argv.at(-1);
if (existsSync(new URL('fail', import.meta.url))) { console.error('BLOCKED: no browser'); process.exit(3); }
mkdirSync(join(out, 'help'), { recursive: true });
writeFileSync(join(out, 'help/a.txt.links.txt'), '/s/articleView?id=b.htm&type=5 B\\n');
console.log('200 5000 ' + url + ' [.slds-text-longform] -> help/a.txt');`;
const copy = async () => {
  const dir = tempDir('sf-docs-check-');
  mkdirSync(join(dir, 'site-check'));
  copyFileSync(join(dirname(fileURLToPath(import.meta.url)), '../site-check/site-check.mjs'), join(dir, 'site-check/site-check.mjs'));
  writeFileSync(join(dir, 'fetch-docs.mjs'), FAKE);
  return { dir, ...await import(pathToFileURL(join(dir, 'site-check/site-check.mjs')).href) };
};
const HELP = 'https://help.salesforce.com/s/articleView?id=a.htm&type=5';

test('a run hands parse its out dir, so a Help page counts its article links', async () => {
  const { run } = await copy();
  assert.equal(run([HELP])[HELP].links, 1);
});

test('a run with no URLs starts no fetch, and the check fetches URLS plus the indexes llms.txt lists', async () => {
  const { dir, run, failure } = await copy();
  rmSync(join(dir, 'fetch-docs.mjs')); // a started fetch would fail on the missing script
  assert.deepEqual([run([]), failure()], [{}, '']);
  assert.deepEqual(targets({ indexes: ['/docs/llms-platform.txt', '/docs/llms-x.txt'] }), [...URLS, 'https://developer.salesforce.com/docs/llms-x.txt']);
  assert.deepEqual(targets(undefined), URLS);
});

test('a later run that fetches cleanly drops the failure the first one recorded', async t => {
  const { dir, run, failure } = await copy();
  t.mock.method(console, 'error', () => {});
  writeFileSync(join(dir, 'fail'), '');
  run([HELP]);
  assert.match(failure(), /BLOCKED: no browser/);
  rmSync(join(dir, 'fail'));
  run([HELP]);
  assert.equal(failure(), '');
});

test('a redirect that lands on a different page is drift, though kinds and size match', () => {
  const u = 'https://developer.salesforce.com/docs/atlas.en-us.x.meta/x/topic.htm';
  const at = to => parse([u], `200 1203 ${u} [twin /docs/p/${to}.md] [redirected https://developer.salesforce.com/docs/p/${to}.html] -> a.txt`)[u];
  const was = at('object-topic');
  assert.equal(was.to, 'https://developer.salesforce.com/docs/p/object-topic.html');
  assert.equal(drifted(was, at('object-topic')), false);
  assert.equal(drifted(was, at('sforce-api-objects-list')), true);
  assert.equal(parse([u], `200 5000 ${u} [div.body] -> a.txt`)[u].to, undefined); // no redirect, no field
  // Help can add a language or a fragment to the same article: only host, path and ?id= name the page, as fetch-docs' sameDoc reads it.
  const help = to => ({ ...was, to });
  assert.equal(drifted(help('https://help.salesforce.com/s/articleView?id=a.htm&type=5'), help('https://help.salesforce.com/s/articleView?id=a.htm&type=5&language=en_US#top')), false);
  assert.equal(drifted(help('https://help.salesforce.com/s/articleView?id=a.htm&type=5'), help('https://help.salesforce.com/s/articleView?id=b.htm&type=5')), true);
  // A trailing slash or the scheme does not move a page, and a bad URL is drift, not a crash.
  assert.equal(drifted(help('https://developer.salesforce.com/docs/p/x.html'), help('http://developer.salesforce.com/docs/p/x.html/')), false);
  assert.equal(drifted(help('not a url'), help('https://developer.salesforce.com/docs/p/x.html')), true);
});

test('an index dropped from llms.txt is drift, one added or a new description is not', () => {
  const out = tempDir('site-check-test-'), u = 'https://developer.salesforce.com/docs/llms.txt';
  mkdirSync(join(out, 'developer.salesforce.com/docs'), { recursive: true });
  const read = text => { writeFileSync(join(out, 'developer.salesforce.com/docs/llms.txt'), text);
    return parse([u], '200 16755 /docs/llms.txt -> developer.salesforce.com/docs/llms.txt', out)[u]; };
  const was = read('- [Apex](https://developer.salesforce.com/docs/llms-apex.txt): Apex\n- [LWC](/docs/llms-lwc.txt): LWC\n');
  assert.deepEqual(was.indexes, ['/docs/llms-apex.txt', '/docs/llms-lwc.txt']);
  assert.equal(drifted(was, read('- [LWC](/docs/llms-lwc.txt): Lightning Web Components\n- [Apex](https://developer.salesforce.com/docs/llms-apex.txt): The Apex guide\n')), false);
  assert.equal(drifted(was, read('- [Apex](/docs/llms-apex.txt)\n- [LWC](/docs/llms-lwc.txt)\n- [Obj](/docs/llms-platform-obj.txt)\n')), false);
  assert.equal(drifted(was, read('- [Apex](/docs/llms-apex.txt)\n')), true);
  assert.equal(moved(was, read('- [Apex](/docs/llms-apex.txt)\n- [Obj](/docs/llms-platform-obj.txt)\n')), '+/docs/llms-platform-obj.txt -/docs/llms-lwc.txt');
  const none = read('# Salesforce Developers\n');
  assert.deepEqual([none.indexes, unfit(none, u)], [[], true]); // an index list gone empty is never a baseline
  // A nested or other-host index counts too, each under its own name.
  assert.deepEqual(read('[a](/docs/platform/lwc/llms-lwc.txt) [b](https://architect.salesforce.com/llms-arch.txt)').indexes,
    ['/docs/platform/lwc/llms-lwc.txt', 'https://architect.salesforce.com/llms-arch.txt']);
  // Only developer llms.txt lists indexes; a missing saved copy is a local failure, not 54 removed indexes.
  assert.equal(parse(['https://architect.salesforce.com/llms.txt'], '200 900 /llms.txt -> architect.salesforce.com/llms.txt', out)['https://architect.salesforce.com/llms.txt'].indexes, undefined);
  const gone = parse([u], '200 16755 /docs/llms.txt -> developer.salesforce.com/docs/gone.txt', out)[u];
  assert.deepEqual([gone.indexes, drifted(was, gone), unfit(gone, u), moved(was, gone)], [null, true, true, '']); // drift, never 54 removals
  assert.deepEqual(read('[a](http://developer.salesforce.com/docs/llms-apex.txt) [b](/docs/llms-lwc.txt)').indexes, was.indexes); // one index, any scheme
});

test('a guide dropped from a product index is drift, a guide added or a page changed is not', () => {
  const out = tempDir('site-check-test-'), u = 'https://developer.salesforce.com/docs/llms-x.txt';
  mkdirSync(join(out, 'developer.salesforce.com/docs'), { recursive: true });
  const read = text => { writeFileSync(join(out, 'developer.salesforce.com/docs/llms-x.txt'), text);
    return parse([u], '200 900 /docs/llms-x.txt -> developer.salesforce.com/docs/llms-x.txt', out)[u]; };
  const D = 'https://developer.salesforce.com/docs';
  const was = read(`- [A](${D}/platform/connect-rest-api/guide/a.md)\n- [B](${D}/atlas.en-us.apexcode.meta/apexcode/b.htm)\n`);
  assert.deepEqual(was.guides, ['/docs/atlas.en-us.apexcode.meta', '/docs/platform/connect-rest-api/guide']);
  // Another page, or a page gone, in a guide already listed is not drift, and nor is a guide added.
  assert.equal(drifted(was, read(`- [A](${D}/platform/connect-rest-api/guide/c.md#x)\n- [B](${D}/atlas.en-us.apexcode.meta/apexcode/d.htm)\n`)), false);
  const grown = read(`- [A](${D}/platform/connect-rest-api/guide/a.md)\n- [B](${D}/atlas.en-us.apexcode.meta/apexcode/b.htm)\n- [U](${D}/platform/user-interface/guide/u.md)\n`);
  assert.deepEqual([drifted(was, grown), moved(was, grown)], [false, '+/docs/platform/user-interface/guide']);
  const dropped = read(`- [A](${D}/platform/connect-rest-api/guide/a.md)\n- [U](${D}/platform/user-interface/guide/u.md)\n`);
  assert.deepEqual([drifted(was, dropped), moved(was, dropped)], [true, '+/docs/platform/user-interface/guide -/docs/atlas.en-us.apexcode.meta']);
  // A relative link counts as its absolute form does, as llms.txt's own index links do.
  assert.deepEqual(read(`- [R](/docs/platform/connect-rest-api/guide/r.md)\n- [B](${D}/atlas.en-us.apexcode.meta/apexcode/b.htm)\n`).guides, was.guides);
  // A product one folder under /docs (mytrust-api) is one guide, so its next page is not drift either.
  const short = read(`- [O](${D}/mytrust-api/overview.md)\n`);
  assert.deepEqual([short.guides, drifted(short, read(`- [O](${D}/mytrust-api/overview.md)\n- [N](${D}/mytrust-api/new.md)\n`))], [['/docs/mytrust-api'], false]);
  const none = read('# Index\n'); // a prose-only or emptied index is never a baseline
  assert.deepEqual([none.guides, unfit(none, u)], [[], true]);
  const gone = parse([u], '200 900 /docs/llms-x.txt -> developer.salesforce.com/docs/gone.txt', out)[u];
  assert.deepEqual([gone.guides, drifted(was, gone), unfit(gone, u), moved(was, gone)], [null, true, true, '']);
  // llms.txt itself pins indexes, not guides; each index it lists becomes a URL unless URLS already fetches it.
  assert.equal(parse([`${D}/llms.txt`], '200 900 /docs/llms.txt -> developer.salesforce.com/docs/llms-x.txt', out)[`${D}/llms.txt`].guides, undefined);
  assert.deepEqual(products({ indexes: ['/docs/llms-platform.txt', '/docs/llms-x.txt', 'https://architect.salesforce.com/llms-y.txt'] }), [`${D}/llms-x.txt`]);
});

test('every llms index the agent prompt names by path is in the site check', async () => {
  const { readFileSync } = await import('node:fs');
  const prompt = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../agents/sf-docs.md'), 'utf8');
  const named = [...new Set(prompt.match(/(?:developer|architect)\.salesforce\.com\/[\w./-]*llms[\w-]*\.txt/g))];
  assert.ok(named.length >= 8, `only ${named.length} index paths found in the prompt`); // the regex still matches
  assert.deepEqual(named.filter(p => !URLS.includes(`https://${p}`)), []);
});

test('the Help sitemap index must keep listing the child sitemap the check fetches', () => {
  const out = tempDir('site-check-test-'), u = HELP_INDEX, raw = new URL(u).pathname + new URL(u).search;
  const file = 'help.salesforce.com/apex/Help_SiteMapIndexExternal_producttype_ai.txt';
  mkdirSync(join(out, 'help.salesforce.com/apex'), { recursive: true });
  const as = f => { const x = new URL(HELP_CHILD); f(x); return x.href; }, enc = (s, e = '&#38;') => s.replaceAll('&', e);
  const loc = n => `<loc>${enc(as(x => x.searchParams.set('page', n)))}\n    </loc>`, child = `<loc>${enc(HELP_CHILD)}\n    </loc>`;
  const read = text => { writeFileSync(join(out, file), text);
    return parse([u], `200 3137 ${raw} -> ${file}`, out)[u]; };
  const was = read(`${child}\n${loc(2)}\n`);
  assert.equal(was.lists, true);
  // Read as fetch-docs reads a <loc>: either entity, whitespace inside the tag; the scheme and query order do not count.
  assert.equal(read(`<loc>\n  ${enc(HELP_CHILD, '&amp;')}</loc>`).lists, true);
  const swapped = as(x => { x.protocol = 'http:'; x.search = new URLSearchParams([...x.searchParams].reverse()).toString(); });
  assert.equal(read(`<loc>${enc(swapped)}</loc>`).lists, true);
  assert.equal(read(`${loc(10)}\n`).lists, false); // another page (a near miss) is not the child
  assert.equal(read(`<loc>bulk</loc>\n${loc(2)}`).lists, false); // a junk <loc> is not the child, and no crash
  assert.equal(drifted(was, read(`${child}\n${loc(2)}\n${loc(3)}\n`)), false); // a new page is growth, not drift
  const renamed = read(`<loc>${enc(as(x => { x.pathname += 'V2'; }))}</loc>\n`.repeat(2));
  assert.deepEqual([renamed.lists, drifted(was, renamed), unfit(renamed, u)], [false, true, true]);
  const outage = read('<html>Help is down for maintenance</html>'); // no <loc> at all: an outage, not a rename
  assert.deepEqual([outage.lists, drifted(was, outage), unfit(outage, u)], [0, true, true]); // not null: a missing file
  const gone = parse([u], `200 3137 ${raw} -> help.salesforce.com/gone.txt`, out)[u];
  assert.deepEqual([gone.lists, drifted(was, gone), unfit(gone, u)], [null, true, true]);
});

test('an index that lists its pages again under an API version keeps its size', () => {
  const out = tempDir('sf-docs-versions-'), u = 'https://developer.salesforce.com/docs/llms-x.txt', f = 'developer.salesforce.com/docs/llms-x.txt';
  const list = v => Array.from({ length: 9 }, (_, i) => `- [T${i}](https://developer.salesforce.com/docs/p/g/references/r/${v}t${i}.md)\n`).join('');
  const read = text => { mkdirSync(dirname(join(out, f)), { recursive: true }); writeFileSync(join(out, f), text); return parse([u], `200 ${text.length} /docs/llms-x.txt -> ${f}`, out)[u]; };
  const was = read(list('')), doubled = read(list('') + list('v68.0/'));
  assert.equal(doubled.chars, was.chars);
  assert.equal(drifted(was, doubled), false);
  // Pages listed only at one version count: losing them is drift.
  const only = read(`- [A](https://developer.salesforce.com/docs/p/g/references/r/a.md)\n${list('v67.0/')}`);
  assert.equal(drifted(only, read('- [A](https://developer.salesforce.com/docs/p/g/references/r/a.md)\n')), true);
});
