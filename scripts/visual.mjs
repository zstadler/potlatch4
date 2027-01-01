#!/usr/bin/env node
/**
 * Compare screenshots of fixed views, some with a selection or a way being drawn, of the tag panel, the toolbox and the history, with approved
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
  'toolbox': '?bg=none&fixture=test/fixtures/jerusalem.json&zoom=18&lat=31.7770&lon=35.2165',
  'history': '?bg=none&fixture=test/fixtures/jerusalem.json&zoom=18&lat=31.7770&lon=35.2165',
  'my-backgrounds': '?bg=none&fixture=test/fixtures/jerusalem.json&zoom=18&lat=31.7770&lon=35.2165',
  'layers': '?bg=none&fixture=test/fixtures/jerusalem.json&zoom=18&lat=31.7770&lon=35.2165',
  'layers-dialog': '?bg=none&fixture=test/fixtures/jerusalem.json&zoom=18&lat=31.7770&lon=35.2165',
  'layer-tags': '?bg=none&fixture=test/fixtures/jerusalem.json&zoom=18&lat=31.7770&lon=35.2165',
  'changes-problems': '?bg=none&fixture=test/fixtures/jerusalem.json&zoom=18&lat=31.7770&lon=35.2165',
  'same-place': '?bg=none&zoom=18&lat=31.7770&lon=35.2165',
  'save-problems': '?bg=none&fixture=test/fixtures/jerusalem.json&zoom=18&lat=31.7770&lon=35.2165'
};
/** Views whose screenshot is of a panel rather than the map: the tag panel, the toolbox, the history, the user's own backgrounds, the layers, tags compared with those in a layer, why changes were not applied or what to check before saving. */
const PANELS = new Map([['tag-panel', '#sidebar'], ['route-list', '#sidebar'], ['turn-restrictions-panel', '#sidebar'], ['toolbox', '.tb-panel'], ['history', '.hd-dialog'], ['my-backgrounds', '.bd-dialog'], ['layers-dialog', '.ly-dialog'], ['layer-tags', '#sidebar'], ['changes-problems', '.ly-problems-dialog'], ['save-problems', 'dialog']]);
/** The history shown in the history view. */
const HISTORY = [
  { version: 1, timestamp: '2026-01-02T03:04:05Z', changeset: 1, user: 'First mapper', lat: 31.7776, lon: 35.2162, tags: { shop: 'books' } },
  { version: 2, timestamp: '2026-02-03T04:05:06Z', changeset: 2, user: 'Second mapper', lat: 31.7777, lon: 35.2162, tags: { shop: 'books', 'name:en': 'Stein Books', opening_hours: 'Su-Th 10:00-19:00; Fr 10:00-13:00' } }
];
const CHANGESETS = [{ id: 1, tags: { comment: 'Shops' } }, { id: 2, tags: { comment: 'Names and opening hours of the shops in the city centre' } }];
/** Answer the requests of the history view. */
const answer = (_request, url) => {
  const body = url.pathname.endsWith('/history.json') ? { elements: HISTORY.map(v => ({ type: 'node', id: 560675176, ...v })) } : url.pathname.endsWith('/changesets.json') ? { changesets: CHANGESETS } : null;
  return body ? { status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(body) } : undefined;
};
/** Show the first turn restriction at a junction node, run in the page. */
const showTurn = () => {
  const { controller, graph } = window.p4;
  controller.select([graph.nodes.get(30054891)]);
  [...document.querySelectorAll('.ed-tab')].find(b => b.textContent === 'Restrictions').click();
  document.querySelector('.ed-turn-links a').click();
};
/** Add two ways that meet at the same place without a shared node and two points at one place, and in the dialog's view also a way with one node, and save, run in the page. */
const addSamePlace = view => {
  const { graph, undo } = window.p4;
  const node = (lat, lon, tags = {}) => graph.createNode(tags, lat, lon, undo.addAction);
  graph.createWay({ highway: 'path' }, [node(31.7782, 35.2171), node(31.7780, 35.2176)], undo.addAction);
  graph.createWay({ highway: 'path' }, [node(31.7780, 35.2176), node(31.7783, 35.2180)], undo.addAction);
  for (let i = 0; i < 2; i++) node(31.7768, 35.2165, { amenity: 'bench' });
  if (view !== 'save-problems') return;
  graph.createWay({ name: 'Short path' }, [node(31.7766, 35.2165)], undo.addAction);
  window.p4.saveManager.save();
};
/** Open the test files as layers, and in the dialog's view also the dialog, run in the page. */
const openLayers = async view => {
  for (const name of ['walk.gpx', 'plan.osm']) {
    const bytes = new Uint8Array(await (await fetch(`test/fixtures/${name}`)).arrayBuffer());
    await window.p4.layers.add(name, '', [{ size: bytes.length, read: async () => bytes }], null);
  }
  if (view === 'layers-dialog') document.getElementById('vector-file').click();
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
  'history': () => {
    const { controller, graph } = window.p4;
    controller.select([graph.nodes.get(560675176)]);
    document.querySelector('.tv-id a').click();
  },
  'changes-problems': async () => {
    const { fetch } = window;
    window.fetch = async (url, ...rest) => {
      if (url === 'https://files.test/edits.osc') return new Response('<osmChange><create><way id="-2"><nd ref="560675176"/><nd ref="-9"/></way></create><modify><node id="560675176" version="5" lat="31.7" lon="35.2"><tag k="name" v="Stein Books"/></node></modify><delete><way id="155220900" version="2"/></delete></osmChange>');
      if (!String(url).includes('api.openstreetmap.org')) return fetch(url, ...rest);
      const { nodes, ways } = window.p4.graph;
      const [, kind, id] = /(node|way)s?(?:\.json\?\w+=|\/)(\d+)/.exec(url);
      const e = (kind === 'node' ? nodes : ways).get(Number(id));
      const elements = url.endsWith('/relations.json') ? [{ type: 'relation', id: 4711, version: 1 }] : [{ type: kind, id: e.id, version: e.version, tags: e.tags, lat: e.lat, lon: e.lon, nodes: e.nodes?.map(n => n.id) }];
      return new Response(JSON.stringify({ elements: url.endsWith('/ways.json') ? [] : elements }));
    };
    document.getElementById('vector-file').click();
    document.querySelectorAll('.ly-open input[type=checkbox]')[1].click();
    document.querySelector('.ly-open input[type=text]').value = 'https://files.test/edits.osc';
    [...document.querySelectorAll('.ly-dialog button')].find(b => b.textContent === 'Fetch').click();
    while (!document.querySelector('.ly-problems-dialog')) await new Promise(r => setTimeout(r, 50));
    document.activeElement.blur();
  },
  'same-place': addSamePlace,
  'save-problems': addSamePlace,
  'layers': openLayers,
  'layers-dialog': openLayers,
  'layer-tags': async () => {
    const { controller, graph, layers } = window.p4;
    const file = '<osm><node id="1" lat="31.777" lon="35.2165"/><node id="2" lat="31.777" lon="35.217"/><way id="3"><nd ref="1"/><nd ref="2"/><tag k="highway" v="residential"/><tag k="maxspeed" v="30"/><tag k="name" v="New name"/></way></osm>';
    const layer = await layers.add('survey.osm', '', [{ size: file.length, read: async () => new TextEncoder().encode(file) }], null);
    const [entity] = layer.renderer.graph.ways.values();
    controller.select([graph.ways.get(4719645), entity]);
  },
  'my-backgrounds': () => {
    localStorage.setItem('potlatch4.backgrounds', JSON.stringify([{ name: 'Hiking map', url: 'https://example.org/tiles/{z}/{x}/{y}.png' }, { name: 'Survey 2026', url: 'https://example.org/wms?layers=survey&crs={proj}&bbox={bbox}' }]));
    document.getElementById('my-backgrounds').click();
    localStorage.removeItem('potlatch4.backgrounds');
    document.activeElement.blur();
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
    await mockApi(page, answer);
    await page.goto(`http://localhost:1423/${query}`);
    await page.waitForFunction(() => window.p4);
    await page.evaluate(() => window.p4.ready());
    await new Promise(r => setTimeout(r, 700));
    await page.evaluate(() => window.p4.ready());
    if (SETUP[name]) await page.evaluate(SETUP[name], name);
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
      ctx.drawImage(view.layerCanvas, 0, 0);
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
