#!/usr/bin/env node
/* Runs this repo's own checks, opens the app at phone width, tries to break it, and says what each check showed.
   When something fails, the same check runs on the version this branch started from, so an old failure is never
   blamed on the change. What to run lives in repo.mjs beside this file; this file is the same in every repo.
   Usage: node .claude/skills/verify/verify.mjs [extra page ...] [--from=branch this one started from, when it is not main]
   Exit code: 0 no new failures, 1 new failures, 2 the run did not finish. */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import repo from './repo.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const git = (...a) => execFileSync('git', a, { cwd: HERE, encoding: 'utf8', maxBuffer: 1e8 }).trim();
const ROOT = git('rev-parse', '--show-toplevel');
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-'));
const args = process.argv.slice(2), extraPages = args.filter(a => a.startsWith('/'));
const startedFrom = (args.find(a => a.startsWith('--from=')) || '').slice(7) || repo.base || 'main';
const running = new Set();
let oldCopy = '';

function stop(child) { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ } running.delete(child); }
function cleanUp() {
  running.forEach(stop);
  if (oldCopy) { try { git('worktree', 'remove', '--force', oldCopy); } catch { /* nothing to remove */ } oldCopy = ''; }
}
process.on('exit', cleanUp);
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => process.exit(2));

function start(command, cwd, env = {}) {
  const child = spawn('bash', ['-c', command], { cwd, env: { ...process.env, CI: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  child.text = ''; running.add(child);
  child.stdout.on('data', d => { child.text += d; }); child.stderr.on('data', d => { child.text += d; });
  return child;
}
function run(name, command, cwd, seconds = 300) {
  return new Promise(done => {
    const child = start(command.replaceAll('{out}', OUT), cwd, repo.app ? { NODE_PATH: path.dirname(findPlaywright()) } : {}), began = Date.now();
    const timer = setTimeout(() => { child.text += `\nStopped after ${seconds}s`; stop(child); }, seconds * 1000);
    child.on('close', code => {
      clearTimeout(timer); running.delete(child);
      fs.writeFileSync(path.join(OUT, `${cwd === ROOT ? 'now' : 'before'}-${name.replace(/\W+/g, '-')}.log`), child.text);
      done({ ok: code === 0, text: child.text, seconds: Math.round((Date.now() - began) / 1000) });
    });
  });
}
const plain = t => t.replace(/\u001b\[[0-9;]*m/g, '');
function reason(text) {
  const lines = plain(text).split('\n').map(l => l.trim()).filter(Boolean);
  return (lines.find(l => /^(FAILED|FAIL|not ok|✖|E  )/.test(l)) || lines.find(l => /\berror\b|Error:/i.test(l)) || lines.at(-1) || 'no output').slice(0, 200);
}

async function setUp(dir, from) {
  for (const s of repo.setup || []) {
    const target = path.join(dir, s.missing);
    if (fs.existsSync(target)) continue;
    // The older copy can reuse the installed packages when the files that list them have not changed.
    if (dir !== ROOT && s.listedIn && !git('diff', '--name-only', from, '--', ...s.listedIn.map(f => path.join(ROOT, f)))) {
      // A real copy, because builds get confused by packages that sit outside the folder.
      execFileSync('cp', [process.platform === 'darwin' ? '-Rc' : '-R', path.join(ROOT, s.missing), target]);
      continue;
    }
    const r = await run('setup', s.run, dir, 600);
    if (!r.ok) throw new Error(`Setup failed (${s.run}): ${reason(r.text)}`);
  }
}

async function runChecks(dir, checks) {
  const results = {}, queue = [...checks];
  while (queue.length) {
    // Checks marked "together" do not depend on each other, so neighbours run at the same time.
    const batch = [queue.shift()];
    while (batch[0].together && queue[0]?.together && batch.length < 3) batch.push(queue.shift());
    // Some checks rewrite tracked files. Put those back before the next check reads them.
    const kept = (repo.rewrites || []).map(f => path.join(dir, f)).filter(f => fs.existsSync(f)).map(f => [f, fs.readFileSync(f)]);
    await Promise.all(batch.map(async c => {
      const r = await run(c.name, c.run, dir, c.seconds);
      if (c.count) { const m = plain(r.text).match(c.count); r.count = m ? Number(m[1]) : r.ok ? 0 : NaN; }
      results[c.name] = r;
    }));
    for (const [f, body] of kept) fs.writeFileSync(f, body);
  }
  return results;
}

let browserLibrary = '';
function findPlaywright() {
  if (browserLibrary) return browserLibrary;
  const places = [path.join(ROOT, 'node_modules')];
  try { places.push(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim()); } catch { /* no npm */ }
  const cache = path.join(os.homedir(), '.cache', 'verify-skill');
  places.push(path.join(cache, 'node_modules'));
  const find = () => places.map(p => path.join(p, 'playwright')).find(p => fs.existsSync(p));
  if (!find()) {
    console.log(`Installing Playwright in ${cache} (first run only)`);
    fs.mkdirSync(cache, { recursive: true });
    execFileSync('npm', ['install', '--prefix', cache, '--no-audit', '--no-fund', 'playwright'], { stdio: 'ignore' });
  }
  return browserLibrary = find();
}
function launch() {
  const { chromium } = createRequire(import.meta.url)(findPlaywright());
  const options = { headless: true, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] };
  return chromium.launch(options).catch(() => chromium.launch({ ...options, channel: 'chrome' }));
}

const freePort = () => new Promise((ok, no) => { const s = net.createServer().on('error', no).listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });

/* Anything that sticks out past the screen edge and is not inside a box that scrolls or clips on purpose. */
const spill = () => {
  const w = document.documentElement.clientWidth, bad = [];
  if (document.documentElement.scrollWidth > w + 1) bad.push(`page scrolls sideways: ${document.documentElement.scrollWidth}px wide on a ${w}px screen`);
  for (const el of document.querySelectorAll('body *')) {
    if (bad.length > 3) break;
    if (el.ownerSVGElement) continue;
    const r = el.getBoundingClientRect(), css = getComputedStyle(el);
    if (r.width < 2 || r.height < 2 || r.right <= w + 1 || r.left >= w || css.visibility === 'hidden' || css.position === 'fixed') continue;
    let p = el.parentElement, held = false;
    while (p && p !== document.body) { const o = getComputedStyle(p); if (o.overflowX !== 'visible' || o.position === 'fixed') { held = true; break; } p = p.parentElement; }
    if (!held) bad.push(`${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''} "${(el.textContent || '').trim().slice(0, 30)}" ends at ${Math.round(r.right)}px`);
  }
  return bad.join('; ');
};

async function phone(dir, side) {
  const app = repo.app, results = [], shots = path.join(OUT, 'phone-' + side);
  fs.mkdirSync(shots);
  const port = await freePort(), url = `http://127.0.0.1:${port}`;
  const server = start(app.run.replaceAll('{port}', port).replaceAll('{skill}', HERE).replaceAll('{out}', shots), dir, { PORT: String(port), ...app.env });
  const ready = Date.now() + (app.seconds || 60) * 1000;
  for (;;) {
    try { if ((await fetch(url + (app.ready || '/'), { redirect: 'manual' })).status < 500) break; } catch { /* starting */ }
    if (Date.now() > ready || !running.has(server)) throw new Error(`The app did not start (${side}): ${reason(server.text)}`);
    await new Promise(r => setTimeout(r, 200));
  }
  const browser = await launch();
  async function open(width = 390) {
    const context = await browser.newContext({ viewport: { width, height: 844 }, isMobile: true, hasTouch: true, extraHTTPHeaders: app.headers });
    const page = await context.newPage(), errors = [];
    page.setDefaultTimeout(10000);
    const note = e => { if (!(app.ignore || []).some(i => i.test(e))) errors.push(e.slice(0, 200)); };
    page.on('pageerror', e => note(e.message));
    page.on('console', m => { if (m.type() === 'error') note(`${m.text()} ${m.location().url || ''}`.trim()); });
    page.on('dialog', d => d.dismiss().catch(() => {}));
    if (app.prepare) await app.prepare({ page, context, url });
    const go = async p => {
      await page.goto('about:blank');
      const r = await page.goto(url + p, { waitUntil: 'load' });
      if (app.shows) await page.locator(app.shows).first().waitFor({ timeout: 20000 });
      if (app.busy) await page.locator(app.busy).first().waitFor({ state: 'detached', timeout: 30000 });
      await page.waitForTimeout(app.settle ?? 300);
      return r?.status() ?? 200;
    };
    return { page, context, url, go, spill: () => page.evaluate(spill), errors: () => [...new Set(errors.splice(0))].join('; '), close: () => context.close() };
  }
  const step = async (name, fn) => {
    try { const detail = await fn(); results.push({ name, ok: !detail, detail: detail || '' }); }
    catch (e) { results.push({ name, ok: false, detail: plain(e.message).split('\n')[0] }); }
  };
  const unwell = async t => {
    const words = (await t.page.locator('body').innerText()).trim();
    if (words.length < 20) return 'the page is blank';
    return app.broken && app.broken.test(words) ? `the page shows "${words.match(app.broken)[0]}"` : '';
  };
  const pages = [...new Set([...app.pages, ...extraPages])];

  const layout = async width => {
    const t = await open(width);
    for (const p of pages) await step(`${width}px ${p}`, async () => {
      const status = await t.go(p);
      const found = [status >= 400 ? `answered ${status}` : '', await unwell(t), await t.spill(), t.errors()];
      await t.page.screenshot({ path: path.join(shots, `${width}-${p.replace(/\W+/g, '-').replace(/^-|-$/g, '') || 'home'}.png`) });
      return found.filter(Boolean).join('; ');
    });
    await t.close();
  };
  const tapping = async () => {
    const t = await open();
    const skip = /delete|remove|erase|clear|reset|sign ?out|log ?out|download|export|print|share|connect|install|upload|import|pay|send/i;
    for (const p of pages.slice(0, app.tapPages ?? 6)) await step(`break: tap every button twice on ${p}`, async () => {
      await t.go(p); t.errors();
      const count = Math.min(await t.page.locator('button:visible, summary:visible, [role="tab"]:visible').count(), 25);
      for (let i = 0; i < count; i++) {
        const b = t.page.locator('button:visible, summary:visible, [role="tab"]:visible').nth(i);
        const label = await b.evaluate(e => `${e.innerText} ${e.getAttribute('aria-label') || ''} ${e.title || ''}`, null, { timeout: 500 }).catch(() => 'delete');
        if (skip.test(label)) continue;
        for (let n = 0; n < 2; n++) await b.click({ timeout: 500, noWaitAfter: true }).catch(() => {});
        await t.page.waitForTimeout(40);
        const e = t.errors(); if (e) return `after "${label.trim().slice(0, 40)}": ${e}`;
        if (!t.page.url().startsWith(url)) await t.go(p);
      }
      return unwell(t);
    });
    await t.close();
  };
  const damage = async () => {
    const t = await open();
    await step('break: an address that does not exist', async () => {
      const status = await t.go('/no-such-page-xyz').catch(() => 404); t.errors();
      return status >= 500 ? `answered ${status}` : '';
    });
    if (app.savesInBrowser !== false) await step('break: damaged saved data in the browser', async () => {
      await t.go(pages[0]); t.errors();
      const keys = await t.page.evaluate(() => Object.keys(localStorage));
      for (const junk of ['{"cut off', '[]', 'null', '{"version":"x","items":7}']) {
        await t.page.evaluate(([ks, v]) => ks.forEach(k => localStorage.setItem(k, v)), [keys.filter(k => !(app.keep || []).includes(k)), junk]);
        await t.go(pages[0]);
        const bad = await unwell(t) || t.errors(); if (bad) return `with saved data set to ${junk}: ${bad}`;
      }
      return '';
    });
    await t.close();
  };
  const typing = async () => {
    const t = await open();
    await step('break: code typed into text boxes stays text', async () => {
      for (const p of pages) {
        await t.go(p); t.errors();
        const boxes = t.page.locator('input[type="text"]:visible, input[type="search"]:visible, input:not([type]):visible, textarea:visible');
        for (let i = 0, n = Math.min(await boxes.count(), 4); i < n; i++) {
          if (!await boxes.nth(i).fill('<img src=x onerror="window.__ran=1">' + 'W'.repeat(200), { timeout: 1000 }).then(() => 1, () => 0)) continue;
          await boxes.nth(i).press('Enter', { timeout: 1000 }).catch(() => {});
          await t.page.waitForTimeout(250);
          if (await t.page.evaluate(() => window.__ran)) return `typed code ran on ${p}`;
          const bad = t.errors(); if (bad) return `${p}: ${bad}`;
        }
      }
      return '';
    });
    await t.close();
  };
  const own = async () => {
    for (const [name, fn] of Object.entries(app.attempts || {})) {
      const t = await open();
      await step('break: ' + name, () => fn(t));
      await t.close();
    }
  };
  try { await Promise.all([layout(390), layout(320), tapping(), damage(), typing(), own()]); }
  finally { await browser.close(); stop(server); }
  return results;
}

async function main() {
  const known = b => { try { git('rev-parse', '--verify', '--quiet', b); return true; } catch { return false; } };
  const parent = known(`origin/${startedFrom}`) ? `origin/${startedFrom}` : startedFrom;
  const from = git('merge-base', 'HEAD', parent), dirtyBefore = git('status', '--porcelain');
  const changed = [...new Set([...git('diff', '--name-only', from).split('\n'), ...git('ls-files', '-o', '--exclude-standard', '--full-name', ROOT).split('\n')])].filter(Boolean);
  await setUp(ROOT);
  const checks = await runChecks(ROOT, repo.checks);
  const screens = repo.app ? await phone(ROOT, 'now') : [];
  const counted = repo.checks.filter(c => c.count && checks[c.name].count !== 0), failed = repo.checks.filter(c => !c.count && !checks[c.name].ok);
  let old = {}, oldScreens = null;
  if (counted.length || failed.length || screens.some(s => !s.ok)) {
    for (const f of [...failed.map(c => c.name), ...screens.filter(s => !s.ok).map(s => `${s.name}: ${s.detail}`)]) console.log(`  failed: ${f}`);
    console.log('Running the same checks on the version this branch started from, to see which failures are new.');
    oldCopy = path.join(OUT, 'before');
    git('worktree', 'add', '--detach', '--quiet', oldCopy, from);
    try {
      await setUp(oldCopy, from);
      old = await runChecks(oldCopy, [...counted, ...failed, ...repo.checks.filter(c => c.build && screens.some(s => !s.ok) && !failed.includes(c))]);
      const unbuilt = repo.checks.find(c => c.build && checks[c.name].ok && old[c.name] && !old[c.name].ok);
      if (unbuilt) throw new Error(`Its build failed: ${reason(old[unbuilt.name].text)}`);
      if (screens.some(s => !s.ok)) oldScreens = new Map((await phone(oldCopy, 'before')).map(s => [s.name, s]));
    } catch (e) { console.log(`The older version could not be checked, so every failure is counted as new. ${e.message}`); }
  }
  const rows = repo.checks.map(c => {
    const now = checks[c.name], was = old[c.name];
    if (c.count) {
      if (now.count === 0 && now.ok) return { name: c.name, state: 'PASS' };
      const same = was && now.count <= was.count;
      return { name: c.name, state: same ? 'OLD FAILURE' : 'NEW FAILURE', why: `${now.count} problems now, ${was ? was.count : 'unknown'} before` };
    }
    return { name: c.name, state: now.ok ? 'PASS' : was && !was.ok ? 'OLD FAILURE' : 'NEW FAILURE', why: now.ok ? '' : reason(now.text) };
  });
  const seen = screens.map(s => ({ name: s.name, state: s.ok ? 'PASS' : oldScreens?.get(s.name)?.ok === false ? 'OLD FAILURE' : 'NEW FAILURE', why: s.detail, was: s.ok ? '' : oldScreens?.get(s.name)?.detail || '' }));
  console.log(`\nCompared with ${from.slice(0, 7)}, where this branch left ${startedFrom}. ${changed.length ? `${changed.length} changed files: ${changed.slice(0, 10).join(', ')}${changed.length > 10 ? ', ...' : ''}` : 'No changed files, so there is nothing to verify yet.'}`);
  for (const [title, list] of [['Repo checks', rows], ['Phone and break checks', seen]]) {
    if (!list.length) continue;
    const n = s => list.filter(r => r.state === s).length;
    console.log(`\n${title}: ${list.length} ran, ${n('PASS')} passed, ${n('NEW FAILURE')} new failures, ${n('OLD FAILURE')} already failing before this change`);
    for (const r of list) if (r.state !== 'PASS' || list === rows) console.log(`  ${r.state.padEnd(12)} ${r.name}${r.why ? '\n               ' + r.why : ''}${r.was && r.was !== r.why ? '\n               Before this change it said: ' + r.was + '\n               The two differ, so check whether this change made it worse.' : ''}`);
  }
  if (!repo.app) console.log('\nThis repo has no screen, so there are no phone checks.');
  const dirty = git('status', '--porcelain').split('\n').filter(l => l && !dirtyBefore.split('\n').includes(l));
  if (dirty.length) console.log(`\nThe checks changed files in the repo. Look at these before committing:\n  ${dirty.join('\n  ')}`);
  console.log(`\nLogs${repo.app ? ' and screenshots' : ''}: ${OUT}`);
  return [...rows, ...seen].some(r => r.state === 'NEW FAILURE') ? 1 : 0;
}
main().then(code => { cleanUp(); process.exit(code); }, e => { console.error(`Verify did not finish: ${e.message}\nLogs: ${OUT}`); cleanUp(); process.exit(2); });
