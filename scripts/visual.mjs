#!/usr/bin/env node
/**
 * Compare screenshots of fixed views, some with a selection or a way being drawn, of the tag panel and of the toolbox, with approved
 * images in test/baselines, in headless Chrome with recorded OSM API data. A view fails when more than MAX_DIFF of its pixels differ; its screenshot and a
 * diff image are written to screenshots/visual/. Pass --update to approve the current output as the baselines.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pixelmatch from 'pixelmatch';
import { PNG } from 'pngjs';
import puppeteer from 'puppeteer-core';
import { createServer } from 'vite';
import { mockApi } from './mock-api.mjs';

const VIEWS = {
  'jerusalem-z17': '?bg=none&zoom=17&lat=31.7770&lon=35.2165',
  'jerusalem-z18': '?bg=none&zoom=18&lat=31.7770&lon=35.2165',
  'jerusalem-z18-enhanced': '?bg=none&zoom=18&lat=31.7770&lon=35.2165&style=Enhanced',
  'jerusalem-z18-selected': '?bg=none&way=1078556618',
  'deadsea-z16': '?bg=none&zoom=16&lat=31.6121&lon=35.5649',
  'deadsea-relation': '?bg=none&relation=9351124',
  'jerusalem-z18-node': '?bg=none&way=1078556618',
  'jerusalem-z18-multiple': '?bg=none&zoom=18&lat=31.7770&lon=35.2165',
  'jerusalem-z18-drawing': '?bg=none&zoom=18&lat=31.7770&lon=35.2165',
  'jerusalem-z18-box': '?bg=none&zoom=18&lat=31.7770&lon=35.2165',
  'tag-panel': '?bg=none&fixture=test/fixtures/jerusalem.json&zoom=18&lat=31.7770&lon=35.2165',
  'route-list': '?bg=none&fixture=test/fixtures/jerusalem.json&zoom=18&lat=31.7770&lon=35.2165',
  'turn-restrictions': '?bg=none&fixture=test/fixtures/jerusalem.json&zoom=19&lat=31.7770563&lon=35.2158213',
  'turn-restrictions-panel': '?bg=none&fixture=test/fixtures/jerusalem.json&zoom=18&lat=31.7770&lon=35.2165',
  'toolbox': '?bg=none&fixture=test/fixtures/jerusalem.json&zoom=18&lat=31.7770&lon=35.2165'
};
/** Views whose screenshot is of a panel rather than the map: the tag panel or the toolbox. */
const PANELS = new Map([['tag-panel', '#sidebar'], ['route-list', '#sidebar'], ['turn-restrictions-panel', '#sidebar'], ['toolbox', '.tb-panel']]);
/** Show the first turn restriction at a junction node, run in the page. */
const showTurn = () => {
  const { controller, graph } = window.p4;
  controller.select([graph.nodes.get(30054891)]);
  [...document.querySelectorAll('.ed-tab')].find(b => b.textContent === 'Restrictions').click();
  document.querySelector('.ed-turn-links a').click();
};
/** Edits made before a view's screenshot, run in the page. */
const SETUP = {
  'tag-panel': () => {
    const { controller, graph, tagViewer } = window.p4;
    tagViewer.selectAdvancedPanel();
    controller.select([graph.ways.get(1333350164)]);
  },
  'turn-restrictions': showTurn,
  'turn-restrictions-panel': showTurn,
  'toolbox': () => {
    const { controller, graph } = window.p4;
    controller.select([graph.ways.get(4719645)]);
    document.querySelector('.tb-expand').click();
  },
  'route-list': () => {
    const { controller, graph } = window.p4;
    controller.select([graph.ways.get(810509487)]);
    [...document.querySelectorAll('.ed-tab')].find(b => b.textContent === 'Transport').click();
  },
  'jerusalem-z18-node': () => {
    const { controller, graph } = window.p4;
    controller.select([graph.ways.get(1078556618).nodes[1]]);
  },
  'jerusalem-z18-multiple': () => {
    const { controller, graph } = window.p4;
    controller.select([graph.ways.get(1078556618), graph.ways.get(4719645)]);
  },
  'jerusalem-z18-box': () => {
    const { controller, view } = window.p4;
    for (const [type, x, y] of [['down', 300, 200], ['move', 600, 500]]) {
      const ll = view.map.unproject([x, y]);
      controller.mouseEvent({ type, x, y, lat: ll.lat, lon: ll.lng, shiftKey: false, ctrlKey: true, altKey: false }, null);
    }
  },
  'jerusalem-z18-drawing': () => {
    const { controller, view } = window.p4;
    /** A mouse event at map pixels over nothing. */
    const mouse = (type, x, y) => {
      const ll = view.map.unproject([x, y]);
      controller.mouseEvent({ type, x, y, lat: ll.lat, lon: ll.lng, shiftKey: false, ctrlKey: false, altKey: false }, null);
    };
    mouse('up', 500, 300);
    mouse('up', 600, 320);
    mouse('move', 650, 400);
  }
};
/** Share of pixels allowed to differ, for anti-aliasing differences between machines. */
const MAX_DIFF = 0.005;
const update = process.argv.includes('--update');
const baselines = new URL('../test/baselines/', import.meta.url);

const server = await createServer({ server: { port: 1423, strictPort: true }, logLevel: 'warn' });
await server.listen();
const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
  headless: true,
  env: { ...process.env, FONTCONFIG_FILE: fileURLToPath(new URL('fonts.conf', import.meta.url)) },
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox', '--window-size=1280,800', '--font-render-hinting=none']
});
mkdirSync(baselines, { recursive: true });
mkdirSync('screenshots/visual', { recursive: true });
let failed = 0;
try {
  for (const [name, query] of Object.entries(VIEWS)) {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await mockApi(page);
    await page.goto(`http://localhost:1423/${query}`);
    await page.waitForFunction(() => window.p4);
    await page.evaluate(() => window.p4.ready());
    await new Promise(r => setTimeout(r, 700));
    await page.evaluate(() => window.p4.ready());
    if (SETUP[name]) await page.evaluate(SETUP[name]);
    await page.evaluate(() => document.fonts.ready);
    await new Promise(r => setTimeout(r, 300));
    // The map and overlay canvases are read directly, since a screenshot can catch the page before it is composited.
    const shot = PANELS.has(name) ? PNG.sync.read(Buffer.from(await page.screenshot({ clip: await (await page.$(PANELS.get(name))).boundingBox() }))) : PNG.sync.read(Buffer.from(await page.evaluate(() => {
      const { view } = window.p4;
      const out = document.createElement('canvas');
      out.width = view.canvas.width;
      out.height = view.canvas.height;
      const ctx = out.getContext('2d');
      ctx.drawImage(view.map.getCanvas(), 0, 0, out.width, out.height);
      ctx.drawImage(view.canvas, 0, 0);
      ctx.drawImage(view.dragCanvas, 0, 0);
      return out.toDataURL('image/png').split(',')[1];
    }), 'base64'));
    await page.close();
    const file = new URL(`${name}.png`, baselines);
    if (update || !existsSync(file)) {
      writeFileSync(file, PNG.sync.write(shot));
      console.log(`UPDATED ${name}`);
      continue;
    }
    const base = PNG.sync.read(readFileSync(file));
    if (base.width !== shot.width || base.height !== shot.height) {
      console.log(`FAIL ${name} (size ${shot.width}x${shot.height}, baseline ${base.width}x${base.height})`);
      failed++;
      continue;
    }
    const diff = new PNG({ width: base.width, height: base.height });
    const share = pixelmatch(base.data, shot.data, diff.data, base.width, base.height, { threshold: 0.1 }) / (base.width * base.height);
    const ok = share <= MAX_DIFF;
    if (!ok) {
      failed++;
      writeFileSync(`screenshots/visual/${name}.png`, PNG.sync.write(shot));
      writeFileSync(`screenshots/visual/${name}-diff.png`, PNG.sync.write(diff));
    }
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name} (${(share * 100).toFixed(3)}% of pixels differ)`);
  }
} finally {
  await browser.close();
  await server.close();
}
console.log(`${Object.keys(VIEWS).length - failed}/${Object.keys(VIEWS).length} views match`);
process.exit(failed ? 1 : 0);
