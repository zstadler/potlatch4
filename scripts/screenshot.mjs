#!/usr/bin/env node
/**
 * Take screenshots of the app in headless Chrome.
 *
 * Usage: node scripts/screenshot.mjs [baseUrl] [scenario...]
 * Starts its own Vite dev server when no baseUrl is given. Screenshots go to screenshots/<scenario>.png.
 * SIZE sets the viewport in CSS pixels (default 1280x800) and SCALE the device pixel ratio (default 1).
 * SIZE=1524x760 SCALE=1.25 matches fullscreen Potlatch 3 at 1920x1020 with 125% Windows display scaling.
 * CHROME_PATH selects the browser (default /usr/bin/google-chrome); HTTPS_PROXY is passed to Chrome.
 */
import { mkdirSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import { createServer } from 'vite';

const SCENARIOS = {
  'fixture-none': '?fixture=test/fixtures/jerusalem.json&bg=none&zoom=18&lat=31.7770&lon=35.2165',
  'fixture-selected': '?fixture=test/fixtures/jerusalem.json&bg=none&zoom=18&lat=31.7770&lon=35.2165&select=way/SELECT',
  'api-osm-raster': '?bg=osm&zoom=17&lat=31.7770&lon=35.2165',
  'api-vector-liberty': '?bg=ofm-liberty&zoom=17&lat=31.7770&lon=35.2165',
  'api-vector-positron-dim': '?bg=ofm-positron&zoom=17&lat=31.7770&lon=35.2165&dim=1',
  'p3-z17': '?bg=none&zoom=17&lat=31.7770&lon=35.2165',
  'p3-z18': '?bg=none&zoom=18&lat=31.7770&lon=35.2165',
  'api-enhanced-dim': '?bg=osm&zoom=18&lat=31.7770&lon=35.2165&style=Enhanced&dim=1'
};

const args = process.argv.slice(2);
let base = args[0]?.startsWith('http') ? args.shift() : null;
const names = args.length ? args : Object.keys(SCENARIOS);
let server = null;
if (!base) {
  server = await createServer({ server: { port: 1421, strictPort: true }, logLevel: 'warn' });
  await server.listen();
  base = 'http://localhost:1421/';
}

const [width, height] = (process.env.SIZE || '1280x800').split('x').map(Number);
const deviceScaleFactor = Number(process.env.SCALE || 1);
const chromeArgs = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox', `--window-size=${width},${height}`];
if (process.env.HTTPS_PROXY) chromeArgs.push(`--proxy-server=${process.env.HTTPS_PROXY}`, '--proxy-bypass-list=localhost;127.0.0.1');
const browser = await puppeteer.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', headless: true, args: chromeArgs });
mkdirSync('screenshots', { recursive: true });
let failed = false;
try {
  for (const name of names) {
    const page = await browser.newPage();
    await page.setViewport({ width, height, deviceScaleFactor });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    let query = SCENARIOS[name] ?? name;
    if (query.includes('SELECT')) {
      await page.goto(base + SCENARIOS['fixture-none']);
      await page.waitForFunction(() => window.p4);
      await page.evaluate(() => window.p4.ready());
      const id = await page.evaluate(() => [...window.p4.graph.ways.values()].find(w => w.tags.highway && w.tags.name)?.id);
      query = query.replace('SELECT', id);
    }
    await page.goto(base + query);
    await page.waitForFunction(() => window.p4, { timeout: 30000 });
    await page.evaluate(() => window.p4.ready());
    await new Promise(r => setTimeout(r, 500));
    await page.screenshot({ path: `screenshots/${name}.png` });
    const stats = await page.evaluate(() => ({ ways: window.p4.graph.ways.size, nodes: window.p4.graph.nodes.size, zoom: window.p4.view.zoom, selected: window.p4.renderer.selection.selected?.id ?? null }));
    console.log(name, JSON.stringify(stats), errors.length ? `errors: ${errors.join(' | ')}` : '');
    if (errors.length) failed = true;
    await page.close();
  }
} finally {
  await browser.close();
  if (server) await server.close();
}
process.exit(failed ? 1 : 0);
