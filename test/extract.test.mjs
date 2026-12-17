// The in-page extract in real headless Chromium, on fixture HTML: no network, since the stub answers every request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SCRIPT, withStub } from './harness.mjs';

const REAL = pathToFileURL(join(dirname(SCRIPT), 'node_modules/playwright-core/index.mjs')).href;
// The real browser with every request answered from HTML, and waits that advance the clock, so the 20 s render wait costs nothing.
const STUB = `import { chromium as real } from ${JSON.stringify(REAL)};
const html = JSON.parse(process.env.HTML), now = Date.now;
let skew = 0;
Date.now = () => now() + skew;
export const chromium = { launch: async o => { const b = await real.launch(o); return { close: () => b.close(), newPage: async () => {
  const p = await b.newPage();
  await p.route('**/*', r => { const u = r.request().url(), js = r.request().resourceType() === 'script'; if (js) console.error('asked ' + u);
    return r.fulfill({ contentType: js ? 'text/javascript' : 'text/html', body: js ? '' : html[u] ?? '<html></html>' }); });
  p.waitForTimeout = async ms => { skew += ms; };
  return p;
} }; } };`;
const fetched = (url, html, more = {}) => {
  const r = withStub(STUB, { HTML: JSON.stringify({ [url]: html, ...more }) }, null, url), file = r.out.match(/ -> (\S+)/)?.[1];
  return { ...r, file: file && join(r.cache, file), text: file ? readFileSync(join(r.cache, file), 'utf8') : '' };
};
const para = (n, word) => Array.from({ length: n }, () => `<p>${`${word} `.repeat(20)}</p>`).join('');
const BLOG = 'https://admin.salesforce.com/blog/2025/a-post';

test('a Help page links itself with &language= added: that link is left out, another article stays', () => {
  const url = 'https://help.salesforce.com/s/articleView?id=sf.x.htm&type=5';
  const r = fetched(url, `<title>X</title><div class="slds-text-longform">${para(3, 'article')}
    <a href="/s/articleView?id=sf.x.htm&type=5&language=en_US">This page</a><a href="/s/articleView?id=sf.y.htm&type=5">Other</a></div>`);
  assert.ok(r.file, r.out + r.err);
  const links = readFileSync(`${r.file}.links.txt`, 'utf8');
  assert.match(links, /id=sf\.y\.htm/, r.out + r.err);
  assert.doesNotMatch(links, /id=sf\.x\.htm/);
});

test('the encoded slashes in a Help script path are encoded twice, on a redirect to Help too', () => {
  // Help loads the article with scripts whose path holds JSON; a proxy that decodes %2F gets a 400 and a blank page.
  const help = 'https://help.salesforce.com/s/articleView?id=sf.x.htm&type=5', atlas = 'https://developer.salesforce.com/docs/atlas.en-us.x.meta/x/y.htm';
  const article = `<title>X</title><script src="/s/sfsites/l/%7Ba%2Fb%2fc%7D/app.js?u=%2Fs"></script><script src="/s/other%2Fpath.js"></script>
    <script src="https://developer.salesforce.com/s/sfsites/l/a%2Fb.js"></script><div class="slds-text-longform">${para(3, 'article')}</div>`;
  for (const [url, more] of [[help, {}], [atlas, { [help]: article }]]) {
    const r = fetched(url, url === help ? article : `<script>location.href = ${JSON.stringify(help)}</script>`, more);
    const asked = r.err.match(/(?<=^asked https:\/\/).+$/gm);
    assert.deepEqual(asked, ['help.salesforce.com/s/sfsites/l/%7Ba%252Fb%252Fc%7D/app.js?u=%2Fs', 'help.salesforce.com/s/other%2Fpath.js',
      'developer.salesforce.com/s/sfsites/l/a%2Fb.js'], r.out + r.err);
    assert.match(r.text, /article/, r.out + r.err); // and the page is read and saved, from either address
  }
});

test('with no known container the fallback takes the block with the most text, outside nav', () => {
  const r = fetched(BLOG, `<title>Post</title><script>
    customElements.define('site-menu', class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = ${JSON.stringify(para(30, 'menuitem'))}; } });
    </script><nav>${para(30, 'navlink')}<site-menu></site-menu></nav><div hidden>${para(30, 'hiddenword')}</div><div>${para(2, 'sidebar')}</div><div>${para(13, 'prose')}</div>`);
  assert.match(r.out, /\[fallback\]/, r.out + r.err);
  assert.match(r.text, /prose/);
  assert.doesNotMatch(r.text, /navlink|menuitem|hiddenword|sidebar/);
  assert.equal(existsSync(`${r.file}.fallback`), true);
});

test('a listing of article cards is read whole, each card once, not as its first card', () => {
  // Admin topic, tag and author pages: cards spread over several parents, no <main>, an article nested in one card.
  const card = w => `<article><h2>${w} post</h2>${para(1, w)}</article>`;
  const r = fetched('https://admin.salesforce.com/automation', `<title>Automation</title><div>${card('alpha')}${card('beta')}</div>
    <div><article><h2>gamma post</h2>${para(1, 'gamma')}<article>${para(1, 'inner')}</article></article></div>`);
  assert.match(r.out, /\[article\]/, r.out + r.err);
  for (const w of ['alpha', 'beta', 'gamma']) assert.match(r.text, new RegExp(`${w} post`), r.text);
  assert.equal(r.text.match(/inner/g).length, 20, r.text); // the nested article is read with its card, not again on its own
});

test('a post with related-post article cards is read as the post, and a hidden card is never read', () => {
  const r = fetched(BLOG, `<title>Post</title><article style="display:none">${para(3, 'hiddenpromo')}</article><article>${para(14, 'postword')}</article>
    <aside><article>${para(1, 'relatedone')}</article><article>${para(1, 'relatedtwo')}</article></aside>`);
  assert.match(r.text, /postword/, r.out + r.err);
  assert.doesNotMatch(r.text, /related|hiddenpromo/, r.text); // one long article holds most of the text: a post, not a listing
  const list = fetched('https://admin.salesforce.com/automation', `<title>A</title><article>${para(1, 'cardone')}</article>
    <article>${para(1, 'cardtwo')}</article><article style="display:none">${para(1, 'hiddencard')}</article>`);
  assert.match(list.text, /cardone[\s\S]*cardtwo/, list.out + list.err);
  assert.doesNotMatch(list.text, /hiddencard/, list.text);
  const hidden = fetched(BLOG, `<title>P</title><article style="display:none">${para(3, 'hiddenonly')}</article><article>Short.</article>`);
  assert.doesNotMatch(hidden.text, /hiddenonly/, hidden.out); // the visible cards are too short: never the hidden one
  // A listing with a featured card is still a listing: every card is read.
  const featured = fetched('https://admin.salesforce.com/automation', `<title>A</title><article>${para(1, 'cardone')}</article>
    <article>${para(8, 'bigcard')}</article><article>${para(1, 'cardthree')}</article>`);
  assert.match(featured.text, /cardone[\s\S]*bigcard[\s\S]*cardthree/, featured.text);
});

test('a block under the 1,500 character floor is a shell, not a page', () => {
  const r = fetched(BLOG, `<title>Post</title><div>${para(12, 'prose')}</div>`);
  assert.match(r.out, /not saved: shell, login or missing page/, r.out + r.err);
});

test('text in a shadow root is read, in order, and a hidden element is not', () => {
  const r = fetched('https://developer.salesforce.com/docs/atlas.en-us.api_meta.meta/api_meta/real.htm', `<title>T</title><script>
    customElements.define('doc-content', class extends HTMLElement { connectedCallback() {
      this.attachShadow({ mode: 'open' }).innerHTML = '<p>First shadow line</p><p style="display:none">Hidden line</p><pre>  indented code</pre>'; } });
    </script><doc-content></doc-content>`);
  assert.match(r.out, /\[doc-content\]/, r.out + r.err);
  assert.match(r.text, /First shadow line[\s\S]*  indented code/);
  assert.doesNotMatch(r.text, /Hidden line/);
});
