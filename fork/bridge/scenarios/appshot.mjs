// node appshot.mjs <out.png> [chat title part] [scroll: number of screens up from the end] [js]: the live chat app at iPhone size. Only looks.
import { existsSync, readFileSync } from 'node:fs'; import { createRequire } from 'node:module';
const require = createRequire('file:///__HOME_SLASH__/llm-control/test-deps/package.json'); const { chromium } = require('playwright');
const [,, out, title = '', up = '0', js = ''] = process.argv;
const browser = await chromium.launch(); const context = await browser.newContext({ viewport: { width: 393, height: 852 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const token = new URL('../ui.token', import.meta.url);      // what the chat asks for, unless its login is off
if (existsSync(token)) await context.setExtraHTTPHeaders({ 'x-ui-token': readFileSync(token, 'utf8').trim() });
const page = await context.newPage(); const errors = [];
page.on('pageerror', e => errors.push(e.message)); page.on('console', x => x.type() === 'error' && errors.push(x.text()));
// Nothing this page does may change anything: only reading requests get through.
await page.route('**/*', route => route.request().method() === 'GET' ? route.continue() : route.abort());
await page.goto('http://127.0.0.1:4100/group/', { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(1800);
if (title) { await page.getByText(title, { exact: false }).first().click(); await page.waitForTimeout(1500); }
if (Number(up)) { await page.evaluate(n => { const all = [...document.querySelectorAll('*')].filter(e => e.scrollHeight > e.clientHeight + 40 && /(auto|scroll)/.test(getComputedStyle(e).overflowY)); const box = all.sort((a, b) => b.scrollHeight - a.scrollHeight)[0]; box?.scrollBy(0, -n * box.clientHeight * 0.9); }, Number(up)); await page.waitForTimeout(500); }
if (js) { const said = await page.evaluate(js); if (said) console.log(said); await page.waitForTimeout(700); }
await page.screenshot({ path: out }); if (errors.length) console.log('errors:', errors.slice(0, 5)); await browser.close();
