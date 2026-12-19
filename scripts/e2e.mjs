#!/usr/bin/env node
/**
 * End-to-end check of milestone 1 interactions in headless Chrome, with real mouse events:
 * select a way by clicking it, pan by dragging, zoom with the wheel, and deselect by clicking empty map.
 * Uses the offline fixture, so it needs no network. Exits non-zero on failure.
 */
import { mkdirSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import { createServer } from 'vite';

const server = await createServer({ server: { port: 1422, strictPort: true }, logLevel: 'warn' });
await server.listen();
const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
  headless: true,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox', '--window-size=1280,800']
});
mkdirSync('screenshots', { recursive: true });
const results = [];

/** Record a check result. */
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
}

try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  await page.goto('http://localhost:1422/?fixture=test/fixtures/jerusalem.json&bg=none&zoom=18&lat=31.7770&lon=35.2165');
  await page.waitForFunction(() => window.p4);
  await page.evaluate(() => window.p4.ready());
  const mapBox = await (await page.$('#map')).boundingBox();

  const target = await page.evaluate(() => {
    const { graph, renderer, view } = window.p4;
    const v = view.view();
    for (const w of graph.ways.values()) {
      if (w.tags.highway !== 'residential' || w.nodes.length < 2) continue;
      for (let i = 1; i < w.nodes.length; i++) {
        const p = view.map.project([(w.nodes[i - 1].lon + w.nodes[i].lon) / 2, (w.nodes[i - 1].lat + w.nodes[i].lat) / 2]);
        if (p.x > 50 && p.y > 50 && p.x < v.width - 50 && p.y < v.height - 50 && renderer.hitTest(p.x, p.y) === w) return { id: w.id, x: p.x, y: p.y };
      }
    }
    return null;
  });
  check('found a residential way on screen', !!target, target ? `way ${target.id}` : '');
  if (target) {
    await page.mouse.click(mapBox.x + target.x, mapBox.y + target.y);
    await new Promise(r => setTimeout(r, 300));
    const selected = await page.evaluate(() => window.p4.renderer.selection.selected?.id ?? null);
    check('click selects the way', selected === target.id, `selected ${selected}`);
    const info = await page.$eval('#info', el => getComputedStyle(el).display !== 'none' && el.textContent.includes('highway=residential'));
    check('tag panel shows the way', info);
    await page.screenshot({ path: 'screenshots/e2e-selected.png' });
  }

  const before = await page.evaluate(() => window.p4.view.map.getCenter().toArray());
  await page.mouse.move(mapBox.x + 640, mapBox.y + 400);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(mapBox.x + 640 - i * 20, mapBox.y + 400 - i * 10);
  await page.mouse.up();
  await new Promise(r => setTimeout(r, 1000));
  const after = await page.evaluate(() => window.p4.view.map.getCenter().toArray());
  check('drag pans the map', after[0] > before[0] && after[1] < before[1], `${before.map(n => n.toFixed(5))} -> ${after.map(n => n.toFixed(5))}`);

  const z0 = await page.evaluate(() => window.p4.view.map.getZoom());
  await page.mouse.move(mapBox.x + 640, mapBox.y + 400);
  for (let i = 0; i < 5; i++) await page.mouse.wheel({ deltaY: 120 });
  await new Promise(r => setTimeout(r, 1500));
  const z1 = await page.evaluate(() => window.p4.view.map.getZoom());
  check('wheel zooms out', z1 < z0, `${z0.toFixed(2)} -> ${z1.toFixed(2)}`);

  const empty = await page.evaluate(() => {
    const { renderer, view } = window.p4;
    const v = view.view();
    for (let y = 60; y < v.height - 60; y += 15) for (let x = 60; x < v.width - 60; x += 15) if (!renderer.hitTest(x, y)) return { x, y };
    return null;
  });
  if (empty) {
    await page.mouse.click(mapBox.x + empty.x, mapBox.y + empty.y);
    await new Promise(r => setTimeout(r, 300));
  }
  const cleared = await page.evaluate(() => window.p4.renderer.selection.selected === null);
  check('click on empty map deselects', !!empty && cleared);
  await page.screenshot({ path: 'screenshots/e2e-final.png' });
} finally {
  await browser.close();
  await server.close();
}
const failed = results.filter(r => !r.ok).length;
console.log(`${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
