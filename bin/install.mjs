#!/usr/bin/env node
// npx sf-docs-agent [--project] [--yes]: install the sf-docs subagent for Claude Code.
// The runtime (script, playwright-core, cache home) is always user-level; only the agent file follows the scope.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, execSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline/promises';

const pkg = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const configIn = home => process.env.CLAUDE_CONFIG_DIR || join(home, '.claude');
const config = configIn(homedir());
const project = process.argv.includes('--project');
// Where the hook's "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" looks: $HOME first, since on Windows homedir() is USERPROFILE.
const runtime = join(configIn(process.env.HOME || homedir()), 'sf-docs');
const agents = project ? resolve('.claude', 'agents') : join(config, 'agents');

mkdirSync(runtime, { recursive: true });
cpSync(join(pkg, 'fetch-docs.mjs'), join(runtime, 'fetch-docs.mjs'));
cpSync(join(pkg, 'guard.mjs'), join(runtime, 'guard.mjs')); // the agent's PreToolUse hook, named in its frontmatter
// A devDependency: npx would otherwise download playwright-core once for the installer and again for the runtime.
const version = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')).devDependencies['playwright-core'];
writeFileSync(join(runtime, 'package.json'),
  JSON.stringify({ private: true, type: 'module', dependencies: { 'playwright-core': version } }, null, 2) + '\n');
console.log(`Installing playwright-core ${version} in ${runtime}`);
// A shell command string: on Windows npm is npm.cmd, which Node only spawns through a shell (CVE-2024-27980),
// and args alongside shell: true are deprecated (DEP0190). The args are constants, so nothing needs quoting.
try {
  execSync('npm install --no-audit --no-fund --loglevel=error', { cwd: runtime, stdio: 'inherit' });
} catch {
  // npm has already printed why; the agent is not installed yet, so a rerun starts clean.
  console.error('\nnpm install failed (see above). The agent was not installed. Run the same command again once npm works.');
  process.exit(1);
}
// The browser is the one large download, so it is never fetched without consent (ask, or --yes). Without it the
// script uses an installed Google Chrome; with neither, the agent reports BLOCKED at first use.
const cli = join(runtime, 'node_modules/playwright-core/cli.js');
const starts = async channel => {
  try {
    const { chromium } = await import(pathToFileURL(join(runtime, 'node_modules/playwright-core/index.mjs')).href);
    // The shell keeps Playwright's 180 s: a slow first launch (a malware scan) is not a missing browser.
    await (await chromium.launch({ headless: true, channel, ...(channel && { timeout: 60000 }) })).close();
    return true;
  } catch { return false; } // launch failing is the signal that the browser is missing
};
const ask = async q => {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = await rl.question(q).catch(() => ''); // Ctrl+D or closed input means no
  rl.close();
  return /^y(es)?$/i.test(a.trim());
};
const yes = process.argv.includes('--yes');
let chrome; // probed only when the answer changes what is said: never with --yes until a download fails
if (await starts()) console.log('Headless Chromium is already installed.');
else if (yes || await ask(`Download headless Chromium (about 200 MB)?${(chrome = await starts('chrome')) ? ' Without it, the agent uses your Google Chrome.' : ''} [y/N] `)) {
  try { execFileSync(process.execPath, [cli, 'install', '--only-shell', 'chromium'], { stdio: 'inherit' }); }
  catch {
    const until = (chrome ?? await starts('chrome')) ? ' Until then, the agent uses your Google Chrome.' : '';
    console.error(`\nBrowser download failed (see above).${until} Retry later with:\n  node "${cli}" install --only-shell chromium`);
  }
} else if (chrome ?? await starts('chrome')) console.log('Skipped the browser download: the agent will use your Google Chrome.');
else console.log(`Skipped the browser download. Before first use, run:\n  node "${cli}" install --only-shell chromium`);

// Copied unchanged: the agent names the runtime as "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/sf-docs", which the shell
// expands. rm first: a symlinked agent file would otherwise be written through.
mkdirSync(agents, { recursive: true });
rmSync(join(agents, 'sf-docs.md'), { force: true });
cpSync(join(pkg, 'agents/sf-docs.md'), join(agents, 'sf-docs.md'));
console.log(`Installed agent: ${join(agents, 'sf-docs.md')}\nUse subagent_type "sf-docs". If it is not listed yet, start a new Claude Code session.`);
