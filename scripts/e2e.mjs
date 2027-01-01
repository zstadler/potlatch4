#!/usr/bin/env node
/**
 * End-to-end check of interactions in headless Chrome, with real mouse and key events:
 * select a way by clicking it, pan by dragging empty map, zoom with the wheel, and deselect by clicking empty map.
 * Then opens objects from the address as iD does, and checks that a lake larger than the view is filled.
 * Uses offline fixtures and recorded OSM API responses, so it needs no network. Exits non-zero on failure.
 * With COVERAGE set, records the coverage of the app's code in every page, saved to coverage/browser/raw.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import MCR from 'monocart-coverage-reports';
import puppeteer from 'puppeteer-core';
import { createServer } from 'vite';
import { mockApi } from './mock-api.mjs';

process.env.VITE_OSM_CLIENT_ID = 'test-client';
process.env.VITE_OSM_DEV_CLIENT_ID = 'test-dev-client';
const server = await createServer({ server: { port: 1422, strictPort: true }, logLevel: 'warn' });
await server.listen();
const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
  headless: true,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox', '--window-size=1280,800']
});
mkdirSync('screenshots', { recursive: true });
const results = [];
/** The coverage of the pages, and the pages whose coverage is still being recorded. */
const coverage = { entries: [], pages: new Set() };
if (process.env.COVERAGE) {
  const newPage = browser.newPage.bind(browser);
  browser.newPage = async () => {
    const page = await newPage();
    await page.coverage.startJSCoverage({ includeRawScriptCoverage: true, resetOnNavigation: false });
    coverage.pages.add(page);
    const close = page.close.bind(page);
    page.close = async options => {
      await stopCoverage(page);
      return close(options);
    };
    return page;
  };
}

/** Stop recording a page's coverage and keep it. */
async function stopCoverage(page) {
  if (!coverage.pages.delete(page)) return;
  for (const e of await page.coverage.stopJSCoverage()) {
    if (/^http:\/\/[^/]+\/src\//.test(e.url)) coverage.entries.push({ source: e.text, ...e.rawScriptCoverage });
  }
}

/** A map image in two greys, 100 on the left and 150 on the right. */
const STRIPES = (() => {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [length, crc] = [data.length, crc32(body)].map(n => {
      const b = Buffer.alloc(4);
      b.writeUInt32BE(n);
      return b;
    });
    return Buffer.concat([length, body, crc]);
  };
  const line = Buffer.concat([Buffer.from([0]), Buffer.alloc(128, 100), Buffer.alloc(128, 150)]);
  const pixels = Buffer.concat(Array(256).fill(line));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', Buffer.from([0, 0, 1, 0, 0, 0, 1, 0, 8, 0, 0, 0, 0])), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
})();

/** Keep the coverage recorded so far in a page that is about to reload, since reloading discards it. */
async function keepCoverage(page) {
  if (!coverage.pages.has(page)) return;
  await stopCoverage(page);
  await page.coverage.startJSCoverage({ includeRawScriptCoverage: true, resetOnNavigation: false });
  coverage.pages.add(page);
}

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
  check('the sidebar starts on the Simple tab, as in Potlatch 3', await page.evaluate(() => window.p4.tagViewer.tab === 'simple'));
  await page.evaluate(() => window.p4.tagViewer.selectAdvancedPanel());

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
  const loaded = await page.evaluate(() => `${window.p4.graph.ways.size} ways, ${window.p4.renderer.hits.length} hit zones, status "${document.getElementById('status').textContent}"`);
  check('found a residential way on screen', !!target, target ? `way ${target.id}` : loaded);
  if (target) {
    await page.mouse.click(mapBox.x + target.x, mapBox.y + target.y);
    await new Promise(r => setTimeout(r, 300));
    const selected = await page.evaluate(() => window.p4.renderer.selection.selected?.id ?? null);
    check('click selects the way', selected === target.id, `selected ${selected}`);
    const hash = await page.evaluate(() => location.hash);
    check('the address follows the selection as id=', hash.startsWith(`#background=none&id=w${target.id}&map=`), hash);
    const info = await page.evaluate(() => [...document.querySelectorAll('#sidebar .tv-advanced:first-child tbody tr')].map(tr => [...tr.querySelectorAll('input')].map(i => i.value).join('=')));
    check('the tag panel in the sidebar shows the way\'s tags', info.includes('highway=residential'), JSON.stringify(info));
    const link = await page.$eval('#sidebar .tv-id', el => `${el.textContent.trim()} ${el.querySelector('a').href}`);
    check('below it, as in Potlatch 3, the way\'s id links to it on openstreetmap.org, without its version', link === `Way: ${target.id} way ${target.id} https://www.openstreetmap.org/way/${target.id}`, link);
    await page.screenshot({ path: 'screenshots/e2e-selected.png' });
  }

  /** A point near the middle of the map with nothing to click on. */
  const emptyPoint = () => page.evaluate(() => {
    const { renderer, view } = window.p4;
    const v = view.view();
    for (let r = 0; r < 300; r += 15) for (let a = 0; a < 360; a += 30) {
      const x = Math.round(v.width / 2 + r * Math.cos(a * Math.PI / 180));
      const y = Math.round(v.height / 2 + r * Math.sin(a * Math.PI / 180));
      if (!renderer.hitTest(x, y)) return { x, y };
    }
    return null;
  });
  const start = await emptyPoint();
  const before = await page.evaluate(() => window.p4.view.map.getCenter().toArray());
  await page.mouse.move(mapBox.x + start.x, mapBox.y + start.y);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(mapBox.x + start.x - i * 20, mapBox.y + start.y - i * 10);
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

  const poi = await page.evaluate(() => {
    const { graph, renderer, view, undo } = window.p4;
    for (const n of graph.nodes.values()) {
      if (n.hasParentWays) continue;
      const p = view.map.project([n.lon, n.lat]);
      if (renderer.hitTest(p.x, p.y) !== n) continue;
      n.remove(undo.addAction);
      return { id: n.id, x: p.x, y: p.y };
    }
    return null;
  });
  const hitAt = () => page.evaluate(p => {
    const { graph, renderer } = window.p4;
    return { hit: renderer.hitTest(p.x, p.y) === graph.nodes.get(p.id), deleted: graph.nodes.get(p.id).deleted };
  }, poi);
  if (poi) await new Promise(r => setTimeout(r, 300));
  const removed = poi && await hitAt();
  check('a deleted POI is no longer drawn', !!removed && removed.deleted && !removed.hit, JSON.stringify({ poi, removed }));
  await page.keyboard.press('z');
  await new Promise(r => setTimeout(r, 300));
  const undone = poi && await hitAt();
  check('Z undoes the deletion, as in Potlatch 3', !!undone && !undone.deleted && undone.hit, JSON.stringify(undone));
  await page.keyboard.down('Shift');
  await page.keyboard.press('Z');
  await page.keyboard.up('Shift');
  await new Promise(r => setTimeout(r, 300));
  const redone = poi && await hitAt();
  check('Shift+Z redoes it', !!redone && redone.deleted && !redone.hit, JSON.stringify(redone));

  /** Open `query` with recorded API data and wait until downloads have finished. */
  const open = async (query, handle) => {
    const p = await browser.newPage();
    await p.setViewport({ width: 1280, height: 800 });
    const requests = await mockApi(p, handle);
    await p.goto(`http://localhost:1422/${query}`);
    await p.waitForFunction(() => window.p4);
    await p.evaluate(() => window.p4.ready());
    await p.evaluate(() => window.p4.tagViewer.selectAdvancedPanel());
    await settle(p);
    return { p, requests };
  };
  /** Wait for downloads started by map moves. */
  const settle = async p => {
    await new Promise(r => setTimeout(r, 700));
    await p.evaluate(() => window.p4.ready());
  };
  /** The page's state: address, zoom, centre, selection, status, and whether the Dead Sea is filled just below the view centre, clear of its name. */
  const state = p => p.evaluate(() => {
    const { view, renderer, graph } = window.p4;
    const sel = renderer.selection.selected;
    const rel = graph.relations.get(9351124);
    const canvas = view.canvas;
    const [r, g, b, a] = canvas.getContext('2d').getImageData(canvas.width / 2, canvas.height * 0.6, 1, 1).data;
    const c = view.map.getCenter();
    return {
      hash: location.hash, zoom: view.zoom, lat: c.lat, lon: c.lng, selected: sel ? `${sel.type}/${sel.id}` : null,
      status: document.getElementById('status').textContent,
      lakeRings: rel ? (renderer.rings.get(rel) ?? []).length : 0, centreBlue: a > 0 && b > r && b > g
    };
  });

  let { p, requests } = await open('?bg=none&relation=9351124');
  let s = await state(p);
  check('relation= selects the relation', s.selected === 'relation/9351124', s.selected);
  check('relation= zooms to it and moves to the address as iD writes it, with 4 decimals', /^#background=none&id=r9351124&map=10(\.\d+)?\/31\.5\d{3}\/35\.4\d{3}$/.test(s.hash) && !(await p.evaluate(() => location.search)), s.hash);
  check('relation= downloads it whole and fills it', requests.includes('relation/9351124/full.json') && s.lakeRings === 1 && s.centreBlue, `${requests.join(', ')}; rings ${s.lakeRings}`);
  await p.screenshot({ path: 'screenshots/e2e-relation.png' });
  const mapBox2 = await (await p.$('#map')).boundingBox();
  const nothing = await p.evaluate(() => {
    const { renderer, view } = window.p4;
    const v = view.view();
    for (let y = v.height / 2; y < v.height - 40; y += 10) for (let x = v.width / 2; x < v.width - 40; x += 10) if (!renderer.hitTest(x, y)) return { x, y };
    return null;
  });
  const relationTags = () => p.evaluate(() => Object.keys(window.p4.graph.relations.get(9351124).tags).length);
  const tagCount = await relationTags();
  await p.keyboard.press('0');
  const untagged = await relationTags();
  await p.keyboard.press('z');
  check('with the relation selected, 0 removes its tags and Z brings them back', tagCount > 10 && untagged === 0 && (await relationTags()) === tagCount, `${tagCount}, ${untagged}`);
  await p.mouse.move(mapBox2.x + nothing.x - 20, mapBox2.y + nothing.y);
  await p.mouse.click(mapBox2.x + nothing.x, mapBox2.y + nothing.y);
  check('with the relation selected, a click where nothing is deselects it', await p.evaluate(() => window.p4.controller.state.selection.length === 0), JSON.stringify(nothing));
  const edge = await p.evaluate(() => {
    const { graph, renderer, view } = window.p4;
    const v = view.view();
    for (const m of graph.relations.get(9351124).members) {
      const w = m.role === 'outer' && graph.ways.get(m.ref);
      if (!w || w.hasInterestingTags()) continue;
      for (const n of w.nodes) {
        const q = view.map.project([n.lon, n.lat]);
        if (q.x > 50 && q.y > 50 && q.x < v.width - 50 && q.y < v.height - 50 && renderer.hitTest(q.x, q.y) === w) return { way: w.id, x: q.x, y: q.y };
      }
    }
    return null;
  });
  await p.evaluate(() => window.p4.controller.select([]));
  if (edge) await p.mouse.click(mapBox2.x + edge.x, mapBox2.y + edge.y);
  await new Promise(r => setTimeout(r, 300));
  s = await state(p);
  /** The sidebar's related-objects menu, the shown object's id line and whether its tags include natural=water. */
  const sidePanel = () => p.evaluate(() => ({
    picker: document.querySelector('#sidebar .tv-related')?.selectedOptions[0]?.text,
    id: document.querySelector('#sidebar .tv-id')?.textContent.trim(),
    water: [...document.querySelectorAll('#sidebar .tv-advanced:first-child tbody input')].some(i => i.value === 'water')
  }));
  const panel = await sidePanel();
  check('clicking an untagged outer way selects the way, and the tag panel shows its multipolygon, as in Potlatch 3', !!edge && s.selected === `way/${edge.way}` && panel.picker === 'relation 9351124' && panel.id.startsWith('Relation: 9351124') && panel.water, `${edge ? `way ${edge.way}` : 'no untagged outer way on screen'} -> ${s.selected} ${JSON.stringify(panel)}`);
  if (edge) await p.select('#sidebar .tv-related', await p.$eval('#sidebar .tv-related', (el, w) => [...el.options].find(o => o.text === `way ${w}`).value, edge.way));
  const wayPanel = await sidePanel();
  check('the related-objects menu switches to the way', !!edge && wayPanel.id.startsWith(`Way: ${edge.way}`) && !wayPanel.water, JSON.stringify(wayPanel));
  const inside = await p.evaluate(() => window.p4.renderer.hitTest(window.p4.view.view().width / 2, window.p4.view.view().height / 2));
  await p.mouse.click(mapBox2.x + mapBox2.width / 2, mapBox2.y + mapBox2.height / 2);
  await new Promise(r => setTimeout(r, 300));
  s = await state(p);
  check('clicking inside a filled area selects nothing, as in Potlatch 3 and JOSM', s.centreBlue && inside === null && s.selected === null, s.selected);
  await p.close();

  ({ p, requests } = await open('#background=none&id=n802929214&map=18/31.612140/35.564859'));
  s = await state(p);
  check('map= sets the view and stays as given', s.zoom === 18 && Math.abs(s.lat - 31.61214) < 1e-6 && Math.abs(s.lon - 35.564859) < 1e-6 && s.hash === '#background=none&id=n802929214&map=18/31.612140/35.564859', s.hash);
  check('iD\'s id= selects the node', s.selected === 'node/802929214', s.selected);
  check('an incomplete filled lake in view is downloaded whole', requests.filter(r => r === 'relation/9351124/full.json').length === 1 && s.lakeRings === 1, requests.join(', '));
  await p.close();

  ({ p, requests } = await open('?bg=none&way=1078556618'));
  s = await state(p);
  check('way= selects the way and zooms to fit it with a 20 px margin, as iD does', s.selected === 'way/1078556618' && /^#background=none&id=w1078556618&map=18\.86\/31\.77/.test(s.hash), `${s.selected} ${s.hash}`);
  await p.evaluate(() => window.p4.controller.select([]));
  check('deselecting removes id= from the address', /^#background=none&map=/.test(await p.evaluate(() => location.hash)));
  await p.close();

  ({ p, requests } = await open('#background=none&id=way/1078556618,n802929214'));
  s = await state(p);
  const both = await p.evaluate(() => {
    const { graph, view } = window.p4;
    const b = view.bounds();
    const way = graph.ways.get(1078556618);
    const node = graph.nodes.get(802929214);
    if (!way || !node) return false;
    return [...way.nodes, node].every(n => n.lon >= b.west && n.lon <= b.east && n.lat >= b.south && n.lat <= b.north);
  });
  check('id= with several objects, in openstreetmap.org\'s way/123 form too, loads them all, fits them and selects the first', both && s.selected === 'way/1078556618' && s.hash.startsWith('#background=none&id=w1078556618&map='), `${s.selected} ${s.hash}`);
  await p.close();

  ({ p, requests } = await open('?bg=none&zoom=16&lat=31.6121&lon=35.5649'));
  s = await state(p);
  check('panning onto the lake fills it after one whole download', requests.filter(r => r === 'relation/9351124/full.json').length === 1 && s.lakeRings === 1, `rings ${s.lakeRings}`);
  await p.evaluate(() => window.p4.view.map.setZoom(13));
  await settle(p);
  const zoomedOut = (await state(p)).status;
  const before16 = requests.length;
  await p.evaluate(() => window.p4.view.map.setZoom(15));
  await settle(p);
  s = await state(p);
  check('status asks to zoom in below 15, and clears when back in a downloaded area', zoomedOut === 'Zoom in to download' && s.status === '' && requests.length === before16, `"${zoomedOut}" then "${s.status}"`);
  await p.close();

  ({ p } = await open('?zoom=16&lat=31.6121&lon=35.5649'));
  const menu = () => p.$$eval('#background option', options => options.map(o => o.value));
  let ids = await menu();
  check('the background menu adds default worldwide imagery from the index, with None first', ids[0] === 'none' && ids.includes('EsriWorldImagery') && ids.includes('osm') && !ids.includes('OpenTopoMap'), ids.join(', '));
  check('Mapbox and Thunderforest are not offered without a key', !ids.includes('Mapbox') && !ids.includes('tf-cycle'));
  await p.click('#options');
  await p.type('#mapbox-key', 'pk.test');
  await p.$eval('#mapbox-key', el => el.dispatchEvent(new Event('change')));
  ids = await menu();
  check('a Mapbox key adds Mapbox to the menu', ids.includes('Mapbox') && !ids.includes('tf-cycle'), ids.join(', '));
  await p.select('#background', 'EsriWorldImagery');
  check('choosing a background puts it in the address', (await p.evaluate(() => location.hash)).startsWith('#background=EsriWorldImagery&'));
  await p.close();

  ({ p } = await open('?zoom=16&lat=31.6121&lon=35.5649'));
  check('the last chosen background, from the index, is used on the next visit', await p.evaluate(() => location.hash.startsWith('#background=EsriWorldImagery&') && document.getElementById('background').value === 'EsriWorldImagery' && 'imagery' in window.p4.view.map.getStyle().sources));
  check('the Mapbox key is remembered', await p.$eval('#mapbox-key', el => el.value === 'pk.test'));
  await p.close();
  ({ p } = await open('#background=MAPNIK&map=16/31.6121/35.5649'));
  check('the background in the address wins, with iD names', await p.evaluate(() => document.getElementById('background').value === 'osm' && window.p4.view.map.getStyle().sources.imagery?.tiles[0].startsWith('https://tile.openstreetmap.org/')));
  await p.close();
  ({ p } = await open('?zoom=16&lat=31.6121&lon=35.5649'));
  check('a background from the address is not remembered', await p.evaluate(() => location.hash.startsWith('#background=EsriWorldImagery&')));
  await p.close();

  ({ p } = await open('?fixture=test/fixtures/jerusalem.json&bg=none&zoom=18&lat=31.7770&lon=35.2165'));
  const box = await (await p.$('#map')).boundingBox();
  /** Wait for the map to redraw, so that hit zones follow the last edit. */
  const frame = () => p.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  /** Move the mouse to map pixels and wait for the map to show what it hovers over, as a person's slower mouse would. */
  const hover = async pt => {
    await p.mouse.move(box.x + pt.x, box.y + pt.y);
    await frame();
  };
  /** Click at map pixels, with keys held. */
  const click = async (pt, keys = []) => {
    await hover(pt);
    for (const k of keys) await p.keyboard.down(k);
    await p.mouse.click(box.x + pt.x, box.y + pt.y);
    for (const k of keys) await p.keyboard.up(k);
    await frame();
  };
  /** Press a key, with Shift if asked. */
  const key = async (k, shift = false) => {
    if (shift) await p.keyboard.down('Shift');
    await p.keyboard.press(k);
    if (shift) await p.keyboard.up('Shift');
    await frame();
  };
  /** An empty point near `near` with nothing within 12 pixels. */
  const freeNear = near => p.evaluate(q => {
    const { renderer } = window.p4;
    const clear = (x, y) => [-12, 0, 12].every(dx => [-12, 0, 12].every(dy => !renderer.hitTest(x + dx, y + dy)));
    for (let r = 0; r < 400; r += 6) for (let a = 0; a < 360; a += 20) {
      const x = Math.round(q.x + r * Math.cos(a * Math.PI / 180));
      const y = Math.round(q.y + r * Math.sin(a * Math.PI / 180));
      if (clear(x, y)) return { x, y };
    }
    return null;
  }, near);
  /** The controller's state, the selection, and the new ways and nodes still in the data. */
  const edit = () => p.evaluate(() => {
    const { controller, graph } = window.p4;
    const live = m => [...m.values()].filter(e => e.id < 0 && !e.deleted);
    return {
      state: controller.state.constructor.name,
      selected: controller.state.selection.map(e => `${e.type}/${e.id}`),
      ways: live(graph.ways).map(w => w.nodes.map(n => n.id)),
      wayIds: live(graph.ways).map(w => w.id),
      nodes: live(graph.nodes).length
    };
  });
  /** Map pixels of a node. */
  const at = id => p.evaluate(i => {
    const n = window.p4.graph.nodes.get(i);
    const q = window.p4.view.map.project([n.lon, n.lat]);
    return { x: q.x, y: q.y };
  }, id);
  const a = await freeNear({ x: 500, y: 300 });
  const b = await freeNear({ x: a.x + 80, y: a.y });
  const c = await freeNear({ x: a.x + 80, y: a.y + 80 });
  await click(a);
  let e = await edit();
  check('a click on empty map starts a way', e.state === 'DrawWay' && e.ways.length === 1 && e.ways[0].length === 1, JSON.stringify(e));
  await key('o');
  e = await edit();
  check('O right after starting a way changes nothing, where Potlatch 3 deletes the way', e.state === 'DrawWay' && e.ways.length === 1 && e.ways[0].length === 1, JSON.stringify(e));
  await key('z');
  e = await edit();
  check('Z right after starting a way takes it back', e.state === 'NoSelection' && e.ways.length === 0 && e.nodes === 0, JSON.stringify(e));
  await key('Z', true);
  e = await edit();
  check('Shift+Z then brings it back and continues drawing it, as before the undo', e.state === 'DrawWay' && e.ways.length === 1 && e.ways[0].length === 1, JSON.stringify(e));
  await click(b);
  await click(c);
  await key('Enter');
  e = await edit();
  check('clicks add nodes and Enter ends the way, leaving it selected', e.state === 'SelectedWay' && e.ways.length === 1 && e.ways[0].length === 3 && e.selected[0] === `way/${e.wayIds[0]}`, JSON.stringify(e));
  await p.screenshot({ path: 'screenshots/e2e-drawn.png' });
  const middle = (await edit()).ways[0][1];
  await click(await at(middle));
  e = await edit();
  check('a click on a node of the selected way selects the node', e.state === 'SelectedWayNode' && e.selected[0] === `node/${middle}`, JSON.stringify(e));
  await key('x');
  e = await edit();
  check('X splits the way at the node', e.state === 'SelectedWay' && e.ways.length === 2 && e.ways.every(w => w.length === 2), JSON.stringify(e));
  await key('z');
  e = await edit();
  check('Z undoes the split', e.ways.length === 1 && e.ways[0].length === 3, JSON.stringify(e));
  for (let i = 0; i < 3; i++) await key('z');
  e = await edit();
  check('undoing the drawing leaves no new way or node', e.ways.length === 0 && e.nodes === 0, JSON.stringify(e));
  const info = await p.evaluate(() => [...document.getElementById('sidebar').children].map(e => e.className).join());
  check('the sidebar has the point palette when nothing is selected', info === 'pp-panel', info);

  const poiAt = await freeNear({ x: 700, y: 500 });
  await click(poiAt);
  await click(poiAt);
  e = await edit();
  check('a double click on empty map adds a POI, as in Potlatch 3', e.state === 'SelectedPOINode' && e.ways.length === 0 && e.nodes === 1, JSON.stringify(e));
  await key('Delete');
  e = await edit();
  check('Delete deletes the selected POI', e.state === 'NoSelection' && e.nodes === 0, JSON.stringify(e));
  await p.evaluate(() => { window.p4.view.slowRedraw = window.p4.view.redraw; window.p4.view.redraw = () => {}; });
  await p.mouse.click(box.x + poiAt.x, box.y + poiAt.y);
  await p.mouse.click(box.x + poiAt.x, box.y + poiAt.y);
  await p.evaluate(() => { window.p4.view.redraw = window.p4.view.slowRedraw; window.p4.view.redraw(); });
  await frame();
  e = await edit();
  check('a double click whose second click comes before the first node is drawn still adds a POI, not a way', e.state === 'SelectedPOINode' && e.ways.length === 0 && e.nodes === 1, JSON.stringify(e));
  await key('Backspace');
  e = await edit();
  check('Backspace deletes the selected POI too', e.state === 'NoSelection' && e.nodes === 0, JSON.stringify(e));

  const d1 = await freeNear({ x: 300, y: 600 });
  const d2 = await freeNear({ x: d1.x + 60, y: d1.y });
  const d3 = await freeNear({ x: d1.x + 120, y: d1.y });
  await click(d1);
  await click(d2);
  await click(d3);
  await key('Delete');
  e = await edit();
  check('Delete while drawing takes back the last node', e.state === 'DrawWay' && e.ways.length === 1 && e.ways[0].length === 2 && e.nodes === 2, JSON.stringify(e));
  await key('Escape');
  e = await edit();
  check('Esc ends the way, leaving it selected', e.state === 'SelectedWay' && e.ways.length === 1, JSON.stringify(e));
  await key('Delete', true);
  e = await edit();
  check('Shift+Delete deletes the selected way and its untagged nodes', e.state === 'NoSelection' && e.ways.length === 0 && e.nodes === 0, JSON.stringify(e));
  await key('z');
  e = await edit();
  check('Z brings the deleted way back', e.ways.length === 1 && e.ways[0].length === 2, JSON.stringify(e));
  await p.close();

  /** Open the Jerusalem data at a node, at zoom 19. */
  const openAt = async (lat, lon) => {
    const r = await open(`?fixture=test/fixtures/jerusalem.json&bg=none&zoom=19&lat=${lat}&lon=${lon}`);
    p = r.p;
    await frame();
  };
  /** Whole map pixels where a click hits way `id`, preferably still 2 pixels away, so not near its nodes or anything else. */
  const onWay = id => p.evaluate(i => {
    const { graph, renderer, view } = window.p4;
    const w = graph.ways.get(i);
    const v = view.view();
    for (const r of [2, 0]) for (const t of [0.5, 0.3, 0.7]) for (let j = 1; j < w.nodes.length; j++) {
      const only = (x, y) => [-r, 0, r].every(dx => [-r, 0, r].every(dy => renderer.hitTest(x + dx, y + dy) === w));
      const q = view.map.project([w.nodes[j - 1].lon + t * (w.nodes[j].lon - w.nodes[j - 1].lon), w.nodes[j - 1].lat + t * (w.nodes[j].lat - w.nodes[j - 1].lat)]);
      const x = Math.round(q.x);
      const y = Math.round(q.y);
      if (x > 40 && y > 40 && x < v.width - 40 && y < v.height - 40 && only(x, y)) return { x, y };
    }
    return null;
  }, id);
  /** Select way `id` by clicking it. */
  const selectWay = async id => click(await onWay(id));
  /** The node ids of way `id`. */
  const wayNodes = id => p.evaluate(i => window.p4.graph.ways.get(i).nodes.map(n => n.id), id);
  /** Lat/lon of node `id`. */
  const pos = id => p.evaluate(i => {
    const n = window.p4.graph.nodes.get(i);
    return [n.lat, n.lon];
  }, id);

  const jlat = 31.7770;
  const jlon = 35.2165;
  await openAt(jlat, jlon);
  const way = await p.evaluate(() => {
    const { graph, view, renderer } = window.p4;
    const v = view.view();
    const inView = n => {
      const q = view.map.project([n.lon, n.lat]);
      return q.x > 80 && q.y > 80 && q.x < v.width - 80 && q.y < v.height - 80;
    };
    for (const w of graph.ways.values()) {
      if (!w.tags.highway || w.nodes.length < 5 || w.isArea() || w.parentRelations.length > 0 || !w.nodes.every(inView)) continue;
      const mid = w.nodes.slice(1, -1).filter(n => n.parents.size === 1 && !n.hasInterestingTags());
      if (mid.length > 1) return w.id;
    }
    return null;
  });
  check('found a way of five nodes or more in view, not in a relation', !!way, String(way));
  await selectWay(way);
  const nodes0 = await wayNodes(way);
  const n1 = nodes0[1];
  const p1 = await pos(n1);
  const s1 = await at(n1);
  await hover(s1);
  await p.mouse.down();
  for (let i = 1; i <= 5; i++) await p.mouse.move(box.x + s1.x + i * 8, box.y + s1.y + i * 4);
  await p.mouse.up();
  await frame();
  e = await edit();
  const moved = await pos(n1);
  check('dragging a node of the selected way moves it and selects it', e.state === 'SelectedWayNode' && e.selected[0] === `node/${n1}` && moved[1] > p1[1] && moved[0] < p1[0], JSON.stringify({ e, p1, moved }));
  const dropped = await p.evaluate(([x, y, n]) => window.p4.renderer.hitTest(x, y)?.id === n, [s1.x + 40, s1.y + 20, n1]);
  check('the dragged node is drawn where it was dropped', dropped);
  await key('z');
  check('one Z puts the dragged node back', JSON.stringify(await pos(n1)) === JSON.stringify(p1));
  await p.evaluate(() => {
    const r = window.p4.renderer;
    const draw = r.draw.bind(r);
    window.draws = [];
    r.draw = (ctx, v, d) => {
      window.draws.push(d ? 'drag' : 'main');
      draw(ctx, v, d);
    };
  });
  await hover(s1);
  await p.mouse.down();
  for (let i = 1; i <= 5; i++) {
    await p.mouse.move(box.x + s1.x + i * 8, box.y + s1.y + i * 4);
    await frame();
  }
  const during = await p.evaluate(([w, n]) => ({ way: window.p4.renderer.dragged.has(window.p4.graph.ways.get(w)), node: window.p4.renderer.dragged.has(window.p4.graph.nodes.get(n)), draws: window.draws.splice(0) }), [way, n1]);
  await p.mouse.up();
  await frame();
  const afterDrag = await p.evaluate(() => ({ dragged: window.p4.renderer.dragged.size, draws: window.draws.splice(0) }));
  check('while a node is dragged, only its ways are redrawn, on their own layer', during.way && during.node && during.draws.includes('main') && !during.draws.slice(during.draws.indexOf('drag')).includes('main') && during.draws.filter(d => d === 'drag').length >= 4, JSON.stringify(during));
  check('after the drag they are drawn with the rest again', afterDrag.dragged === 0 && afterDrag.draws.includes('main'), JSON.stringify(afterDrag));
  await key('z');
  await hover(s1);
  await p.mouse.down();
  for (let i = 1; i <= 5; i++) await p.mouse.move(box.x + s1.x + i * 8, box.y + s1.y + i * 4);
  await key('Escape');
  await p.mouse.up();
  await frame();
  const escaped = await p.evaluate(n => ({ modified: window.p4.graph.nodes.get(n).modified, undo: window.p4.undo.canUndo() }), n1);
  check('Esc while dragging a node puts it back, unmodified and with nothing to undo', JSON.stringify(await pos(n1)) === JSON.stringify(p1) && !escaped.modified && !escaped.undo, JSON.stringify(escaped));
  await selectWay(way);
  await hover(s1);
  await p.mouse.down();
  for (let i = 1; i <= 5; i++) await p.mouse.move(box.x + s1.x + i * 8, box.y + s1.y + i * 4);
  await frame();
  await p.evaluate(([x, y]) => {
    window.dispatchEvent(new Event('blur'));
    for (let i = 1; i <= 5; i++) document.body.dispatchEvent(new MouseEvent('mousemove', { clientX: x + i * 20, clientY: y + i * 10, buttons: 0, bubbles: true }));
  }, [box.x + s1.x + 40, box.y + s1.y + 20]);
  await frame();
  const lost = await p.evaluate(() => ({ state: window.p4.controller.state.constructor.name, press: !!window.p4.view.press }));
  const lostAt = await p.evaluate(([x, y, n]) => window.p4.renderer.hitTest(x, y)?.id === n, [s1.x + 40, s1.y + 20, n1]);
  check('when the release is lost, as after the window loses focus, the first move with no button pressed ends the drag, with the node where it was dragged to', lost.state === 'SelectedWayNode' && !lost.press && lostAt, JSON.stringify({ lost, lostAt }));
  await p.mouse.up();
  await key('z');

  await p.evaluate(() => window.p4.controller.select([]));
  await frame();
  const mid = await onWay(way);
  /** The colour of the data layer at `mid`. */
  const colour = () => p.evaluate(q => {
    const c = window.p4.view.canvas;
    const k = c.width / c.clientWidth;
    return [...c.getContext('2d').getImageData(q.x * k, q.y * k, 1, 1).data].join();
  }, mid);
  const plain = await colour();
  await p.evaluate(w => window.p4.graph.ways.get(w).setTag('highway', 'motorway', window.p4.undo.addAction), way);
  await frame();
  const motorway = await colour();
  await key('z');
  check('a tag change is drawn at once, and so is its undo', plain !== motorway && (await colour()) === plain, `${plain} -> ${motorway}`);

  await selectWay(way);
  await click(await at(n1));
  await key('Period');
  e = await edit();
  check('"." selects the next node of the way', e.selected[0] === `node/${nodes0[2]}`, JSON.stringify(e));
  await key('Comma');
  await key('Comma');
  e = await edit();
  check('"," selects the previous node', e.selected[0] === `node/${nodes0[0]}`, JSON.stringify(e));
  await key('Period', true);
  e = await edit();
  check('Shift+"." moves ten nodes on, stopping at the end', e.selected[0] === `node/${nodes0[Math.min(10, nodes0.length - 1)]}`, JSON.stringify(e));
  await key('w');
  e = await edit();
  check('W selects the way of the selected node', e.state === 'SelectedWay' && e.selected[0] === `way/${way}`, JSON.stringify(e));
  await key('v');
  check('V reverses the selected way', JSON.stringify(await wayNodes(way)) === JSON.stringify(nodes0.slice().reverse()));
  await key('z');
  await click(await at(n1));
  await key('Minus');
  e = await edit();
  const minus = await p.evaluate(i => window.p4.graph.nodes.get(i).deleted, n1);
  check('"-" takes an untagged node out of its only way and deletes it', e.state === 'SelectedWay' && minus && !(await wayNodes(way)).includes(n1), JSON.stringify(e));
  await key('z');
  check('Z puts the node back in its place', JSON.stringify(await wayNodes(way)) === JSON.stringify(nodes0));
  await click(await at(nodes0[2]));
  await key('Delete');
  check('Delete deletes the selected node of a way', await p.evaluate(i => window.p4.graph.nodes.get(i).deleted, nodes0[2]) && (await edit()).state === 'SelectedWay');
  await key('z');
  await click(await at(nodes0[2]));
  await key('Backspace');
  check('Backspace deletes the selected node of a way too', await p.evaluate(i => window.p4.graph.nodes.get(i).deleted, nodes0[2]) && (await edit()).state === 'SelectedWay');
  await key('z');

  await click(await onWay(way), ['Shift']);
  e = await edit();
  check('Shift+click on the selected way adds a node to it and selects the node', e.state === 'SelectedWayNode' && (await wayNodes(way)).length === nodes0.length + 1 && e.nodes === 1, JSON.stringify(e));
  await key('z');

  /** Send the controller a Shift+click at map pixels over nothing, as a click on empty map. */
  const shiftClickEmpty = q => p.evaluate(([x, y]) => {
    const { controller, view } = window.p4;
    for (const type of ['down', 'up']) {
      const ll = view.map.unproject([x, y]);
      controller.mouseEvent({ type, x, y, lat: ll.lat, lon: ll.lng, shiftKey: true, ctrlKey: false, altKey: false }, null);
    }
    return controller.state.constructor.name;
  }, [q.x, q.y]);
  await p.evaluate(n => window.p4.controller.select([window.p4.graph.nodes.get(n)]), nodes0[1]);
  const points = await Promise.all(nodes0.map(at));
  const lengths = points.slice(1).map((q, i) => Math.hypot(q.x - points[i].x, q.y - points[i].y));
  const longest = lengths.indexOf(Math.max(...lengths));
  const [m2, m3] = [points[longest], points[longest + 1]];
  const len = lengths[longest];
  const off = Math.min(30, len / 4);
  let st = await shiftClickEmpty({ x: (m2.x + m3.x) / 2 + off * (m2.y - m3.y) / len, y: (m2.y + m3.y) / 2 + off * (m3.x - m2.x) / len });
  const bent = await wayNodes(way);
  check('Shift+click on empty map with a node selected adds a node there to the middle of the nearest segment', st === 'SelectedWay' && bent.length === nodes0.length + 1 && bent[longest + 1] < 0, JSON.stringify({ st, bent, longest }));
  await key('z');
  await p.evaluate(n => window.p4.controller.select([window.p4.graph.nodes.get(n)]), nodes0[1]);
  const [m0, m1] = [await at(nodes0[0]), await at(nodes0[1])];
  const first = await pos(nodes0[0]);
  st = await shiftClickEmpty({ x: m0.x + (m0.x - m1.x) * 0.5, y: m0.y + (m0.y - m1.y) * 0.5 });
  const movedFirst = await pos(nodes0[0]);
  check('Shift+click beyond the first node moves that node there, where Potlatch 3 fails', st === 'SelectedWay' && JSON.stringify(movedFirst) !== JSON.stringify(first) && (await wayNodes(way)).length === nodes0.length, JSON.stringify({ st, first, movedFirst }));
  await key('z');

  await selectWay(way);
  const before2 = await Promise.all(nodes0.map(pos));
  const grab = await onWay(way);
  await hover(grab);
  await p.mouse.down();
  await new Promise(r => setTimeout(r, 400));
  for (let i = 1; i <= 5; i++) await p.mouse.move(box.x + grab.x + i * 6, box.y + grab.y + i * 6);
  await p.mouse.up();
  await frame();
  const after2 = await Promise.all(nodes0.map(pos));
  const shifts = after2.map((q, i) => [q[0] - before2[i][0], q[1] - before2[i][1]]);
  check('dragging the selected way moves all its nodes alike', shifts.every(d => d[0] < 0 && d[1] > 0 && Math.abs(d[0] - shifts[0][0]) < 1e-9 && Math.abs(d[1] - shifts[0][1]) < 1e-9), JSON.stringify(shifts[0]));
  await key('z');
  check('one Z moves the way back', JSON.stringify(await Promise.all(nodes0.map(pos))) === JSON.stringify(before2));

  await selectWay(way);
  const s2 = await at(nodes0[2]);
  await click(s2, ['Shift']);
  e = await edit();
  check('Shift+click on a node of the selected way starts a new way from it', e.state === 'DrawWay' && e.ways.length === 1 && e.ways[0][0] === nodes0[2], JSON.stringify(e));
  await click(await at(nodes0[3]));
  await key('f');
  e = await edit();
  check('F follows the way that the last two nodes are on', e.ways[0].join() === nodes0.slice(2, 5).join(), JSON.stringify(e));
  await key('Escape');
  for (let i = 0; i < 3; i++) await key('z');
  e = await edit();
  check('undoing the new way leaves the nodes it started from as they were', e.ways.length === 0 && await p.evaluate(ids => ids.every(i => !window.p4.graph.nodes.get(i).modified && !window.p4.graph.nodes.get(i).deleted), nodes0), JSON.stringify(e));

  await selectWay(way);
  await click(s2, ['Shift']);
  await key('Escape');
  e = await edit();
  check('Esc right after starting a way from a node leaves nothing to undo', e.state === 'NoSelection' && e.ways.length === 0 && !(await p.evaluate(() => window.p4.undo.canUndo())), JSON.stringify(e));
  await key('Z', true);
  e = await edit();
  check('and nothing to redo, so Shift+Z cannot bring back a way of one node, where Potlatch 3 does', e.ways.length === 0, JSON.stringify(e));

  await selectWay(way);
  await click(s2, ['Shift']);
  await click(await freeNear({ x: s2.x + 60, y: s2.y - 60 }));
  for (let i = 0; i < 2; i++) await key('z');
  for (let i = 0; i < 2; i++) await key('Z', true);
  e = await edit();
  const linked = await p.evaluate(([w, n]) => {
    const { graph } = window.p4;
    const nw = [...graph.ways.values()].find(x => x.id < 0 && !x.deleted);
    return { nodes: nw?.nodes.map(x => x.id), linked: nw ? graph.nodes.get(n).parents.has(nw) : false, w };
  }, [way, nodes0[2]]);
  check('undoing and redoing a way started from a node keeps them linked, unlike Potlatch 3', linked.nodes?.[0] === nodes0[2] && linked.nodes.length === 2 && linked.linked, JSON.stringify(linked));
  await selectWay(way);
  await key('Backspace', true);
  const kept = await p.evaluate(n => window.p4.graph.nodes.get(n).deleted, nodes0[2]);
  check('deleting the old way with Shift+Backspace then keeps the node the new way uses, so the upload has no missing node', !kept);
  await p.close();

  /**
   * Press Z and Shift+Z in every order of up to three of each at every point of the undo history, as the keyboard
   * does, and return the orders after which the data or the undo history differ from before. An order that reaches
   * either end of the history is undone again and skipped.
   */
  const balancedUndoRedo = () => p.evaluate(async () => {
    const { graph, undo } = window.p4;
    const stacks = undo;
    const depths = () => [stacks.undoActions.length, stacks.redoActions.length];
    const press = async shift => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: shift ? 'Z' : 'z', code: 'KeyZ', keyCode: 90, shiftKey: shift, bubbles: true, cancelable: true }));
      await null;
    };
    const parents = e => [...e.parents].map(x => `${x.type}${x.id}`).sort();
    const tags = t => Object.entries(t).sort();
    const state = () => JSON.stringify({
      nodes: [...graph.nodes.values()].map(n => [n.id, n.lat, n.lon, tags(n.tags), n.modified, n.deleted, parents(n)]),
      ways: [...graph.ways.values()].map(w => [w.id, w.nodes.map(n => n.id), tags(w.tags), w.modified, w.deleted, parents(w)]),
      relations: [...graph.relations.values()].map(r => [r.id, r.members, tags(r.tags), r.modified, r.deleted, parents(r)]),
      depths: depths()
    });
    const orders = [];
    const add = (o, u, r) => {
      if (u === 0 && r === 0) orders.push(o);
      if (u > 0) add(`${o}u`, u - 1, r);
      if (r > 0) add(`${o}r`, u, r - 1);
    };
    for (let n = 1; n <= 3; n++) add('', n, n);
    const top = state();
    const startDepth = stacks.undoActions.length;
    const failed = [];
    let tested = 0;
    let position = 0;
    for (;;) {
      const before = state();
      for (const order of orders) {
        const done = [];
        for (const step of order) {
          const d = depths().join();
          await press(step === 'r');
          if (depths().join() === d) break;
          done.push(step);
        }
        if (done.length < order.length) {
          for (const step of done.reverse()) await press(step === 'u');
          continue;
        }
        tested++;
        if (state() !== before) failed.push(`${position}:${order}`);
      }
      const d = depths()[0];
      if (d === 0) break;
      await press(false);
      if (depths()[0] === d) break;
      position++;
    }
    while (stacks.undoActions.length < startDepth) await press(true);
    return { tested, positions: position + 1, failed, backAtTop: state() === top };
  });

  await openAt(jlat, jlon);
  await selectWay(way);
  await click(await at(nodes0[1]));
  await key('x');
  const rest = (await edit()).wayIds[0];
  const g1 = await at(nodes0[0]);
  await hover(g1);
  await p.mouse.down();
  for (let i = 1; i <= 5; i++) await p.mouse.move(box.x + g1.x + i * 6, box.y + g1.y - i * 4);
  await p.mouse.up();
  await frame();
  await click(await at(nodes0[0]), ['Shift']);
  const f1 = await freeNear({ x: g1.x - 60, y: g1.y + 60 });
  await click(f1);
  await click(await onWay(rest));
  await key('Enter');
  const spot = await freeNear({ x: f1.x - 80, y: f1.y });
  await click(spot);
  await click(spot);
  await key('Escape');
  await click(await freeNear({ x: spot.x, y: spot.y + 80 }));
  await click(await freeNear({ x: spot.x + 60, y: spot.y + 80 }));
  await key('Enter');
  await key('v');
  const drawn = (await edit()).wayIds;
  await key('Delete', true);
  let pairs = await balancedUndoRedo();
  check('after drawing, splitting, dragging, joining, adding a POI, reversing and deleting, every order of up to three Z and as many Shift+Z changes nothing', pairs.failed.length === 0 && pairs.backAtTop && pairs.tested > 100, JSON.stringify({ ...pairs, drawn }));
  await click(await freeNear({ x: box.width - 200, y: box.height - 150 }));
  await click(await freeNear({ x: box.width - 140, y: box.height - 150 }));
  pairs = await balancedUndoRedo();
  check('so does it in the middle of drawing a way', pairs.failed.length === 0 && pairs.backAtTop && pairs.tested > 100, JSON.stringify(pairs));
  await p.evaluate(() => window.p4.controller.select([]));
  await click(await freeNear({ x: box.width - 260, y: box.height - 220 }));
  pairs = await balancedUndoRedo();
  const drawing = await edit();
  check('and right after starting a way, which stays in drawing', pairs.failed.length === 0 && pairs.backAtTop && drawing.state === 'DrawWay', JSON.stringify({ ...pairs, state: drawing.state }));
  await p.close();

  await openAt(31.7770, 35.2165);
  const e1 = await freeNear({ x: 400, y: 400 });
  await click(e1);
  await click(await freeNear({ x: e1.x + 70, y: e1.y + 30 }));
  await key('z');
  e = await edit();
  check('Z after two clicks on empty map leaves no new node, unlike Potlatch 3', e.ways.length === 0 && e.nodes === 0, JSON.stringify(e));
  await key('Z', true);
  e = await edit();
  check('Shift+Z then brings back the way with both nodes', e.ways.length === 1 && e.ways[0].length === 2 && e.nodes === 2, JSON.stringify(e));
  await p.close();

  // Editing on an empty map, in a block of its own so that its names stay apart from the other checks'.
  {
    ({ p } = await open('?bg=none&zoom=19&lat=0.001&lon=0.001'));
    await frame();
    /** Create a way with `tags` through nodes at map pixels or existing node ids, and return its id and node ids. */
    const makeWay = (pts, tags = { highway: 'path' }) => p.evaluate(([pts, tags]) => {
      const { graph, undo, view } = window.p4;
      const nodes = pts.map(q => (typeof q === 'number' ? graph.nodes.get(q) : (ll => graph.createNode({}, ll.lat, ll.lng, undo.addAction))(view.map.unproject(q))));
      return { way: graph.createWay(tags, nodes, undo.addAction).id, nodes: nodes.map(n => n.id) };
    }, [pts, tags]);
    /** Create a POI with `tags` at map pixels and return its id. */
    const makePOI = (q, tags) => p.evaluate(([q, tags]) => {
      const { graph, undo, view } = window.p4;
      const ll = view.map.unproject(q);
      return graph.createNode(tags, ll.lat, ll.lng, undo.addAction).id;
    }, [q, tags]);
    /** The middle of the segment between two nodes, in map pixels. */
    const between = async (n1, n2) => {
      const [q1, q2] = [await at(n1), await at(n2)];
      return { x: (q1.x + q2.x) / 2, y: (q1.y + q2.y) / 2 };
    };
    /** Whether node `id` is in the view. */
    const inView = id => p.evaluate(i => window.p4.controller.onScreen(window.p4.graph.nodes.get(i)), id);
    const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
    const wa = await makeWay([[200, 200], [400, 200], [600, 200]]);
    const poi = await makePOI([300, 240], { amenity: 'bench' });
    await frame();
    await click(await between(wa.nodes[0], wa.nodes[1]));
    await click(await at(poi), ['Shift']);
    let e = await edit();
    check('Shift+click on a POI with a way selected adds the POI to the way', e.state === 'SelectedWay' && same(await wayNodes(wa.way), [wa.nodes[0], poi, wa.nodes[1], wa.nodes[2]]), JSON.stringify(e));
    await key('.');
    e = await edit();
    check('"." with a way selected selects its first node', e.state === 'SelectedWayNode' && e.selected[0] === `node/${wa.nodes[0]}`, JSON.stringify(e));
    await click(await between(wa.nodes[1], wa.nodes[2]), ['Shift']);
    e = await edit();
    const inserted = await wayNodes(wa.way);
    check('Shift+click on the way with one of its nodes selected adds a node there and selects it', inserted.length === 5 && e.state === 'SelectedWayNode' && e.selected[0] === `node/${inserted[3]}`, JSON.stringify({ e, inserted }));
    await hover({ x: 520, y: 300 });
    await key('o');
    await key('x');
    const dragging = (await edit()).state;
    await click({ x: 520, y: 300 });
    const replaced = await wayNodes(wa.way);
    const replacement = await at(replaced[3]);
    e = await edit();
    check('O replaces the selected node with a new one at the mouse, to be dragged, which other keys do not stop, as in Potlatch 3', dragging === 'DragWayNode' && replaced[3] !== inserted[3] && Math.hypot(replacement.x - 520, replacement.y - 300) < 1
      && await p.evaluate(n => window.p4.graph.nodes.get(n).deleted, inserted[3]) && e.selected[0] === `node/${replaced[3]}`, JSON.stringify({ dragging, replaced, replacement, e }));
    await key('z');
    check('Z puts the old node back', same(await wayNodes(wa.way), inserted), JSON.stringify(await wayNodes(wa.way)));
    await click(await between(wa.nodes[0], poi));
    await key(',');
    await key('x');
    e = await edit();
    check('"," with a way selected selects its first node, and X at the end of a way splits nothing', e.state === 'SelectedWayNode' && e.selected[0] === `node/${inserted[0]}` && same(await wayNodes(wa.way), inserted) && e.wayIds.length === 1, JSON.stringify(e));
    const pw = await makeWay([[200, 400], [300, 400], [400, 450], [300, 500]]);
    await p.evaluate(([w, n]) => window.p4.graph.ways.get(w).appendNode(window.p4.graph.nodes.get(n), window.p4.undo.addAction), [pw.way, pw.nodes[1]]);
    await frame();
    await click(await between(pw.nodes[0], pw.nodes[1]));
    await key('.');
    await key('.');
    await key('x');
    e = await edit();
    const loop = (await p.evaluate(n => window.p4.graph.nodes.get(n).parentWays.map(w => w.id), pw.nodes[2]))[0];
    check('X at the junction of a P-shaped way splits off its loop, as in Potlatch 3', e.state === 'SelectedWay' && same(await wayNodes(pw.way), pw.nodes.slice(0, 2))
      && same(await wayNodes(loop), [pw.nodes[1], pw.nodes[2], pw.nodes[3], pw.nodes[1]]), JSON.stringify({ e, loop: await wayNodes(loop) }));
    const wc = await makeWay([[200, 600], [400, 600], [600, 600]]);
    const wd = await makeWay([[400, 680], wc.nodes[1]]);
    await frame();
    await click(await between(wc.nodes[0], wc.nodes[1]));
    await click(await at(wc.nodes[1]));
    await key('-');
    e = await edit();
    check('"-" takes a junction node out of the selected way only', e.state === 'SelectedWay' && same(await wayNodes(wc.way), [wc.nodes[0], wc.nodes[2]]) && same(await wayNodes(wd.way), wd.nodes), JSON.stringify(e));
    const wl = await makeWay([[200, 700], [400, 700], [box.width + 1500, 700]]);
    await frame();
    await click(await between(wl.nodes[0], wl.nodes[1]));
    await key('n');
    await new Promise(r => setTimeout(r, 700));
    const lastShown = await inView(wl.nodes[2]);
    await key('.');
    await key('n');
    await new Promise(r => setTimeout(r, 700));
    e = await edit();
    check('N shows the other end of the selected way, and N with its node selected goes back to its first node and selects the way, as in Potlatch 3', lastShown && await inView(wl.nodes[0]) && e.state === 'SelectedWay' && e.selected[0] === `way/${wl.way}`, JSON.stringify(e));
    const wv = await makeWay([[60, 120], [120, 120], [180, 120]]);
    await frame();
    /** Select the way's first node and pass a mouse release over its node `index` straight to the controller, as comes only after a press elsewhere. */
    const releaseOnNode = async (index, shiftKey) => {
      await click(await between(wv.nodes[0], wv.nodes[1]));
      await key('.');
      return p.evaluate(([n, shiftKey]) => {
        const { controller, graph, view } = window.p4;
        const node = graph.nodes.get(n);
        const q = view.map.project([node.lon, node.lat]);
        controller.mouseEvent({ type: 'up', x: q.x, y: q.y, lat: node.lat, lon: node.lon, shiftKey, ctrlKey: false, altKey: false }, node);
        return { state: controller.state.constructor.name, selected: controller.state.selection.map(x => x.id), way: controller.state.selectedWay?.nodes.map(x => x.id) };
      }, [wv.nodes[index], shiftKey]);
    };
    const released = await releaseOnNode(1, false);
    const shiftReleased = await releaseOnNode(1, true);
    check('with a node of a way selected, a mouse release on another node of the way selects that node, and with Shift starts a way from it, as in Potlatch 3',
      released.state === 'SelectedWayNode' && same(released.selected, [wv.nodes[1]]) && shiftReleased.state === 'DrawWay' && same(shiftReleased.way, [wv.nodes[1]]), JSON.stringify({ released, shiftReleased }));
    await key('Escape');
    await p.evaluate(() => window.p4.controller.select([]));
    await p.evaluate(() => window.p4.view.map.jumpTo({ center: [0.001, 0.001] }));
    await frame();
    const poiA = await makePOI([700, 200], { amenity: 'bench' });
    const poiB = await makePOI([780, 200], { note: 'b' });
    const poiC = await makePOI([860, 200], { note: 'c' });
    const route = await p.evaluate(n => window.p4.graph.createRelation({ type: 'route', route: 'hiking' }, [{ type: 'node', ref: n, role: 'stop' }], window.p4.undo.addAction).id, poiA);
    await frame();
    await click(await at(poiA));
    e = await edit();
    const poiSelected = e.state === 'SelectedPOINode' && e.selected[0] === `node/${poiA}`;
    await click(await at(poiB));
    await key('r');
    await key('R', true);
    const b = await p.evaluate(([n, r]) => ({ tags: window.p4.graph.nodes.get(n).tags, member: window.p4.graph.relations.get(r).members.some(m => m.ref === n) }), [poiB, route]);
    check('a click selects a POI, and R and Shift+R give the next POI its tags and relations', poiSelected && same(b, { tags: { note: 'b', amenity: 'bench' }, member: true }), JSON.stringify(b));
    await click(await between(wa.nodes[0], poi));
    await click(await at(wa.nodes[1]));
    await key('r');
    check('R gives a node of a way the tags of the POI selected before', (await p.evaluate(n => window.p4.graph.nodes.get(n).tags.amenity, wa.nodes[1])) === 'bench');
    await click(await at(poiA));
    await click(await at(poiB), ['Control']);
    const two = (await edit()).selected;
    await click(await at(poiC), ['Control']);
    const three = (await edit()).selected;
    await click(await at(poiB), ['Control']);
    const less = (await edit()).selected;
    await click(await at(poiC), ['Control']);
    e = await edit();
    check('Ctrl+click adds POIs to the selection and takes them out again, back to one selected POI', same(two, [`node/${poiA}`, `node/${poiB}`]) && same(three, [...two, `node/${poiC}`])
      && same(less, [`node/${poiA}`, `node/${poiC}`]) && e.state === 'SelectedPOINode' && same(e.selected, [`node/${poiA}`]), JSON.stringify({ two, three, less, e }));
    const wj = await makeWay([[700, 320], [900, 320]]);
    const poiJ = await makePOI([800, 320], { amenity: 'waste_basket' });
    await frame();
    await click(await at(poiJ));
    await key('j');
    check('J adds a POI to the way under it, as in Potlatch 3', same(await wayNodes(wj.way), [wj.nodes[0], poiJ, wj.nodes[1]]), JSON.stringify(await wayNodes(wj.way)));
    const merged = [];
    for (const [shape, newerFirst] of [['first to last', false], ['last to first', false], ['last to last', true]]) {
      const y0 = 380 + merged.length * 60;
      const x = await makeWay([[650, y0], [750, y0]]);
      const ends = { 'first to last': [[850, y0 + 40], x.nodes[0]], 'last to first': [x.nodes[1], [850, y0 + 40]], 'last to last': [[850, y0 + 40], x.nodes[1]] }[shape];
      const y = await makeWay(ends);
      await frame();
      await p.evaluate(() => window.p4.controller.select([]));
      const [one, other] = newerFirst ? [y, x] : [x, y];
      await click(await between(...one.nodes));
      await click(await between(...other.nodes), ['Control']);
      await key('j');
      merged.push([await wayNodes(x.way), await p.evaluate(w => window.p4.graph.ways.get(w).deleted, y.way), [...x.nodes, ...y.nodes]]);
    }
    check('J merges two selected ways joined first node to last node, last to first, or last to last, selected newer first, into the older way', same(merged.map(([n, d]) => [n.length, d]), [[3, true], [3, true], [3, true]])
      && same(merged[0][0], [merged[0][2][2], merged[0][2][0], merged[0][2][1]]) && same(merged[1][0], [merged[1][2][0], merged[1][2][1], merged[1][2][3]])
      && same(merged[2][0], [merged[2][2][0], merged[2][2][1], merged[2][2][2]]), JSON.stringify(merged));
    await p.evaluate(() => window.p4.controller.select([]));
    const poiD = await makePOI([450, 300], { amenity: 'bench' });
    await frame();
    const dragFrom = await at(poiD);
    const startLL = await p.evaluate(n => [window.p4.graph.nodes.get(n).lat, window.p4.graph.nodes.get(n).lon], poiD);
    const dragPOI = async escape => {
      await click(dragFrom);
      await p.mouse.down();
      await new Promise(r => setTimeout(r, 350));
      for (let i = 1; i <= 5; i++) await p.mouse.move(box.x + dragFrom.x + i * 8, box.y + dragFrom.y + i * 6);
      if (escape) await key('Escape');
      else await key('x');
      await p.mouse.up();
      await frame();
      return p.evaluate(n => [window.p4.graph.nodes.get(n).lat, window.p4.graph.nodes.get(n).lon], poiD);
    };
    const undoDepth = () => p.evaluate(() => window.p4.undo.undoActions.length);
    const depth0 = await undoDepth();
    const escaped = await dragPOI(true);
    const depth1 = await undoDepth();
    const dropped = await dragPOI(false);
    const droppedAt = await at(poiD);
    await key('z');
    check('dragging a selected POI moves it, ignoring other keys, Esc while dragging leaves it, and one Z moves it back', same(escaped, startLL) && depth1 === depth0 && Math.hypot(droppedAt.x - dragFrom.x - 40, droppedAt.y - dragFrom.y - 30) < 1
      && !same(dropped, startLL) && same(await p.evaluate(n => [window.p4.graph.nodes.get(n).lat, window.p4.graph.nodes.get(n).lon], poiD), startLL), JSON.stringify({ escaped, depth0, depth1, droppedAt, dragFrom }));
    await p.evaluate(() => window.p4.controller.select([]));
    const d0 = { x: 650, y: 580 };
    const d1 = { x: 750, y: 580 };
    const d2 = { x: 850, y: 610 };
    await click(d0);
    await click(d1);
    await new Promise(r => setTimeout(r, 1100));
    const drawn = (await edit()).wayIds.at(-1);
    await click(d1);
    const kept = await wayNodes(drawn);
    const stillDrawing = (await edit()).state;
    await click(d2);
    await click(d2);
    e = await edit();
    check('while drawing, a click on the end node after a second does nothing, and a double click on it ends the way', stillDrawing === 'DrawWay' && kept.length === 2 && e.state === 'SelectedWay' && (await wayNodes(drawn)).length === 3, JSON.stringify({ kept, stillDrawing, e }));
    await p.evaluate(() => window.p4.controller.select([]));
    const t0 = { x: 650, y: 650 };
    await click(t0);
    await click({ x: 760, y: 650 });
    await key('r');
    await hover({ x: 820, y: 670 });
    await key('o');
    const replacingEnd = (await edit()).state;
    await click({ x: 820, y: 670 });
    const tw = (await edit()).wayIds.at(-1);
    const twNodes = await wayNodes(tw);
    const end = await at(twNodes[1]);
    check('R while drawing gives the way the tags of the way selected before, and O replaces its end node with one at the mouse', replacingEnd === 'DragWayNode' && twNodes.length === 2 && Math.hypot(end.x - 820, end.y - 670) < 1
      && (await p.evaluate(w => window.p4.graph.ways.get(w).tags.highway, tw)) === 'path', JSON.stringify({ replacingEnd, twNodes, end }));
    await p.evaluate(() => window.p4.controller.select([]));
    await click(await between(wl.nodes[0], wl.nodes[1]));
    await click(await at(wl.nodes[0]));
    const atStart = (await edit()).state;
    await click({ x: 200, y: 760 });
    const prepended = await wayNodes(wl.way);
    await key('Backspace');
    e = await edit();
    check('a click on the first node of the selected way draws on from it, and Backspace takes the new first node back', atStart === 'DrawWay' && prepended.length === 4 && prepended[0] < wl.nodes.at(-1)
      && same(prepended.slice(1), wl.nodes) && e.state === 'DrawWay' && same(await wayNodes(wl.way), wl.nodes), JSON.stringify({ atStart, prepended, e }));
    await key('Escape');
    await p.evaluate(() => window.p4.controller.select([]));
    const wo = await makeWay([[100, 300], [180, 300]]);
    await frame();
    await click({ x: 140, y: 250 });
    await click(await between(...wo.nodes));
    const wn = (await edit()).wayIds.at(-1);
    const ownNodes = await wayNodes(wn);
    await key('Escape');
    check('while drawing, a click on another way adds a junction node to both', ownNodes.length === 2 && (await wayNodes(wo.way)).length === 3 && (await wayNodes(wo.way))[1] === ownNodes[1], JSON.stringify({ ownNodes, wo: await wayNodes(wo.way) }));
    await p.evaluate(() => window.p4.controller.select([]));
    const s0 = { x: 100, y: 400 };
    const s1 = { x: 170, y: 400 };
    const s2 = { x: 170, y: 480 };
    await click(s0);
    await click(s1);
    await click(s2);
    const selfWay = (await edit()).wayIds.at(-1);
    await hover(s0);
    await click({ x: 135, y: 400 });
    const selfNodes = await wayNodes(selfWay);
    await key('Escape');
    check('while drawing, a click on the way being drawn adds a node to it there and draws on to it', selfNodes.length === 5 && selfNodes[1] === selfNodes[4], JSON.stringify(selfNodes));
    await p.evaluate(() => window.p4.controller.select([]));
    const q = await makeWay([[60, 520], [160, 520], [160, 640], [60, 640]], { building: 'yes' });
    await p.evaluate(([w, n]) => window.p4.graph.ways.get(w).appendNode(window.p4.graph.nodes.get(n), window.p4.undo.addAction), [q.way, q.nodes[0]]);
    await frame();
    /** Draw from node `from` of the building to node `to`, press F `follows` times, and return the drawn way's nodes as indexes of the building's nodes. */
    const follow = async (from, to, follows) => {
      await p.evaluate(() => window.p4.controller.select([]));
      await click(await between(q.nodes[0], q.nodes[1]));
      await click(await at(q.nodes[from]), ['Shift']);
      await click(await at(q.nodes[to]));
      for (let i = 0; i < follows; i++) await key('f');
      const drawn = await wayNodes((await edit()).wayIds.at(-1));
      await key('Escape');
      await key('Delete', true);
      return drawn.map(n => q.nodes.indexOf(n));
    };
    const backwards = await follow(2, 1, 2);
    const skipping = await follow(0, 2, 1);
    const skippingBack = await follow(2, 0, 1);
    check('F follows the closed way back past its first node, and on from two of its nodes that are not next to each other, in either direction', same(backwards, [2, 1, 0, 3]) && same(skipping, [0, 2, 3]) && same(skippingBack, [2, 0, 3]),
      JSON.stringify({ backwards, skipping, skippingBack }));
    await p.evaluate(() => {
      const r = window.p4.renderer;
      window.labels = [];
      for (const m of ['writeLabel', 'writeNameOnPath']) {
        const draw = r[m].bind(r);
        r[m] = (ctx, t, text, ...rest) => {
          window.labels.push({ m, text, at: rest.filter(v => typeof v === 'number') });
          return draw(ctx, t, text, ...rest);
        };
      }
      window.p4.controller.select([]);
    });
    /** Create a closed way through map pixels and return its id and node ids. */
    const makeRing = async (pts, tags = {}) => {
      const ring = await makeWay(pts, tags);
      await p.evaluate(([w, n]) => window.p4.graph.ways.get(w).appendNode(window.p4.graph.nodes.get(n), window.p4.undo.addAction), [ring.way, ring.nodes[0]]);
      return ring;
    };
    /** Create a multipolygon of the rings with `tags`, the first ring outer and the others inner. */
    const makeMultipolygon = (rings, tags) => p.evaluate(([ws, tags]) => window.p4.graph.createRelation({ type: 'multipolygon', ...tags },
      ws.map((w, i) => ({ type: 'way', ref: w, role: i === 0 ? 'outer' : 'inner' })), window.p4.undo.addAction).id, [rings.map(r => r.way), tags]);
    /** The colour of the data canvas at map pixels. */
    const pixel = q => p.evaluate(([x, y]) => [...window.p4.view.canvas.getContext('2d').getImageData(x, y, 1, 1).data], [q.x, q.y]);
    const tower = await makePOI([520, 400], { power: 'tower' });
    const dam = await makeWay([[470, 450], [540, 450], [610, 450]], { waterway: 'dam', name: 'Dam' });
    await makeMultipolygon([await makeRing([[470, 490], [610, 490], [610, 560], [470, 560]])], { landuse: 'retail', highway: 'footway', name: 'Shops path' });
    await makeMultipolygon([await makeRing([[-300, -200], [200, -200], [200, -20], [-20, -20], [-20, 300], [-300, 300]])], { landuse: 'military', name: 'Base' });
    const outer = await makeRing([[250, 60], [450, 60], [450, 170], [250, 170]]);
    const inner = await makeRing([[300, 90], [400, 90], [400, 140], [300, 140]]);
    await makeMultipolygon([outer, inner], { landuse: 'residential' });
    await new Promise(r => setTimeout(r, 300));
    await frame();
    const t = await at(tower);
    const crossPixels = [await pixel(t), await pixel({ x: t.x + 2, y: t.y + 2 }), await pixel({ x: t.x + 3, y: t.y })];
    const red = c => c[3] > 200 && c[0] > 200 && c[1] < 120 && c[2] < 120;
    check('a power tower is drawn as a red cross', red(crossPixels[0]) && red(crossPixels[1]) && !red(crossPixels[2]), JSON.stringify(crossPixels));
    const labels = await p.evaluate(() => window.labels);
    const damMiddle = await at(dam.nodes[1]);
    const damLabel = labels.find(l => l.text === 'Dam');
    check('a dam\'s name is written at its middle node', damLabel?.m === 'writeLabel' && Math.hypot(damLabel.at[0] - damMiddle.x, damLabel.at[1] - damMiddle.y) < 1, JSON.stringify(damLabel));
    check('a filled multipolygon whose style writes names along lines has its name written along its outline', labels.some(l => l.text === 'Shops path' && l.m === 'writeNameOnPath'), JSON.stringify(labels.map(l => l.text)));
    check('an area that surrounds only the corner outside the view gets no label', !labels.some(l => l.text === 'Base'));
    const innerEdge = await between(inner.nodes[0], inner.nodes[1]);
    const inHole = { x: innerEdge.x, y: innerEdge.y + 3 };
    const innerBefore = await pixel(inHole);
    await click(await between(outer.nodes[0], outer.nodes[3]));
    const innerSelected = await pixel(inHole);
    const yellow = c => c[3] > 100 && c[0] > 200 && c[1] > 200 && c[2] < 100;
    check('selecting an outer way also highlights the inner ways of its multipolygon, as in Potlatch 3', (await edit()).selected[0] === `way/${outer.way}` && innerBefore[3] === 0 && yellow(innerSelected), JSON.stringify({ innerBefore, innerSelected }));
    await p.evaluate(([w, r]) => window.p4.controller.select([window.p4.graph.ways.get(w), window.p4.graph.relations.get(r)]), [wa.way, route]);
    await frame();
    check('the sidebar says when several objects including a relation are selected, as in Potlatch 3', (await p.$eval('#sidebar', el => el.textContent)).includes('You have selected multiple items.'));
    await p.evaluate(() => { window.p4.controller.select([]); document.activeElement?.blur?.(); });
    const zoomBefore = await p.evaluate(() => window.p4.view.zoom);
    await key('PageDown');
    await new Promise(r => setTimeout(r, 600));
    check('Page Down zooms out', (await p.evaluate(() => window.p4.view.zoom)) < zoomBefore);
    await p.close();
  }

  /** Open the Jerusalem data centred on what `find` returns from the data: { lat, lon, ... }. */
  const openFound = async find => {
    const r = await open('?fixture=test/fixtures/jerusalem.json&bg=none&zoom=18&lat=31.7770&lon=35.2165');
    const found = await r.p.evaluate(find);
    await r.p.close();
    if (found) await openAt(found.lat, found.lon);
    return found;
  };
  const cross = await openFound(() => {
    const { graph } = window.p4;
    for (const n of graph.nodes.values()) {
      const ws = n.parentWays.filter(w => w.tags.highway && !w.isArea());
      if (ws.length !== 2 || n.parentWays.length !== 2) continue;
      const [wa, wb] = ws;
      const i = wa.nodes.indexOf(n);
      if (i > 0 && i < wa.nodes.length - 1 && wa.hasOnceOnly(n) && wb.hasOnceOnly(n)) return { lat: n.lat, lon: n.lon, node: n.id, wa: wa.id, wb: wb.id };
    }
    return null;
  });
  check('found a node in the middle of one way that is on another', !!cross, JSON.stringify(cross));
  await selectWay(cross.wa);
  await click(await at(cross.node));
  e = await edit();
  check('a click on a node of the selected way selects the node', e.state === 'SelectedWayNode' && e.selected[0] === `node/${cross.node}`, JSON.stringify(e));
  await key('Slash');
  e = await edit();
  check('"/" selects the next way through the node', e.state === 'SelectedWay' && e.selected[0] === `way/${cross.wb}`, JSON.stringify(e));
  const prevented = await p.evaluate(c => window.p4.controller.select([window.p4.graph.ways.get(c.wa)]) ?? !document.dispatchEvent(new KeyboardEvent('keydown', { key: '/', code: 'Slash', keyCode: 191, bubbles: true, cancelable: true })), cross);
  check('a key the editor uses, such as "/" with a way selected, does not reach the browser, where Firefox would open Quick Find', prevented);
  await selectWay(cross.wa);
  await click(await at(cross.node));
  await key('j', true);
  const unjoined = await p.evaluate(c => window.p4.graph.ways.get(c.wb).nodes.some(x => x.id < 0) && window.p4.graph.nodes.get(c.node).parentWays.length === 1, cross);
  check('Shift+J gives the other way its own node', unjoined);
  await key('j');
  const rejoined = await p.evaluate(c => {
    const { graph } = window.p4;
    const shared = graph.ways.get(c.wa).nodes.filter(n => n.parents.has(graph.ways.get(c.wb)));
    return { shared: shared.map(n => n.id), old: graph.nodes.get(c.node).deleted, live: [...graph.nodes.values()].filter(n => n.id < 0 && !n.deleted).length };
  }, cross);
  check('J merges the node and the node at the same place into the older one, which Potlatch 3 deletes', rejoined.shared.join() === String(cross.node) && !rejoined.old && rejoined.live === 0, JSON.stringify(rejoined));
  await p.close();

  const [wa, wb] = [4719649, 44281088];
  await openFound(() => {
    const n = window.p4.graph.nodes.get(30054882);
    return { lat: n.lat, lon: n.lon };
  });
  await selectWay(wa);
  await click(await onWay(wb), ['Control']);
  e = await edit();
  check('Ctrl+click adds a way to the selection', e.state === 'SelectedMultiple' && e.selected.join() === `way/${wa},way/${wb}`, JSON.stringify(e));
  await key('j');
  const merged = await p.evaluate(([a, b]) => ({ a: window.p4.graph.ways.get(a).deleted, b: window.p4.graph.ways.get(b).deleted, state: window.p4.controller.state.constructor.name, status: document.getElementById('status').textContent }), [wa, wb]);
  check('J merges the selected ways into the older one, and says so', !merged.a && merged.b && merged.state === 'SelectedWay' && merged.status.startsWith('2 ways merged'), JSON.stringify(merged));
  await key('z');
  check('Z splits them again', !(await p.evaluate(b => window.p4.graph.ways.get(b).deleted, wb)));
  const endNode = 30054882;
  await selectWay(wa);
  await click(await at(endNode), ['Shift']);
  await click(await freeNear({ x: (await at(endNode)).x + 60, y: (await at(endNode)).y + 60 }));
  await key('Enter');
  const fresh = (await edit()).wayIds[0];
  await selectWay(wa);
  await click(await onWay(fresh), ['Control']);
  await key('j');
  const survivor = await p.evaluate(([a, f]) => ({ old: window.p4.graph.ways.get(a).deleted, fresh: window.p4.graph.ways.get(f).deleted }), [wa, fresh]);
  check('J merges a new way into the way already in OSM, which Potlatch 3 deletes when it is selected first', !survivor.old && survivor.fresh, JSON.stringify({ fresh, survivor }));
  await p.close();

  const member = await openFound(() => {
    const { graph } = window.p4;
    const rel = graph.relations.get(14630162);
    for (const m of rel.members) {
      const w = m.type === 'way' && graph.ways.get(m.ref);
      if (!w || w.nodes.length < 3 || w.nodes[1].parentWays.length !== 1) continue;
      return { lat: w.nodes[1].lat, lon: w.nodes[1].lon, way: w.id, node: w.nodes[1].id, members: rel.members.length };
    }
    return null;
  });
  check('found a way of route relation 14630162 in view', !!member, JSON.stringify(member));
  await p.evaluate(w => window.p4.controller.select([window.p4.graph.ways.get(w)]), member.way);
  await frame();
  await click(await at(member.node));
  await key('x');
  const split = await p.evaluate(m => {
    const { graph } = window.p4;
    const rel = graph.relations.get(14630162);
    const i = rel.members.findIndex(x => x.ref === m.way);
    return { count: rel.members.length, next: rel.members[i + 1]?.ref, prev: rel.members[i - 1]?.ref };
  }, member);
  check('X on a route member adds the new way to the route next to the old one', split.count === member.members + 1 && (split.next < 0 || split.prev < 0), JSON.stringify(split));
  await key('z');
  check('Z takes it out again', (await p.evaluate(() => window.p4.graph.relations.get(14630162).members.length)) === member.members);

  await key('d');
  const dimmed = await p.evaluate(() => window.p4.view.canvas.style.opacity);
  await key('d');
  check('D dims the data and D again restores it, as in Potlatch 3', dimmed === '0.3' && (await p.evaluate(() => window.p4.view.canvas.style.opacity)) === '');
  await click(await freeNear({ x: 640, y: 380 }));
  await key('Escape');
  const c0 = await p.evaluate(() => window.p4.view.map.project(window.p4.view.map.getCenter()).x);
  const ll0 = await p.evaluate(() => window.p4.view.map.getCenter().toArray());
  await key('ArrowRight');
  await new Promise(r => setTimeout(r, 600));
  const ll1 = await p.evaluate(ll => window.p4.view.map.project(ll).x, ll0);
  check('an arrow key pans by 100 pixels', Math.abs(c0 - ll1 - 100) < 1, `${c0} -> ${ll1}`);
  const z0e = await p.evaluate(() => window.p4.view.zoom);
  await key('PageUp');
  await new Promise(r => setTimeout(r, 600));
  check('Page Up zooms in', (await p.evaluate(() => window.p4.view.zoom)) > z0e);
  await p.evaluate(() => document.activeElement.blur());
  const ll2 = await p.evaluate(() => window.p4.view.map.getCenter().toArray());
  const c2 = await p.evaluate(ll => window.p4.view.map.project(ll).x, ll2);
  await key('ArrowLeft', true);
  await new Promise(r => setTimeout(r, 600));
  const ll3 = await p.evaluate(ll => window.p4.view.map.project(ll).x, ll2);
  const half = await p.evaluate(() => window.p4.view.map.getContainer().clientWidth / 2);
  check('with the map not focused, Shift+arrow pans by half the view, as in Potlatch 3', Math.abs(ll3 - c2 - half) < 1, `${c2} -> ${ll3}, half ${half}`);
  await p.close();

  ({ p } = await open('?fixture=test/fixtures/jerusalem.json&bg=none&zoom=18&lat=31.7770&lon=35.2165'));
  /** Wait for the tag panel to redraw after an edit. */
  const tick = () => p.evaluate(() => new Promise(r => setTimeout(() => requestAnimationFrame(() => r()), 30)));
  /** Select objects through the controller, as a click would. */
  const selectIds = async (...refs) => {
    await p.evaluate(rs => window.p4.controller.select(rs.map(([t, i]) => window.p4.graph.entity(t, i))), refs);
    await tick();
  };
  /** The tag grid's rows as key=value. */
  const rows = () => p.evaluate(() => [...document.querySelectorAll('#sidebar .tv-advanced:first-child tbody tr')].map(tr => [...tr.querySelectorAll('input')].map(i => i.value).join('=')));
  /** An object's tags. */
  const tagsOf = (t, i) => p.evaluate(([t, i]) => ({ ...window.p4.graph.entity(t, i).tags }), [t, i]);
  /** The key or value field of a row. */
  const field = async (k, f) => (await p.evaluateHandle(([k, f]) => [...document.querySelectorAll(`#sidebar input.tv-${f}`)].find(i => i.dataset.key === k), [k, f])).asElement();
  /** Replace a field's text by typing, then press `end`. */
  const typeInto = async (k, f, text, end) => {
    const el = await field(k, f);
    await el.click();
    await el.evaluate(i => i.select());
    await p.keyboard.type(text);
    if (end) await p.keyboard.press(end);
    await tick();
  };
  /** The focused field as field:key. */
  const focused = () => p.evaluate(() => {
    const a = document.activeElement;
    return a instanceof HTMLInputElement ? `${a.dataset.field}:${a.dataset.key}` : a?.tagName;
  });
  /** Press a key on the map rather than in a field. */
  const mapKey = async (k, shift = false) => {
    await p.evaluate(() => document.activeElement?.blur?.());
    if (shift) await p.keyboard.down('Shift');
    await p.keyboard.press(k);
    if (shift) await p.keyboard.up('Shift');
    await tick();
  };
  const residential = 4719645;
  await selectIds(['way', residential]);
  let r = await rows();
  check('the tag grid lists the way\'s tags sorted by key, as in Potlatch 3', r[0].startsWith('alt_name:en=') && r.includes('highway=residential') && r.map(x => x.split('=')[0]).join() === r.map(x => x.split('=')[0]).sort().join(), JSON.stringify(r));
  await typeInto('surface', 'value', 'gravel', 'Enter');
  check('editing a value sets the tag', (await tagsOf('way', residential)).surface === 'gravel' && (await rows()).includes('surface=gravel'));
  await mapKey('z');
  check('Z undoes it, and the grid follows', (await tagsOf('way', residential)).surface === 'asphalt' && (await rows()).includes('surface=asphalt'));
  await typeInto('oneway', 'key', 'oneway:bicycle', 'Tab');
  let t = await tagsOf('way', residential);
  check('editing a key renames the tag, and Tab moves on to its value', t['oneway:bicycle'] === 'yes' && t.oneway === undefined && (await focused()) === 'value:oneway:bicycle', `${JSON.stringify(t)} ${await focused()}`);
  await mapKey('z');
  await mapKey('=');
  check('= adds a row and edits its key, as in Potlatch 3', (await focused()) === 'key:(new tag)' && (await rows()).at(-1) === '(new tag)=(new value)', await focused());
  await p.keyboard.type('note');
  await p.keyboard.press('Tab');
  await p.keyboard.type('x');
  await p.keyboard.press('Enter');
  await tick();
  check('typing its key and value adds the tag', (await tagsOf('way', residential)).note === 'x' && (await rows()).includes('note=x'));
  for (const k of ['+', 'NumpadAdd']) {
    await mapKey(k);
    check(`${k} also adds a row`, (await focused()) === 'key:(new tag)', await focused());
  }
  await (await p.$('#sidebar .tv-advanced:first-child tbody tr:last-child .tv-delete')).click();
  await tick();
  check('the delete button removes a row that is not a tag yet', !(await rows()).some(x => x.startsWith('(new tag)')));
  await (await p.evaluateHandle(() => [...document.querySelectorAll('#sidebar .tv-advanced:first-child tbody tr')].find(tr => tr.querySelector('input').value === 'note').querySelector('.tv-delete'))).asElement().click();
  await tick();
  check('the delete button removes a tag', (await tagsOf('way', residential)).note === undefined);
  await (await field('name:ru', 'value')).click();
  await (await p.evaluateHandle(() => [...document.querySelectorAll('#sidebar .tv-links a')].find(a => a.textContent === 'Delete'))).asElement().click();
  await tick();
  check('Delete removes the tag of the row clicked last', (await tagsOf('way', residential))['name:ru'] === undefined);
  await typeInto('surface', 'value', 'dirt', 'Escape');
  check('Esc in a field puts its text back without a change', (await tagsOf('way', residential)).surface === 'asphalt' && (await rows()).includes('surface=asphalt'));
  const grid = await (await p.$('#sidebar .tv-grid')).boundingBox();
  await p.mouse.click(grid.x + grid.width / 2, grid.y + grid.height - 5, { count: 2 });
  await tick();
  check('double-clicking below the rows adds a row, as in Potlatch 3', (await focused()) === 'key:(new tag)', await focused());

  await selectIds(['way', residential], ['way', 159155846]);
  r = await rows();
  const multiId = await p.$('#sidebar .tv-id');
  check('two selected ways show their tags together, a differing value as <different>', r.includes('highway=<different>') && !multiId, JSON.stringify(r));
  await mapKey('=');
  await p.keyboard.type('ref');
  await p.keyboard.press('Tab');
  await p.keyboard.type('5');
  await p.keyboard.press('Enter');
  await tick();
  const refs = [(await tagsOf('way', residential)).ref, (await tagsOf('way', 159155846)).ref];
  await mapKey('z');
  const unrefs = [(await tagsOf('way', residential)).ref, (await tagsOf('way', 159155846)).ref];
  check('a tag added to both is one undo step', refs.join() === '5,5' && unrefs.join() === ',', JSON.stringify({ refs, unrefs }));

  await selectIds(['way', 1078556618]);
  const related = await p.$eval('#sidebar .tv-related', el => [...el.options].map(o => o.text));
  check('an inner way\'s menu lists its multipolygon too, as in Potlatch 3', related.join() === 'way 1078556618,relation 19246894', JSON.stringify(related));
  await p.select('#sidebar .tv-related', '1');
  await p.evaluate(() => { const { graph, undo } = window.p4; graph.relations.get(19246894).removeMember(graph.ways.get(1078556618), undo.addAction); });
  await tick();
  const left = await p.$eval('#sidebar .tv-id', el => el.textContent);
  await mapKey('z');
  const back = await p.$eval('#sidebar .tv-related', el => [...el.options].map(o => o.text).join());
  check('the menu follows the way leaving its multipolygon and coming back', left.startsWith('Way: 1078556618') && back === 'way 1078556618,relation 19246894', JSON.stringify({ left, back }));

  /** Draw a two-node way on empty map and leave it selected. */
  const drawNew = async near => {
    await p.evaluate(() => window.p4.controller.select([]));
    const a = await freeNear(near);
    await click(a);
    await click(await freeNear({ x: a.x + 70, y: a.y }));
    await mapKey('Enter');
    return (await edit()).wayIds.at(-1);
  };
  await selectIds(['way', residential]);
  const fresh1 = await drawNew({ x: 200, y: 200 });
  await mapKey('r');
  const repeated = await tagsOf('way', fresh1);
  const original = await tagsOf('way', residential);
  check('R repeats the tags of the way selected last, as in Potlatch 3', JSON.stringify(repeated) === JSON.stringify(original), JSON.stringify(repeated));
  await mapKey('0');
  check('0 removes all tags', Object.keys(await tagsOf('way', fresh1)).length === 0);
  await mapKey('z');
  check('Z brings them back', Object.keys(await tagsOf('way', fresh1)).length === Object.keys(original).length);
  await selectIds(['way', 1333350164]);
  const fresh2 = await drawNew({ x: 200, y: 400 });
  await mapKey('R', true);
  const inRoute = await p.evaluate(w => ({ member: window.p4.graph.relations.get(14630162).members.some(m => m.ref === w), status: document.getElementById('status').textContent }), fresh2);
  check('Shift+R adds the way to the relations of the way selected last, and says so', inRoute.member && inRoute.status.includes('2 relation(s) added to way.'), JSON.stringify(inRoute));
  await mapKey('b');
  check('B with no background sets no source', (await tagsOf('way', fresh2)).source === undefined);
  await p.select('#background', 'bing');
  await mapKey('b');
  check('B sets source to the background, Bing as in Potlatch 3', (await tagsOf('way', fresh2)).source === 'Bing', (await tagsOf('way', fresh2)).source);
  await p.select('#background', 'none');
  await mapKey('t');
  const simple = await p.evaluate(() => ({ help: !!document.querySelector('#sidebar .tv-feature'), grid: !!document.querySelector('#sidebar .tv-grid'), tab: document.querySelector('#sidebar .tv-bar .current')?.textContent }));
  await mapKey('t');
  const advanced = await p.evaluate(() => ({ grid: !!document.querySelector('#sidebar .tv-grid'), tab: document.querySelector('#sidebar .tv-bar .current')?.textContent }));
  check('T switches to the Simple tab and back to Advanced, as in Potlatch 3', simple.help && !simple.grid && simple.tab === 'Simple' && advanced.grid && advanced.tab === 'Advanced', JSON.stringify({ simple, advanced }));
  /** The Simple tab's feature header. */
  const header = () => p.evaluate(async () => {
    await window.p4.ready();
    const h = document.querySelector('#sidebar .tv-feature');
    const icon = h?.querySelector('.tv-feature-icon img');
    const help = h?.querySelector('.tv-feature-help');
    return h && { text: h.querySelector('.tv-feature-details').innerText.replace(/\s+/g, ' ').trim(), html: h.querySelector('.tv-feature-details').innerHTML, name: h.querySelector('.tv-feature-name').textContent,
      icon: icon ? `${icon.getAttribute('src')} ${icon.naturalWidth}` : null, help: help ? `${help.href} ${help.target} ${help.querySelector('img').naturalWidth}` : null, summary: h.querySelector('.tv-feature-summary')?.innerText ?? null };
  });
  const residentialName = (await tagsOf('way', residential)).name;
  await selectIds(['way', residential]);
  await mapKey('t');
  await new Promise(r => setTimeout(r, 300));
  let h = await header();
  check('the Simple tab shows the feature\'s icon, details, name and help link, as in Potlatch 3', !!h && h.text === residentialName && /<span style="font-size: 14px;?">\s*<b>/.test(h.html) && h.name === 'Residential road' && h.icon === 'features/highway__residential.png 75'
    && h.help === 'https://wiki.openstreetmap.org/wiki/Tag:highway%3Dresidential potlatch_help 16' && h.summary === null, JSON.stringify(h));
  await p.evaluate(w => window.p4.graph.ways.get(w).setTag('name', '<i>A</i> & B', window.p4.undo.addAction), residential);
  h = await header();
  check('the details follow tag changes, with values shown as text', h.text === '<i>A</i> & B', JSON.stringify(h));
  await mapKey('z');
  await selectIds(['way', fresh2]);
  h = await header();
  check('an object with no feature shows a summary of its tags and relations', h.text === 'Not recognised Try looking at the tags under the advanced properties' && h.name === 'unknown' && h.icon === null && h.help === null
    && /^Tags: source=Bing\nRelations: route \(.+\); route \(.+\) \(edit\)$/.test(h.summary), JSON.stringify(h));
  await p.evaluate(() => document.querySelector('#sidebar .tv-feature-summary a').click());
  check('its edit link opens the Advanced tab', await p.evaluate(() => document.querySelector('#sidebar .tv-bar .current')?.textContent === 'Advanced'));
  await mapKey('t');
  const fresh3 = await drawNew({ x: 300, y: 300 });
  h = await header();
  check('an object without tags asks for a feature to be chosen', h.text === 'No tags set Please use the menu below to define what this way is' && h.summary === null, JSON.stringify(h));
  await mapKey('t');
  await mapKey('Delete', true);
  check('the new way is deleted again', await p.evaluate(w => window.p4.graph.ways.get(w).deleted, fresh3));
  /** The editors of the open page as name: value, the value being a field's value, a drop-down's text or a check box's state and note. */
  const edRows = () => p.evaluate(() => [...document.querySelectorAll('#sidebar .ed-page > .ed-row, #sidebar .ed-page > details[open] > .ed-row')].map(r => {
    const c = r.querySelector('.ed-control');
    const box = c.querySelector('input[type=checkbox]');
    const v = box ? `${box.checked} ${c.textContent.trim()}`.trim() : c.querySelector('button') ? c.querySelector('button').innerText.replace(/\s+/g, ' ').replace('▾', '').trim() : c.querySelector('input').value;
    return `${r.querySelector('.ed-label').textContent} ${v}`;
  }));
  /** The editor tabs, with * for the open one and + for one with an icon. */
  const edTabs = () => p.evaluate(() => [...document.querySelectorAll('#sidebar .ed-tab, #sidebar .ed-header')].map(b => `${b.textContent}${b.classList.contains('current') ? '*' : ''}${b.querySelector('img') ? '+' : ''}`).join());
  /** An editor's control: its field or drop-down button. */
  const edControl = async name => (await p.evaluateHandle(n => [...document.querySelectorAll('#sidebar .ed-row')].find(r => r.querySelector('.ed-label').textContent === n)?.querySelector('input, button'), name)).asElement();
  /** Open an editor's drop-down list and choose an item by its text. */
  const edChoose = async (name, text) => {
    await (await edControl(name)).click();
    await p.evaluate(t => [...document.querySelectorAll('.ed-list .ed-option')].find(o => o.innerText.replace(/\s+/g, ' ').trim() === t).click(), text);
    await tick();
  };
  const edPage = async name => {
    await p.evaluate(n => [...document.querySelectorAll('#sidebar .ed-tab, #sidebar .ed-header')].find(b => b.textContent === n).click(), name);
    await tick();
  };
  const undoDepth = await p.evaluate(() => window.p4.undo.undoActions.length);
  const tagsBefore = await tagsOf('way', residential);
  await selectIds(['way', residential]);
  await mapKey('t');
  check('the Basic page has the inputs shown always and those for the tags the object has, as in Potlatch 3', (await edRows()).join('|') === 'Name: אבן גבירול|Oneway: One way|Surface: Asphalt'
    && await edTabs() === 'Basic*+,Details+,Walk+,Cycle+,Transport+,Restrictions+', `${(await edRows()).join('|')} ${await edTabs()}`);
  const nameField = await edControl('Name:');
  await nameField.click({ count: 3 });
  await p.keyboard.type('A;B');
  await p.keyboard.press('Enter');
  await tick();
  const flagged = await p.evaluate(() => { const f = document.querySelector('#sidebar .ed-text input'); return f.classList.contains('ed-several') && !f.parentElement.querySelector('.ed-warning').hidden; });
  check('a text field sets its tag, and flags several values in it', (await tagsOf('way', residential)).name === 'A;B' && flagged);
  await (await edControl('Name:')).click({ count: 3 });
  await p.keyboard.type('X');
  await p.keyboard.press('Tab');
  await tick();
  check('Tab moves on to the next editor, which keeps the focus after the panel is redrawn', await p.evaluate(() => document.activeElement?.closest('.ed-row')?.querySelector('.ed-label').textContent) === 'Oneway:');
  await (await edControl('Oneway:')).click();
  const openWithIcon = await p.evaluate(() => !!document.querySelector('#sidebar .ed-dropdown img') && document.querySelectorAll('.ed-list img').length === 3);
  await p.keyboard.press('Escape');
  const closedOnly = await p.evaluate(() => !document.querySelector('.ed-list, dialog[open]'));
  check('an open drop-down list and its button both show the icons', openWithIcon);
  check('Esc closes the list, and does not ask to return the way to the server\'s version', closedOnly);
  await edChoose('Oneway:', 'Two way');
  check('choosing from a drop-down list sets the tag, and the list shows the choice with its icon', (await tagsOf('way', residential)).oneway === 'no'
    && await p.evaluate(() => !!document.querySelectorAll('#sidebar .ed-dropdown')[0].querySelector('img')) && (await edRows())[1] === 'Oneway: Two way', (await edRows())[1]);
  await mapKey('z');
  await mapKey('z');
  const edUndone = await tagsOf('way', residential);
  await mapKey('Z', true);
  await mapKey('Z', true);
  const edRedone = await tagsOf('way', residential);
  check('Z undoes editor changes one by one and Shift+Z redoes them, with the editors following', edUndone.name === tagsBefore.name && edUndone.oneway === 'yes' && edRedone.name === 'X' && edRedone.oneway === 'no'
    && (await edRows()).join('|') === 'Name: X|Oneway: Two way|Surface: Asphalt', `${JSON.stringify([edUndone.name, edUndone.oneway, edRedone.name, edRedone.oneway])} ${(await edRows()).join('|')}`);
  const oneway = await edControl('Oneway:');
  await oneway.focus();
  await p.keyboard.press('ArrowDown');
  await p.keyboard.press('ArrowDown');
  await p.keyboard.press('Enter');
  await tick();
  check('the arrow keys move through a drop-down list and Enter chooses', (await tagsOf('way', residential)).oneway === '-1');
  await p.evaluate(w => window.p4.graph.ways.get(w).setTag('oneway', 'alternating', window.p4.undo.addAction), residential);
  await tick();
  check('a value that is not a choice shows as unknown', (await edRows())[1] === 'Oneway: Unknown (alternating)', (await edRows())[1]);
  await edChoose('Surface:', 'Unset');
  check('Unset removes the tag, and its editor stays on the Basic page until the object is selected again, as in Potlatch 3', (await tagsOf('way', residential)).surface === undefined && (await edRows())[2] === 'Surface: Unset', (await edRows()).join('|'));
  await selectIds(['way', 1333350164]);
  await selectIds(['way', residential]);
  check('selected again, the Basic page leaves out the input of the removed tag', (await edRows()).join('|') === 'Name: X|Oneway: Unknown (alternating)', (await edRows()).join('|'));
  await edPage('Details');
  const details = await p.evaluate(() => [...document.querySelectorAll('#sidebar .ed-page > details')].map(d => `${d.querySelector('summary').textContent}${d.open ? ' open' : ''}`).join());
  check('a category page has all its inputs, those of a subcategory in a closed panel', await edTabs() === 'Basic+,Details*+,Walk+,Cycle+,Transport+,Restrictions+' && details === 'Physical,Additional names'
    && (await edRows()).join('|') === 'Name: X|Bridge: Unset|Lanes: |Layer: 0|Surface: Unset|Official classification: |Source: ', `${details} ${(await edRows()).join('|')}`);
  const lanes = await edControl('Lanes:');
  await lanes.click({ count: 3 });
  await p.keyboard.type('30');
  await p.keyboard.press('Enter');
  await tick();
  check('a number field sets its tag, kept within its limits', (await tagsOf('way', residential)).lanes === '10');
  await p.evaluate(() => [...document.querySelectorAll('#sidebar .ed-number a')][0].click());
  await tick();
  check('Clear removes it', (await tagsOf('way', residential)).lanes === undefined);
  await (await edControl('Lanes:')).click({ count: 3 });
  await p.keyboard.type('3');
  await p.keyboard.press('Enter');
  await tick();
  await (await edControl('Lanes:')).click({ count: 3 });
  await p.keyboard.type('e');
  await p.keyboard.press('Enter');
  await tick();
  check('a number field ignores what is not a number', (await tagsOf('way', residential)).lanes === '3' && await p.evaluate(() => document.querySelector('#sidebar .ed-number input').value) === '3');
  await p.evaluate(w => window.p4.graph.ways.get(w).setTag('lanes', 'x', window.p4.undo.addAction), residential);
  await tick();
  const invalid = await p.evaluate(() => { const n = document.querySelector('#sidebar .ed-number'); return `${n.querySelector('input').disabled} ${n.querySelector('a').classList.contains('disabled')} ${n.querySelector('.ed-invalid')?.textContent}`; });
  check('a number it doesn\'t recognise stops the field and says so', invalid === 'true true (existing value not recognised)', invalid);
  const setRange = v => p.evaluate(v => { const r = document.querySelector('#sidebar .ed-slider input'); r.value = v; r.dispatchEvent(new Event('change')); }, v);
  await setRange('2');
  await tick();
  const layerShown = () => p.evaluate(() => document.querySelector('#sidebar .ed-slider .ed-value').textContent);
  const layerSet = await layerShown();
  check('a slider sets its tag, and shows its value beside it', (await tagsOf('way', residential)).layer === '2' && layerSet === '2', layerSet);
  const dragged = [];
  for (const v of ['4', '5']) {
    await p.evaluate(v => { const r = document.querySelector('#sidebar .ed-slider input'); r.value = v; r.dispatchEvent(new Event('input')); }, v);
    dragged.push(await layerShown());
  }
  check('while it is dragged, the value beside it follows, with the labels at the ends, and the tag waits for the release', dragged.join() === '4,Highest' && (await tagsOf('way', residential)).layer === '2', dragged.join());
  await setRange('0');
  await tick();
  check('moving it to the default removes the tag, and shows the default\'s name', (await tagsOf('way', residential)).layer === undefined && await layerShown() === 'Ground');
  await p.evaluate(w => window.p4.graph.ways.get(w).setTag('layer', 'x', window.p4.undo.addAction), residential);
  await tick();
  const layerInvalid = await p.evaluate(() => `${document.querySelector('#sidebar .ed-slider input').disabled} ${document.querySelector('#sidebar .ed-slider .ed-value').textContent}`);
  check('a value it doesn\'t recognise stops the slider and shows beside it', layerInvalid === 'true x', layerInvalid);
  await p.evaluate(w => window.p4.graph.ways.get(w).setTag('layer', null, window.p4.undo.addAction), residential);
  await tick();
  await p.evaluate(() => [...document.querySelectorAll('#sidebar .ed-page > details summary')].find(s => s.textContent === 'Physical').click());
  await tick();
  const area = await edControl('Open area:');
  const areaBefore = (await edRows()).find(r => r.startsWith('Open area:'));
  await area.click();
  await tick();
  check('a check box sets yes, saying Unset before, and its open panel stays open', areaBefore === 'Open area: false Unset' && (await tagsOf('way', residential)).area === 'yes'
    && (await edRows()).includes('Open area: true'), `${areaBefore} ${(await edRows()).join('|')}`);
  await edPage('Restrictions');
  await (await edControl('Speed Limit:')).click();
  const signsList = await p.$eval('.ed-list', el => {
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    el.dispatchEvent(down);
    return { scrolls: el.scrollHeight > el.clientHeight, wide: el.scrollWidth > el.clientWidth, kept: down.defaultPrevented };
  });
  check('a long list scrolls, and pressing on it, as on its scroll bar, keeps the focus and the list open', signsList.scrolls && !signsList.wide && signsList.kept && !!(await p.$('.ed-list')), JSON.stringify(signsList));
  /** Which speed sign is marked in the open list, and whether it is in view. */
  const markedSign = () => p.$eval('.ed-list', el => {
    const [list, option] = [el, el.querySelector('.current')].map(e => e.getBoundingClientRect());
    return `${[...el.children].indexOf(el.querySelector('.current'))} of ${el.children.length} ${option.top >= list.top && option.bottom <= list.bottom}`;
  });
  const unsetSign = await markedSign();
  await p.keyboard.press('ArrowDown');
  const firstSign = await markedSign();
  await p.keyboard.press('ArrowUp');
  const lastSign = await markedSign();
  check('a long list opens at the selected item, as in Potlatch 3, and the arrow keys scroll it', [unsetSign, firstSign, lastSign].join() === '28 of 29 true,0 of 29 true,28 of 29 true', `${unsetSign}, ${firstSign}, ${lastSign}`);
  await p.keyboard.press('Escape');
  /** Where the list of speed signs opens in a window of a height, with its button moved down: its top and bottom, and those of its button. */
  const signsIn = async (height, down) => {
    await p.setViewport({ width: 1280, height });
    await tick();
    const control = await edControl('Speed Limit:');
    await control.evaluate((e, y) => { e.style.transform = `translateY(${y}px)`; }, down);
    await control.click();
    const at = await control.evaluate(e => [document.querySelector('.ed-list'), e].flatMap(x => [x.getBoundingClientRect().top, x.getBoundingClientRect().bottom]));
    await p.keyboard.press('Escape');
    await control.evaluate(e => { e.style.transform = ''; });
    return at;
  };
  const roomBelow = await signsIn(800, 0);
  const roomAbove = await signsIn(800, 200);
  const noRoom = await signsIn(600, 0);
  await p.setViewport({ width: 1280, height: 800 });
  await tick();
  check('a list opens below its button, or above it when there is no room below, as in Potlatch 3, and stays inside a short window', roomBelow[0] === roomBelow[3] && roomBelow[1] <= 800
    && roomAbove[1] === roomAbove[2] && roomAbove[0] >= 0 && noRoom[0] === 0 && noRoom[1] <= 600, JSON.stringify({ roomBelow, roomAbove, noRoom }));
  await edChoose('Speed Limit:', '50 km/h');
  check('a speed limit sign sets the speed', (await tagsOf('way', residential)).maxspeed === '50');
  await p.evaluate(w => window.p4.graph.ways.get(w).setTag('maxspeed', '30mph', window.p4.undo.addAction), residential);
  await tick();
  const mph = (await edRows()).find(r => r.startsWith('Speed Limit:'));
  await p.evaluate(w => window.p4.graph.ways.get(w).setTag('maxspeed', 'signals', window.p4.undo.addAction), residential);
  await tick();
  const signals = (await edRows()).find(r => r.startsWith('Speed Limit:'));
  check('a speed in other words shows its sign, and a value that is not a speed shows as it is', mph === 'Speed Limit: 30 mph' && signals === 'Speed Limit: signals', `${mph}; ${signals}`);
  await p.click('#sidebar .tv-view:not([disabled])');
  await tick();
  const accordion = await edTabs();
  await edPage('Details');
  const accordionDetails = await p.evaluate(() => [...document.querySelector('#sidebar .ed-accordion').children].map(e => e.className.includes('ed-page') ? 'page' : e.textContent).join());
  check('the pages can be sliding panels instead of tabs, as in Potlatch 3', accordion === 'Basic+,Details+,Walk+,Cycle+,Transport+,Restrictions*+' && accordionDetails === 'Basic,Details,page,Walk,Cycle,Transport,Restrictions', `${accordion} ${accordionDetails}`);
  await p.click('#sidebar .tv-view:not([disabled])');
  await tick();
  check('and back to tabs', await edTabs() === 'Basic+,Details*+,Walk+,Cycle+,Transport+,Restrictions+');
  const fresh4 = await drawNew({ x: 300, y: 300 });
  await p.evaluate(w => window.p4.graph.ways.get(w).setTag('highway', 'track', window.p4.undo.addAction), fresh4);
  await tick();
  await (await edControl('Track type:')).click();
  await p.evaluate(() => window.p4.ready());
  const grades = await p.evaluate(() => [...document.querySelectorAll('.ed-list .ed-option')].map(o => `${o.textContent} ${o.querySelector('img')?.naturalWidth ?? 0}`));
  await p.keyboard.press('Escape');
  check('tracks have a track type on the Basic page, with a picture of each grade', grades.join('|') === 'Grade 1: solid 50|Grade 2: mostly solid 50|Grade 3: mixed 50|Grade 4: mostly soft 50|Grade 5: soft 50|Unset 0', grades.join('|'));
  await edChoose('Track type:', 'Grade 2: mostly solid');
  check('choosing a grade sets the track type', (await tagsOf('way', fresh4)).tracktype === 'grade2');
  await p.evaluate(w => { const way = window.p4.graph.ways.get(w); for (const [k, v] of [['highway', null], ['tracktype', null], ['railway', 'rail'], ['service', 'siding']]) way.setTag(k, v, window.p4.undo.addAction); }, fresh4);
  await tick();
  check('a railway siding is recognised, where Potlatch 3 shows a railway line', await p.$eval('#sidebar .tv-feature-name', el => el.textContent) === 'Railway siding');
  /** The open feature menu: its categories and the shown category's tiles, with * for the current ones. */
  const fmState = () => p.evaluate(() => {
    const m = document.querySelector('.fm-menu');
    const mark = e => `${e.textContent}${e.classList.contains('current') ? '*' : ''}`;
    return m && { categories: [...m.querySelectorAll('.fm-category')].map(mark), tiles: [...m.querySelectorAll('.fm-tile')].map(mark), images: [...m.querySelectorAll('.fm-tile img')].every(i => i.naturalWidth > 0) };
  });
  const fmClick = (selector, text) => p.evaluate((s, t) => [...document.querySelectorAll(s)].find(e => e.textContent === t).click(), selector, text);
  await selectIds(['way', residential]);
  await p.click('#sidebar .tv-feature-name');
  await new Promise(r => setTimeout(r, 300));
  let fm = await fmState();
  check('the feature name opens the feature menu at the feature\'s category, with the feature marked, as in Potlatch 3', !!fm && fm.categories[0] === 'Roads*' && fm.categories[1] === 'Paths'
    && fm.tiles.includes('Residential road*') && fm.tiles[0] === 'Motorway' && fm.images, JSON.stringify(fm));
  await fmClick('.fm-category', 'Paths');
  const fmPaths = (await fmState()).tiles;
  check('a category shows its features', fmPaths.length > 3 && !fmPaths.includes('Motorway') && (await fmState()).categories[1] === 'Paths*', fmPaths.join());
  await p.keyboard.press('Escape');
  check('Esc closes the menu, keeping the selection', !(await p.$('.fm-menu')) && await p.$eval('#sidebar .tv-feature-name', el => el.textContent) === 'Residential road');
  await p.click('#sidebar .tv-feature-name');
  await p.click('#sidebar .tv-feature-details');
  await tick();
  check('a click elsewhere closes it', !(await p.$('.fm-menu')));
  await p.click('#sidebar .tv-feature-name');
  const fmRedrawn = await p.evaluate(() => {
    window.p4.tagViewer.refresh();
    const key = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true });
    document.body.dispatchEvent(key);
    const menu = !!document.querySelector('.fm-menu');
    const question = document.querySelector('dialog[open]');
    question?.close();
    return `${menu} ${question?.querySelector('.tv-title').textContent}`;
  });
  check('redrawing the panel closes the menu, and Esc then reaches the map', fmRedrawn.startsWith('false Are you sure?'), fmRedrawn);
  await p.click('#sidebar .tv-feature-name');
  await p.click('#sidebar .tv-feature-name');
  const fmToggled = await p.$$eval('.fm-menu', m => m.length);
  await p.click('#sidebar .tv-feature-name');
  const fmAgain = await p.$$eval('.fm-menu', m => m.length);
  await p.keyboard.press('Escape');
  check('the feature name opens and closes the menu', fmToggled === 0 && fmAgain === 1, `${fmToggled} ${fmAgain}`);
  await selectIds(['way', residential]);
  const fmBefore = await tagsOf('way', residential);
  await p.click('#sidebar .tv-feature-name');
  await fmClick('.fm-tile', 'Track');
  await tick();
  const fmAfter = await tagsOf('way', residential);
  check('choosing a feature changes the feature\'s tags, keeping the others, and the editors follow', !(await p.$('.fm-menu')) && fmAfter.highway === 'track' && fmAfter.name === fmBefore.name && fmAfter.surface === fmBefore.surface
    && await p.$eval('#sidebar .tv-feature-name', el => el.textContent) === 'Track' && (await edRows()).some(r => r.startsWith('Track type:')), `${JSON.stringify(fmAfter)} ${(await edRows()).join('|')}`);
  await mapKey('z');
  const fmUndone = await tagsOf('way', residential);
  await mapKey('Z', true);
  check('Z undoes the change in one step and Shift+Z redoes it', fmUndone.highway === 'residential' && (await tagsOf('way', residential)).highway === 'track');
  await p.evaluate(() => { const { graph, controller } = window.p4; controller.select([[...graph.ways.values()].find(w => w.isArea() && w.tags.building)]); });
  await tick();
  await p.click('#sidebar .tv-feature-name');
  const fmArea = await fmState();
  await p.keyboard.press('Escape');
  await p.evaluate(() => { const { graph, controller } = window.p4; controller.select([[...graph.nodes.values()].find(n => n.tags.amenity && n.parents.size === 0)]); });
  await tick();
  await p.click('#sidebar .tv-feature-name');
  const fmPoint = await fmState();
  await p.keyboard.press('Escape');
  check('an area is offered area and line features, and a point is offered points', fmArea.categories.includes('Buildings*') && fmArea.categories[0] === 'Roads' && fmPoint.categories[0] === 'Shopping'
    && !fmPoint.categories.includes('Roads') && fmPoint.categories.some(c => c.endsWith('*')), `${fmArea.categories.join()} | ${fmPoint.categories.join()}`);
  await p.evaluate(n => { while (window.p4.undo.undoActions.length > n) window.p4.undo.undo(); }, undoDepth);
  await tick();
  const tagsAfter = await tagsOf('way', residential);
  check('undoing all the editor changes restores the way\'s tags', Object.entries(tagsAfter).sort().join() === Object.entries(tagsBefore).sort().join() && await p.evaluate(w => window.p4.graph.ways.get(w).deleted, fresh4), JSON.stringify(tagsAfter));
  await selectIds(['way', residential]);
  await mapKey('t');
  await p.screenshot({ path: 'screenshots/e2e-tags.png' });

  /** The relations grid's rows as description|id|role. */
  const relRows = (root = '#sidebar') => p.evaluate(r => [...document.querySelectorAll(`${r} .tv-relations tbody tr`)].map(tr => `${tr.cells[0].textContent}|${tr.cells[1].textContent}|${tr.querySelector('input').value}`), root);
  /** A relations grid row's cell or button, found by the relation id. */
  const relCell = async (id, sel, root = '#sidebar') => (await p.evaluateHandle(([id, sel, r]) => [...document.querySelectorAll(`${r} .tv-relations tbody tr`)].find(tr => tr.cells[1].textContent.split('/')[0] === String(id)).querySelector(sel), [id, sel, root])).asElement();
  /** Click a link, menu item or button by its text. */
  const clickText = async (sel, text) => (await p.evaluateHandle(([sel, text]) => [...document.querySelectorAll(sel)].find(e => e.textContent === text), [sel, text])).asElement().click();
  /** A relation's members as type/ref/role. */
  const membersOf = id => p.evaluate(id => window.p4.graph.relations.get(id).members.map(m => `${m.type}/${m.ref}/${m.role}`), id);
  const tram = 1333350164;
  await selectIds(['way', tram]);
  const expected = await p.evaluate(w => {
    const way = window.p4.graph.ways.get(w);
    return way.parentRelations.flatMap(r => r.members.flatMap((m, i) => (m.type === 'way' && m.ref === w ? [`${r.getDescription()}|${r.id}/${i}|${m.role}`] : [])));
  }, tram);
  let rr = await relRows();
  const bold = await p.$$eval('#sidebar .tv-relations tbody b', bs => bs.map(b => b.textContent));
  check('the relations grid lists each membership with its description, id/index and role, as in Potlatch 3', rr.length === 2 && rr.join() === expected.map(e => e.replace(/^route (\w+) /, '$1 ')).join() && expected[0].startsWith('route ') && bold.length === 2, JSON.stringify({ rr, bold }));
  const [r1, r2] = [14630162, 14631064];
  const i1 = Number(rr.find(r => r.includes(`|${r1}/`)).split('|')[1].split('/')[1]);
  await (await relCell(r1, 'input')).click();
  await (await relCell(r1, 'input')).evaluate(i => i.select());
  await p.keyboard.type('forward');
  await p.keyboard.press('Enter');
  await tick();
  check('editing a role sets it', (await membersOf(r1))[i1] === `way/${tram}/forward` && (await relRows()).some(r => r.endsWith(`|${r1}/${i1}|forward`)));
  await mapKey('z');
  check('Z undoes it', (await membersOf(r1))[i1] === `way/${tram}/`);
  const members1 = await membersOf(r1);
  await (await relCell(r1, '.tv-delete')).evaluate(b => { b.click(); b.click(); });
  await tick();
  check('× removes that membership, and a second click before the grid is redrawn removes nothing more', (await membersOf(r1)).length === members1.length - 1 && (await relRows()).length === 1);
  await mapKey('z');
  check('Z brings it back in place', JSON.stringify(await membersOf(r1)) === JSON.stringify(members1));
  const members2 = await membersOf(r2);
  await (await relCell(r2, 'td')).click();
  await clickText('#sidebar .tv-links a', 'Remove from');
  await tick();
  check('Remove from removes the clicked row\'s membership', (await membersOf(r2)).length === members2.length - 1 && (await membersOf(r1)).length === members1.length);
  await mapKey('z');
  await (await relCell(r1, '.tv-menu-button')).click();
  const actions = await p.evaluate(() => [...document.querySelectorAll('.tv-menu div')].map(d => `${d.textContent}${d.classList.contains('disabled') ? ' (disabled)' : ''}`));
  check('a row\'s menu has the Potlatch 3 relation actions', actions.join() === 'Select all members,Deselect all members,Add selection to this relation (disabled),Delete relation', JSON.stringify(actions));
  await clickText('.tv-menu div', 'Select all members');
  await tick();
  const sel = await p.evaluate(id => ({ n: window.p4.controller.state.selection.length, members: window.p4.graph.relations.get(id).memberEntities.length }), r1);
  check('Select all members selects the relation\'s loaded members', sel.n === sel.members && sel.n > 1 && !(await p.$('.tv-menu')), JSON.stringify(sel));
  rr = await relRows();
  check('for several objects, the grid lists each relation once by id', rr.some(r => r.includes(`|${r1}|`)) && rr.every(r => !r.split('|')[1].includes('/')), JSON.stringify(rr));
  await selectIds(['way', tram], ['way', residential]);
  await (await relCell(r1, '.tv-menu-button')).click();
  await clickText('.tv-menu div', 'Add selection to this relation');
  await tick();
  check('Add selection to this relation adds the objects not in it', (await membersOf(r1)).at(-1) === `way/${residential}/`);
  await (await relCell(r1, 'input')).click();
  await p.keyboard.type('x');
  await p.keyboard.press('Enter');
  await tick();
  const roles = (await membersOf(r1)).filter(m => m.startsWith(`way/${tram}/`) || m.startsWith(`way/${residential}/`));
  check('a role typed for several objects is set for all', roles.length === 2 && roles.every(m => m.endsWith('/x')), JSON.stringify(roles));
  await mapKey('z');
  await mapKey('z');
  check('each is one undo step', (await membersOf(r1)).join() === members1.join());
  await (await relCell(r1, '.tv-menu-button')).click();
  await clickText('.tv-menu div', 'Deselect all members');
  await tick();
  check('Deselect all members leaves the objects not in it selected', await p.evaluate(w => { const s = window.p4.controller.state.selection; return s.length === 1 && s[0].id === w; }, residential));
  await clickText('#sidebar .tv-links a', 'Add to');
  const listed = await p.evaluate(() => [...document.querySelectorAll('dialog .tv-list option')].map(o => o.text));
  const descs = listed.map(t => t.slice(t.indexOf(': ') + 2));
  check('Add to lists the relations as "id: description" by description, as in Potlatch 3', listed.length > 2 && descs.join('\n') === [...descs].sort().join('\n') && !!(await p.$('dialog .tv-buttons button:last-child[disabled]')), JSON.stringify(listed.slice(0, 3)));
  await p.select('dialog .tv-list', String(r2));
  await clickText('dialog button', 'Select');
  await tick();
  check('picking one and Select adds the object to it', (await membersOf(r2)).at(-1) === `way/${residential}/` && !(await p.$('dialog')));
  await clickText('#sidebar .tv-links a', 'Add to');
  await clickText('dialog button', 'New Relation...');
  await tick();
  const freshRel = await p.evaluate(() => Math.min(...window.p4.graph.relations.keys()));
  check('New Relation... makes a relation of the object and opens its editor', (await membersOf(freshRel)).join() === `way/${residential}/` && (await p.$eval('dialog .tv-id', el => el.textContent)).startsWith(`Relation: ${freshRel}`));
  await mapKey('z');
  check('map keys do nothing while a dialog is open, as in Potlatch 3', await p.evaluate(id => !window.p4.graph.relations.get(id).deleted, freshRel));
  check('the relation editor starts on the Simple tab, as in Potlatch 3', await p.$eval('dialog .tv-bar .current', el => el.textContent) === 'Simple');
  await p.click('dialog .tv-feature-name');
  const dialogMenu = await p.evaluate(() => { const m = document.querySelector('.fm-menu'); return m ? `${!!m.closest('dialog')} ${m.querySelector('.fm-category.current')?.textContent}` : 'none'; });
  await p.keyboard.press('Escape');
  await tick();
  check('in the relation editor, the feature menu opens over the dialog with relation features, and Esc closes only the menu', dialogMenu.startsWith('true ') && !(await p.$('.fm-menu')) && !!(await p.$('dialog[open]')), dialogMenu);
  await clickText('dialog .tv-bar a', 'Advanced');
  await clickText('dialog .tv-links a', 'Add');
  await p.keyboard.press('Escape');
  check('Esc in a field leaves the dialog open', !!(await p.$('dialog[open]')));
  await p.click('dialog input.tv-key');
  await p.$eval('dialog input.tv-key', i => i.select());
  await p.keyboard.type('type');
  await p.keyboard.press('Tab');
  await p.keyboard.type('route');
  await p.keyboard.press('Enter');
  await tick();
  check('tags typed in the editor go to the relation, and the sidebar follows', (await tagsOf('relation', freshRel)).type === 'route' && (await relRows()).some(r => r.startsWith(`route|${freshRel}`)), JSON.stringify(await relRows()));
  await clickText('dialog .tv-bar a', 'Members');
  const memberRows = await p.evaluate(() => [...document.querySelectorAll('dialog .tv-members tbody tr')].map(tr => tr.textContent));
  check('the editor\'s Members tab lists the members', memberRows.join() === `way${residential}`, JSON.stringify(memberRows));
  await p.click('dialog .tv-close');
  await mapKey('z');
  await mapKey('z');
  check('Z undoes the relation\'s creation', await p.evaluate(id => window.p4.graph.relations.get(id).deleted, freshRel));
  await clickText('#sidebar .tv-links a', 'Add to');
  await clickText('dialog button', 'Load Relation...');
  await p.keyboard.type(`x${r1}`);
  await p.keyboard.press('Enter');
  await tick();
  check('Load Relation... adds the object to the relation with that id', (await membersOf(r1)).at(-1) === `way/${residential}/`);
  await mapKey('z');
  await selectIds(['way', tram]);
  await (await relCell(r1, 'td')).click({ count: 2 });
  await tick();
  check('double-clicking a relation opens its editor', (await p.$eval('dialog .tv-id', el => el.textContent)).startsWith(`Relation: ${r1}`));
  await clickText('dialog .tv-bar a', 'Advanced');
  await clickText('dialog .tv-links a', 'Add to');
  const own = await p.evaluate(id => [...document.querySelectorAll('dialog .tv-list option')].map(o => o.value).filter(v => v === String(id)).length, r1);
  check('a relation\'s own Add to list leaves the relation out', own === 0 && (await p.$$('dialog[open]')).length === 2);
  await p.evaluate(() => [...document.querySelectorAll('dialog[open]')].at(-1).close());
  await clickText('dialog .tv-bar a', 'Members');
  const order = await membersOf(r1);
  await p.evaluate(() => {
    const rows = document.querySelectorAll('dialog .tv-members tbody tr');
    const dt = new DataTransfer();
    rows[0].dispatchEvent(new DragEvent('dragstart', { dataTransfer: dt, bubbles: true }));
    rows[2].dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
    rows[2].dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await tick();
  const rearranged = await membersOf(r1);
  check('dragging a member moves it, as one undo step', rearranged.join() === [order[1], order[2], order[0], ...order.slice(3)].join(), JSON.stringify(rearranged.slice(0, 3)));
  await p.click('dialog .tv-close');
  await mapKey('z');
  check('Z puts the members back in order', (await membersOf(r1)).join() === order.join());
  p.once('dialog', d => d.accept());
  await (await relCell(r1, '.tv-menu-button')).click();
  await clickText('.tv-menu div', 'Delete relation');
  await tick();
  check('Delete relation deletes it after a confirmation', await p.evaluate(id => window.p4.graph.relations.get(id).deleted, r1) && (await relRows()).length === 1);
  await mapKey('z');
  check('Z brings it back', (await relRows()).length === 2);
  await (await relCell(r1, 'input')).click();
  await p.keyboard.type('a');
  await p.keyboard.press('Enter');
  await tick();
  await (await relCell(r2, '.tv-delete')).click();
  await tick();
  pairs = await balancedUndoRedo();
  check('after this tag session too, every order of up to three Z and as many Shift+Z changes nothing', pairs.failed.length === 0 && pairs.backAtTop && pairs.tested > 100, JSON.stringify(pairs));
  await p.close();

  /** A mock OSM server for saving: it logs in, opens changesets and answers uploads from `uploads`, then with a diffResult. */
  const osm = { calls: [], uploads: [], creates: [], closeFails: false, nextChangeset: 101, ways: {} };
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, PUT' };
  const saveApi = (request, url) => {
    if (request.method() === 'OPTIONS') return { status: 204, headers: cors };
    const path = url.pathname.replace(/^\/api\/0\.6\//, '');
    const call = { host: url.hostname, method: request.method(), path, body: request.postData() ?? '', auth: request.headers().authorization ?? '' };
    const reply = (body, status = 200, contentType = 'text/plain') => {
      osm.calls.push(call);
      return { status, contentType, headers: cors, body };
    };
    if (path === '/oauth2/token') return reply(JSON.stringify({ access_token: 'tok', token_type: 'Bearer' }), 200, 'application/json');
    if (path === 'changeset/create') {
      const failure = osm.creates.shift();
      return failure ? reply(failure.body, failure.status) : reply(String(osm.nextChangeset++));
    }
    if (/^changeset\/\d+\/close$/.test(path)) return osm.closeFails ? reply('Database offline', 500) : reply('');
    if (/^changeset\/\d+\/upload$/.test(path)) {
      const next = osm.uploads.shift();
      if (next?.noCors) return { status: 200, contentType: 'text/xml', body: '' };
      if (next?.status) return reply(next.body, next.status);
      const results = [...call.body.matchAll(/<(node|way|relation) id="(-?\d+)" version="(\d+)"[^>]*?(\/?)>/g)].map(([, type, id, version, root]) => {
        const deleted = root === '/' && !call.body.includes(`<create><${type} id="${id}"`);
        return deleted ? `<${type} old_id="${id}"/>` : `<${type} old_id="${id}" new_id="${Number(id) < 0 ? 5000 - Number(id) : id}" new_version="${Number(version) + 1}"/>`;
      });
      const answer = reply(`<diffResult>${results.join('')}</diffResult>`, 200, 'text/xml');
      return next?.delay ? new Promise(resolve => setTimeout(() => resolve(answer), next.delay)) : answer;
    }
    const way = /^way\/(\d+)\/full\.json$/.exec(path);
    if (way && way[1] in osm.ways) return osm.ways[way[1]] ? reply(JSON.stringify(osm.ways[way[1]]), 200, 'application/json') : reply('Unavailable', 503);
    return undefined;
  };
  const { p: sp } = await open('?bg=none&zoom=18&lat=31.7770&lon=35.2165', saveApi);
  const sTick = () => sp.evaluate(() => new Promise(r => setTimeout(() => requestAnimationFrame(() => r()), 30)));
  const sKey = async k => {
    await sp.evaluate(() => document.activeElement?.blur?.());
    await sp.keyboard.press(k);
    await sTick();
  };
  const sStatus = () => sp.$eval('#status', el => el.textContent);
  const calls = path => osm.calls.filter(c => c.path.endsWith(path));
  const dialogText = () => sp.evaluate(() => [...document.querySelectorAll('dialog[open]')].map(d => d.textContent).join(' | '));
  const clickDialog = async label => {
    await (await sp.evaluateHandle(l => [...document.querySelectorAll('dialog[open] button')].findLast(b => b.textContent === l), label)).asElement().click();
    await sTick();
  };
  const waitFor = async (test, ms = 10000) => {
    for (let t = 0; t < ms && !(await test()); t += 50) await new Promise(r => setTimeout(r, 50));
    return test();
  };
  const tagWay = (id, k, v) => sp.evaluate(([id, k, v]) => window.p4.graph.ways.get(id).setTag(k, v, window.p4.undo.addAction), [id, k, v]);
  const serverOptions = await sp.$$eval('#server option', os => os.map(o => o.textContent));
  check('Options lists the two map data servers', serverOptions.join() === 'OpenStreetMap,OpenStreetMap dev server' && await sp.$eval('#server-badge', el => el.hidden), JSON.stringify(serverOptions));
  await sKey('s');
  check('S with nothing to save says so, as nothing would be uploaded', (await sStatus()) === 'No changes to save' && osm.calls.length === 0);
  await tagWay(residential, 'surface', 'asphalt');
  const bench = await sp.evaluate(() => window.p4.graph.createNode({ amenity: 'bench', created_by: 'x' }, 31.777, 35.2165, window.p4.undo.addAction).id);
  await sp.evaluate(() => {
    window.open = () => ({ closed: false, close() { this.closed = true; }, location: { set href(url) { window.loginUrl = url; } } });
  });
  await sKey('s');
  await waitFor(async () => !!(await sp.evaluate(() => window.loginUrl)));
  const authUrl = new URL(await sp.evaluate(() => window.loginUrl));
  const loginText = await dialogText();
  check('saving without a login opens the OSM login with PKCE, the client ID and the redirect address', authUrl.origin + authUrl.pathname === 'https://www.openstreetmap.org/oauth2/authorize'
    && authUrl.searchParams.get('client_id') === 'test-client' && authUrl.searchParams.get('redirect_uri') === 'http://localhost:1422/land.html'
    && authUrl.searchParams.get('scope') === 'read_prefs write_api' && authUrl.searchParams.get('code_challenge_method') === 'S256' && loginText.includes('Log in to OpenStreetMap'), authUrl.href);
  const land = await browser.newPage();
  await land.goto(`http://localhost:1422/land.html?code=c0de&state=${authUrl.searchParams.get('state')}`).catch(() => {});
  const saveOpened = await waitFor(async () => (await dialogText()).includes('Save Changes'));
  const tokenCall = calls('/oauth2/token')[0];
  const tokenForm = new URLSearchParams(tokenCall?.body ?? '');
  check('land.html passes the code back, which is exchanged for a token with the verifier, and the Save dialog opens', saveOpened && tokenForm.get('code') === 'c0de'
    && tokenForm.get('client_id') === 'test-client' && (tokenForm.get('code_verifier') ?? '').length > 40 && await sp.evaluate(() => localStorage.getItem('potlatch4.token.live')) === 'tok', tokenCall?.body);
  if (!land.isClosed()) await land.close();
  check('Log out is enabled as soon as the login is stored', await sp.$eval('#logout', el => !el.disabled));
  osm.uploads.push({ status: 409, body: `Version mismatch: Provided 1, server had: 2 of Way ${residential}` });
  osm.ways[residential] = { elements: [...await sp.evaluate(w => { const way = window.p4.graph.ways.get(w); return way.nodes.map(n => ({ type: 'node', id: n.id, lat: n.lat, lon: n.lon, version: n.version })); }, residential),
    { type: 'way', id: residential, version: 9, nodes: await sp.evaluate(w => window.p4.graph.ways.get(w).nodes.map(n => n.id), residential), tags: { highway: 'residential', name: 'From the server' } }] };
  await sp.type('dialog .sd-comment', 'Test edit');
  await sp.keyboard.press('Enter');
  const conflictAsked = await waitFor(async () => (await dialogText()).includes('changed by another mapper'));
  const createCall = calls('changeset/create')[0];
  check('Enter in the comment opens a changeset with the comment and Potlatch 4\'s tags, and a conflict asks to download their version', conflictAsked
    && createCall?.auth === 'Bearer tok' && createCall.body.includes('<tag k="created_by" v="Potlatch 4"/>') && createCall.body.includes('<tag k="comment" v="Test edit"/>')
    && /<tag k="version" v="\d+\.\d+\.\d+"\/>/.test(createCall.body), createCall?.body);
  await clickDialog('Yes');
  const savedOk = await waitFor(async () => (await sStatus()) === 'Changes successfully saved');
  const afterSave = await sp.evaluate(([w, n]) => {
    const { graph, undo } = window.p4;
    const way = graph.ways.get(w);
    const node = graph.nodes.get(5000 - n);
    return { way: [way.version, way.modified, way.tags.name, way.tags.surface], node: node && [node.version, node.modified, JSON.stringify(node.tags)], old: graph.nodes.has(n), undo: undo.canUndo(), dialogs: document.querySelectorAll('dialog[open]').length };
  }, [residential, bench]);
  const lastUpload = calls('changeset/101/upload').at(-1);
  check('Yes reloads the way and retries; the new node gets its id and version, and the undo history is cleared', savedOk && JSON.stringify(afterSave.way) === '[9,false,"From the server",null]'
    && JSON.stringify(afterSave.node) === '[1,false,"{\\"amenity\\":\\"bench\\"}"]' && !afterSave.old && !afterSave.undo && afterSave.dialogs === 0
    && lastUpload.body.includes(`<node id="${bench}" version="0" changeset="101" lat="31.777" lon="35.2165"><tag k="amenity" v="bench"/></node>`) && !lastUpload.body.includes(`way id="${residential}"`), JSON.stringify({ afterSave, body: lastUpload?.body }));
  await tagWay(residential, 'surface', 'gravel');
  await sKey('s');
  await waitFor(async () => (await sStatus()) === 'Changes successfully saved' && calls('changeset/101/upload').length === 3);
  check('the next save goes straight into the open changeset', calls('changeset/create').length === 1 && calls('changeset/101/upload').at(-1).body.includes(`<way id="${residential}" version="9" changeset="101">`),
    JSON.stringify({ creates: calls('changeset/create').length, uploads: calls('changeset/101/upload').map(c => c.body), status: await sStatus(), dialogs: await dialogText() }));
  await tagWay(residential, 'surface', 'compacted');
  osm.uploads.push({ delay: 1500 });
  await sKey('s');
  const viewable = await waitFor(() => sp.evaluate(() => [...document.querySelectorAll('dialog[open] button')].some(b => b.textContent === 'View data' && !b.hidden)));
  await clickDialog('View data');
  const uploading = await sp.evaluate(() => [...document.querySelectorAll('dialog[open] button')].some(b => b.textContent === 'Cancel'));
  await waitFor(() => sp.evaluate(() => [...document.querySelectorAll('dialog[open] button')].some(b => b.textContent === 'Close')));
  const shown = await sp.evaluate(() => document.querySelector('dialog[open] .sd-data')?.value ?? '');
  check('View data shows the osmChange while it is uploading, and the dialog stays open with it after the save, as in Potlatch 3', viewable && uploading
    && calls('changeset/101/upload').length === 4 && shown.includes(`<tag k="surface" v="compacted"/>`) && (await sStatus()) === 'Changes successfully saved', shown.slice(0, 200));
  await clickDialog('Close');
  await sKey('c');
  await waitFor(async () => (await sStatus()) === 'Changeset closed');
  check('C closes the changeset', calls('changeset/101/close').length === 1);
  await tagWay(residential, 'surface', 'dirt');
  await sKey('s');
  await waitFor(async () => (await dialogText()).includes('Save Changes'));
  check('the S that opens the Save dialog is not typed into the comment', await sp.$eval('dialog .sd-comment', el => el.value === '' && document.activeElement === el));
  osm.uploads.push({ status: 400, body: `Way ${residential} has duplicate tags with key name at line 1, column 80` });
  await sp.type('dialog .sd-comment', 'Second changeset');
  await clickDialog('Save >');
  await waitFor(async () => (await dialogText()).includes('problem with your changes'));
  await clickDialog('OK');
  check('a problem in the edit shows the object, and the dialog says the upload failed', await sp.evaluate(w => window.p4.controller.state.selection[0]?.id === w, residential)
    && (await dialogText()).includes('Failure when uploading data'));
  await clickDialog('View data');
  check('View data then shows the osmChange that failed', (await sp.evaluate(() => document.querySelector('dialog[open] .sd-data')?.value ?? '')).includes(`<way id="${residential}"`));
  await clickDialog('Close');
  osm.uploads.push({ status: 409, body: `Version mismatch: Provided 9, server had: 10 of Way ${residential}` });
  osm.ways[residential] = null;
  const downloads = calls(`way/${residential}/full.json`).length;
  await sKey('s');
  await waitFor(async () => (await dialogText()).includes('changed by another mapper'));
  await clickDialog('Yes');
  await waitFor(async () => (await dialogText()).includes('Please wait a few minutes before you retry'));
  await clickDialog('Retry');
  const retryAsked = await waitFor(async () => calls(`way/${residential}/full.json`).length === downloads + 2 && (await dialogText()).includes('Please wait a few minutes before you retry'));
  check('when downloading the other mapper\'s version fails, a possible server problem is explained with a Retry button, which tries again', retryAsked
    && (await dialogText()).includes("Couldn't download the current version from OpenStreetMap. There may be a problem with its servers.") && (await dialogText()).includes('OSM API 503: Unavailable'), await dialogText());
  await clickDialog('Cancel');
  check('Cancel ends the save as failed', (await dialogText()).includes('Failure when uploading data'), await dialogText());
  await clickDialog('Close');
  osm.uploads.push({ status: 500, body: 'Internal error' }, { status: 409, body: 'The changeset 102 was closed at 2026-12-24 10:00:00 UTC' });
  await sKey('s');
  await waitFor(async () => (await dialogText()).includes('A server error occurred'));
  await clickDialog('Yes');
  await waitFor(async () => (await dialogText()).includes('no longer valid'));
  await clickDialog('Yes');
  await waitFor(async () => (await dialogText()).includes('Please enter a description'));
  check('Yes to a closed changeset opens the Save dialog again, with the comment of the closed changeset', await sp.$eval('dialog .sd-comment', el => el.value) === 'Second changeset', await dialogText());
  await sp.evaluate(() => {
    const status = document.getElementById('status');
    const observer = new MutationObserver(() => {
      if (status.textContent !== 'Changes successfully saved') return;
      observer.disconnect();
      window.p4.graph.createNode({ amenity: 'bench' }, 28, 34.9, window.p4.undo.addAction);
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 's', code: 'KeyS', keyCode: 83, bubbles: true }));
    });
    observer.observe(status, { childList: true, characterData: true, subtree: true });
  });
  await clickDialog('Save >');
  await waitFor(async () => (await sStatus()) === 'Changes successfully saved');
  check('Yes retries after a server error, and Save opens a new changeset for the closed one, with its comment', calls('changeset/create').length === 3 && calls('changeset/103/upload').length === 1
    && calls('changeset/create')[2].body.includes('<tag k="comment" v="Second changeset"/>'), calls('changeset/create')[2]?.body);
  const asked = await waitFor(async () => (await dialogText()).includes('a long way away'));
  check('S as soon as a save ends starts the next save, here with an edit far from the open changeset', asked, await dialogText());
  await sp.click('dialog .sd-remember input');
  await clickDialog('Yes');
  await waitFor(async () => (await dialogText()).includes('Save Changes'));
  check('an edit far from the open changeset asks to start a new one, and Yes with "Remember my answer" closes it', calls('changeset/103/close').length === 1
    && await sp.evaluate(() => localStorage.getItem('potlatch4.afar_answer')) === 'yes');
  await clickDialog('Save >');
  await waitFor(async () => (await sStatus()) === 'Changes successfully saved');
  await sp.evaluate(() => window.p4.graph.createNode({ amenity: 'bench' }, 31.777, 35.2166, window.p4.undo.addAction));
  await sKey('s');
  await waitFor(async () => (await dialogText()).includes('Save Changes'));
  check('the remembered answer is used without asking', calls('changeset/104/close').length === 1);
  /** Store the login again, as a new login would. */
  const relogin = () => sp.evaluate(() => {
    localStorage.setItem('potlatch4.token.live', 'tok');
    window.p4.saveManager.host.loginChanged();
  });
  const clickLink = async label => {
    await (await sp.evaluateHandle(l => [...document.querySelectorAll('dialog[open] a')].find(a => a.textContent === l), label)).asElement().click();
    await sTick();
  };
  const tagRows = () => sp.$$eval('dialog[open] .sd-tags tbody tr', rows => rows.map(r => [...r.querySelectorAll('input')].map(i => (i.readOnly ? `(${i.value})` : i.value)).join('=')));
  await clickLink('Advanced');
  const fixedTags = await tagRows();
  await sp.click('dialog[open] .sd-tags tbody input');
  await clickLink('Delete');
  const keptFixed = await tagRows();
  await clickLink('Add');
  const newRow = await sp.evaluate(() => [document.activeElement.value, document.activeElement.selectionEnd - document.activeElement.selectionStart]);
  await sp.keyboard.type('source');
  await sp.keyboard.press('Tab');
  await sp.keyboard.type('survey');
  await sp.keyboard.press('Tab');
  await clickLink('Add');
  await sp.keyboard.type('created_by');
  await sp.keyboard.press('Tab');
  const fixedKeyRefused = await tagRows();
  await clickLink('Delete');
  const edited = await tagRows();
  check('the Advanced tab lists the changeset tags, keeps Potlatch 4\'s own fixed, and adds and deletes others, as in Potlatch 3', fixedTags.length === 2 && fixedTags[0] === '(created_by)=(Potlatch 4)' && /^\(version\)=\(\d+\.\d+\.\d+\)$/.test(fixedTags[1])
    && keptFixed.join() === fixedTags.join() && JSON.stringify(newRow) === '["(new key)",9]' && fixedKeyRefused.at(-1) === '(new key)=(new value)'
    && edited.join() === `${fixedTags.join()},source=survey`, JSON.stringify({ fixedTags, keptFixed, newRow, fixedKeyRefused, edited }));
  osm.creates.push({ status: 500, body: 'Database offline' });
  await clickDialog('Save >');
  await waitFor(async () => (await dialogText()).includes('Error creating changeset'));
  check('a changeset that cannot be created says why, and the changeset had the added tag', (await dialogText()).includes('Error creating changeset: Database offline')
    && calls('changeset/create').at(-1).body.includes('<tag k="source" v="survey"/>'), await dialogText());
  await clickDialog('Close');
  osm.creates.push({ status: 401, body: 'Unauthorized' });
  await sKey('s');
  await waitFor(async () => (await dialogText()).includes('Save Changes'));
  await clickDialog('Save >');
  await waitFor(async () => (await dialogText()).includes('expired'));
  check('an expired login when creating the changeset is forgotten, and saving again logs in', (await dialogText()).includes('Your login has expired. Save again to log in.')
    && await sp.evaluate(() => localStorage.getItem('potlatch4.token.live')) === null && await sp.$eval('#logout', el => el.disabled), await dialogText());
  await clickDialog('Close');
  await relogin();
  osm.uploads.push({ noCors: true });
  await sKey('s');
  await waitFor(async () => (await dialogText()).includes('Save Changes'));
  await clickDialog('Save >');
  await waitFor(async () => (await dialogText()).includes("Couldn't upload"));
  check('an upload that does not reach the server says why', (await dialogText()).includes("Couldn't upload data: Failed to fetch"), await dialogText());
  await clickDialog('Close');
  osm.uploads.push({ status: 401, body: 'Unauthorized' });
  await sKey('s');
  await waitFor(async () => (await dialogText()).includes('expired'));
  check('an expired login when uploading into the open changeset is forgotten', (await dialogText()).includes('Your login has expired. Save again to log in.')
    && await sp.evaluate(() => localStorage.getItem('potlatch4.token.live')) === null, await dialogText());
  await clickDialog('Close');
  await relogin();
  const savedBench = 5000 - bench;
  await sp.evaluate(n => window.p4.graph.nodes.get(n).setTag('backrest', 'yes', window.p4.undo.addAction), savedBench);
  osm.uploads.push({ status: 410, body: `The node with the id ${savedBench} has already been deleted` });
  await sKey('s');
  await waitFor(async () => (await dialogText()).includes('already been deleted'));
  await clickDialog('Yes');
  await waitFor(async () => (await sStatus()) === 'Changes successfully saved');
  check('Yes to an object already deleted by someone else forgets it and saves the rest', !(await sp.evaluate(n => window.p4.graph.nodes.has(n), savedBench))
    && !calls('changeset/105/upload').at(-1).body.includes(`id="${savedBench}"`) && calls('changeset/105/upload').at(-1).body.includes(`version="0" changeset="105" lat="31.777"`),
    calls('changeset/105/upload').at(-1)?.body);
  await sp.evaluate(() => window.p4.graph.createNode({ amenity: 'bench' }, 28, 34.901, window.p4.undo.addAction));
  osm.closeFails = true;
  await sKey('s');
  await waitFor(async () => (await dialogText()).includes('Save Changes'));
  const closeFailed = await sStatus();
  osm.closeFails = false;
  await clickDialog('Save >');
  await waitFor(async () => (await sStatus()) === 'Changes successfully saved');
  check('a changeset that cannot be closed says so, and the save goes on in a new one', closeFailed === "Couldn't close changeset" && calls('changeset/105/close').length === 1
    && calls('changeset/106/upload').length === 1, closeFailed);
  await tagWay(residential, 'surface', 'sand');
  await sp.evaluate(() => {
    window.storage = Object.getOwnPropertyDescriptor(window, 'localStorage') ?? Object.getOwnPropertyDescriptor(Window.prototype, 'localStorage');
    window.blocked = { configurable: true, get() { throw new DOMException('The operation is insecure.', 'SecurityError'); } };
    Object.defineProperty(window, 'localStorage', window.blocked);
  });
  await sKey('s');
  const askedAgain = await waitFor(async () => (await dialogText()).includes('a long way away'));
  await sp.click('dialog .sd-remember input');
  await clickDialog('No');
  const loginAsked = await waitFor(async () => (await dialogText()).includes('Log in to'));
  await sp.keyboard.press('Escape');
  await sTick();
  await sp.evaluate(() => Object.defineProperty(window, 'localStorage', window.storage));
  check('with site storage blocked after loading, saving asks again about the far-away changeset and for a login, without failing', askedAgain && loginAsked && (await dialogText()) === '', await dialogText());
  await sp.click('#options');
  await sp.click('#forget-answers');
  check('Forget remembered answers clears it', await sp.evaluate(() => localStorage.getItem('potlatch4.afar_answer')) === null);
  sp.once('dialog', d => d.dismiss());
  await sp.select('#server', 'dev');
  check('changing the server with unsaved changes asks first, and Cancel keeps it', await sp.$eval('#server', el => el.value) === 'live');
  await sp.click('#logout');
  check('Log out forgets the token', await sp.evaluate(() => localStorage.getItem('potlatch4.token.live')) === null && await sp.$eval('#logout', el => el.disabled));
  await sKey('s');
  await waitFor(async () => (await dialogText()).includes('a long way away'));
  await clickDialog('Yes');
  await waitFor(async () => (await dialogText()).includes('Log in to'));
  const changesetBeforeLogin = await sp.evaluate(() => window.p4.uploader.changeset);
  await sp.keyboard.press('Escape');
  await sTick();
  check('Yes to a new changeset without a login drops the open one, and closing the login dialog cancels the save', changesetBeforeLogin === null
    && (await dialogText()) === '' && calls('changeset/106/close').length === 0, await dialogText());
  await sKey('s');
  await waitFor(async () => (await dialogText()).includes('Log in to'));
  const deniedState = new URL(await sp.evaluate(() => window.loginUrl)).searchParams.get('state');
  const denied = await browser.newPage();
  await denied.goto(`http://localhost:1422/land.html?error=access_denied&error_description=${encodeURIComponent('The resource owner denied the request.')}&state=${deniedState}`).catch(() => {});
  check('a login refused on the OSM page is reported with the reason it gives', await waitFor(async () => (await sStatus()) === 'The resource owner denied the request.') && (await dialogText()) === '', await sStatus());
  if (!denied.isClosed()) await denied.close();
  await sp.evaluate(() => Object.defineProperty(window, 'localStorage', window.blocked));
  await sKey('s');
  await waitFor(async () => new URL(await sp.evaluate(() => window.loginUrl)).searchParams.get('state') !== deniedState);
  const unstoredState = new URL(await sp.evaluate(() => window.loginUrl)).searchParams.get('state');
  const unstored = await browser.newPage();
  await unstored.goto(`http://localhost:1422/land.html?code=c0de&state=${unstoredState}`).catch(() => {});
  const unstoredSave = await waitFor(async () => (await dialogText()).includes('Save Changes'));
  if (!unstored.isClosed()) await unstored.close();
  await clickDialog('Cancel');
  await sp.evaluate(() => Object.defineProperty(window, 'localStorage', window.storage));
  check('a login while site storage is blocked goes on to the Save dialog without being stored', unstoredSave && await sp.evaluate(() => localStorage.getItem('potlatch4.token.live')) === null, String(unstoredSave));
  await sp.evaluate(() => { window.open = () => null; });
  await sKey('s');
  check('a login window blocked by the browser is reported', await waitFor(async () => (await sStatus()) === 'The login window was blocked by the browser.'), await sStatus());
  // Cancel the first reload, to keep the coverage of the code that starts it.
  await sp.evaluate(() => navigation.addEventListener('navigate', e => e.preventDefault(), { once: true }));
  sp.once('dialog', d => d.accept());
  await sp.select('#server', 'dev');
  await keepCoverage(sp);
  sp.once('dialog', d => d.accept());
  await Promise.all([sp.waitForNavigation(), sp.select('#server', 'dev')]);
  await sp.waitForFunction(() => window.p4);
  await sp.evaluate(() => window.p4.ready());
  await settle(sp);
  const badgeText = await sp.$eval('#server-badge', el => (el.hidden ? '' : el.textContent));
  const devHosts = new Set(osm.calls.map(c => c.host));
  check('OK to changing the server reloads the page with the dev server, which shows on the toolbar', badgeText === 'OpenStreetMap dev server' && await sp.$eval('#server', el => el.value) === 'dev', JSON.stringify([badgeText, ...devHosts]));
  await sp.evaluate(() => localStorage.clear());
  await sp.close();

  const { p: hp } = await open('?fixture=test/fixtures/jerusalem.json&bg=none&zoom=18&lat=31.7770&lon=35.2165');
  await hp.evaluate(w => { location.hash = `#background=Bing&id=w${w}&map=17/31.7780/35.2170`; }, residential);
  await hp.waitForFunction(w => window.p4.controller.state.selection[0]?.id === w, {}, residential).catch(() => {});
  const followed = await hp.evaluate(() => ({ center: window.p4.view.map.getCenter().toArray().map(v => v.toFixed(4)), zoom: window.p4.view.zoom, bg: document.getElementById('background').value, sel: window.p4.controller.state.selection.map(e => e.id) }));
  check('a change to the address after loading moves the map, switches the background and selects the object, as in iD', followed.center.join() === '35.2170,31.7780'
    && followed.zoom === 17 && followed.bg === 'bing' && followed.sel.join() === String(residential), JSON.stringify(followed));
  await hp.close();
  const { p: qp } = await open(`?fixture=test/fixtures/jerusalem.json&bg=none&zoom=18&lat=31.7770&lon=35.2165&select=way/${residential}`);
  check('select= in the address selects the object', await qp.evaluate(w => window.p4.controller.state.selection[0]?.id === w, residential));
  const dragDivider = async x => {
    const divider = await (await qp.$('#divider')).boundingBox();
    await qp.mouse.move(divider.x + divider.width / 2, divider.y + 100);
    await qp.mouse.down();
    await qp.mouse.move(x, divider.y + 120, { steps: 4 });
    await qp.mouse.up();
    return qp.$eval('#sidebar', el => el.getBoundingClientRect().width);
  };
  const widened = await dragDivider(500);
  const narrowest = await dragDivider(20);
  check('dragging the divider resizes the sidebar, down to 120 pixels', widened === 500 && narrowest === 120, `${widened}, ${narrowest}`);
  await qp.close();
  await (async () => {
    const { p: b } = await open('?fixture=test/fixtures/jerusalem.json&bg=none&zoom=18&lat=31.7770&lon=35.2165');
    const ev = (f, ...args) => b.evaluate(f, ...args);
    const tick = () => new Promise(res => setTimeout(res, 100));
    /** Click a button with the mouse. */
    const press = async selector => {
      await b.click(selector);
      await tick();
    };
    /** Click a toolbox button, counted from the left. */
    const tool = i => press(`.tb-button:nth-child(${i})`);
    const select = async (...refs) => {
      await ev(rs => window.p4.controller.select(rs.map(([t, i]) => window.p4.graph.entity(t, i))), refs);
      await tick();
    };
    /** The toolbox's buttons: x for a disabled one, else its icon. */
    const tools = () => ev(() => [...document.querySelectorAll('.tb-button')].map(t => (t.disabled ? 'x' : t.firstChild.getAttribute('src').slice(9, -4))).join());
    /** The Save, Undo and Redo buttons: text and tooltip, or x for a disabled one. */
    const bar = () => ev(() => ['save', 'undo', 'redo'].map(i => document.getElementById(i)).map(t => (t.disabled ? 'x' : t.id === 'save' ? t.textContent : t.title)).join());
    const line = 4719645;
    const [area, middle, end] = await ev(l => {
      const { graph } = window.p4;
      const way = graph.ways.get(l);
      return [[...graph.ways.values()].find(w => w.isArea() && w.tags.building).id, way.nodes[1].id, way.nodes[0].id];
    }, line);
    const states = [await tools(), await bar()];
    await select(['way', line]);
    states.push(await tools());
    await select(['way', area]);
    states.push(await tools());
    await select(['node', middle]);
    states.push(await tools());
    await select(['way', line], ['way', area]);
    states.push(await tools());
    check('the toolbox and the toolbar enable the buttons that have something to do, as in Potlatch 3',
      states.join('|').replace('anti-clockwise', 'clockwise') === 'x,x,x,x,x,x,x,x|x,x,x|delete,arrow,x,x,straighten,x,x,parallel|delete,clockwise,x,x,x,circle,quadrilateralise,parallel|delete,x,cut,x,x,x,x,x|delete,arrow,x,x,straighten,circle,quadrilateralise,x', states.join('|'));
    /** The direction arrow's angle, and that of the way on the screen. */
    const arrow = () => ev(l => {
      const { graph, view } = window.p4;
      const { nodes } = graph.ways.get(l);
      const [p, q] = [nodes[0], nodes.at(-1)].map(n => view.map.project([n.lon, n.lat]));
      const drawn = Number(/rotate\((.+)deg\)/.exec(document.querySelector('.tb-button:nth-child(2) img').style.transform)[1]);
      return [drawn, Math.atan2(q.x - p.x, p.y - q.y) * 180 / Math.PI].map(a => Math.round((a + 360) % 360));
    }, line);
    await select(['way', line]);
    const before = await arrow();
    await tool(2);
    const after = await arrow();
    check('the arrow button points along the way, and reverses it', before[0] === before[1] && after[0] === after[1] && Math.abs(before[0] - after[0]) === 180, JSON.stringify([before, after]));
    const reversed = await bar();
    await press('#undo');
    const undone = [await bar(), (await arrow())[0]];
    await press('#redo');
    check('Undo and Redo name the action and do what Z and Shift+Z do, and Save can be pressed only with something to save',
      reversed === 'Save,Undo Reverse direction of objects (Z),x' && undone[0] === 'x,x,Redo Reverse direction of objects (Shift+Z)' && undone[1] === before[0] && await bar() === reversed && (await arrow())[0] === after[0],
      `${reversed}|${undone}`);
    await press('#undo');
    await select(['node', middle]);
    await tool(3);
    const halves = await ev(l => [l, [...window.p4.graph.ways.keys()].at(-1)], line);
    await select(...halves.map(i => ['way', i]));
    const joinable = await tools();
    await tool(4);
    const merged = await ev(l => window.p4.controller.state.selection.map(e => e.id).join() === String(l), line);
    check('the scissors split a way at the selected node, and the chain merges the parts', halves[1] < 0 && joinable === 'delete,arrow,x,merge,straighten,x,x,x' && merged, `${halves} ${joinable}`);
    await press('#undo');
    await press('#undo');
    await select(['node', middle]);
    const m = await (await b.$('#map')).boundingBox();
    await b.mouse.move(m.x + 300, m.y + 300);
    await b.keyboard.press('o');
    await b.mouse.move(m.x + 400, m.y + 350, { steps: 4 });
    const midDrag = await ev(() => window.p4.controller.state.constructor.name);
    await press('#undo');
    check('Undo in the middle of dragging the node made with O brings the replaced node back', midDrag === 'DragWayNode'
      && await ev(([l, n]) => window.p4.graph.ways.get(l).nodes[1].id === n && window.p4.controller.state.selection.length === 0, [line, middle]) && (await bar()).startsWith('x,x,'), `${midDrag} ${await bar()}`);
    const second = () => ev(() => `${document.querySelector('.tb-expand').textContent},${document.querySelectorAll('.tb-row')[1].getClientRects().length}`);
    const expanded = [await second()];
    await press('.tb-expand');
    expanded.push(await second());
    /** The selected way's nodes as places, and the status message, after which that is cleared. */
    const shape = () => ev(() => {
      const { controller } = window.p4;
      const text = document.getElementById('status').textContent;
      controller.onAlert('');
      return [controller.state.selection[0].nodes.map(n => [n.lon, n.lat, n.latp]), text];
    });
    /** Select a way, press a shape's button or key, take the result, and undo it: the result, and whether undo and redo are exact. */
    const reshape = async (way, act) => {
      await select(['way', way]);
      const [old] = await shape();
      await act();
      const [now, text] = await shape();
      const same = async (key, was) => {
        if (key === 'Z') await b.keyboard.down('Shift');
        await b.keyboard.press(key);
        await b.keyboard.up('Shift');
        await tick();
        await select(['way', way]);
        return JSON.stringify((await shape())[0]) === JSON.stringify(was);
      };
      const exact = await same('z', old) && await same('Z', now) && await same('z', old);
      return { old, now, text, exact };
    };
    const shapeTool = name => () => press(`.tb-button:has(img[src$="${name}.svg"])`);
    const key = k => async () => {
      await b.keyboard.press(k);
      await tick();
    };
    /** How far a way's nodes are from the line through its ends, in degrees. */
    const bend = ([p, ...rest]) => {
      const [x, , y] = rest.at(-1).map((v, i) => v - p[i]);
      return Math.max(...rest.map(q => Math.abs((q[0] - p[0]) * y - (q[2] - p[2]) * x) / Math.hypot(x, y)));
    };
    /** The cosines of an area's corners, but not of nearly straight ones. */
    const corners = nodes => nodes.slice(1).map((q, i) => {
      const [u, v] = [nodes[i], nodes[i + 2] ?? nodes[1]].map(r => [r[0] - q[0], r[2] - q[2]]);
      return Math.abs(u[0] * v[0] + u[1] * v[1]) / Math.hypot(...u) / Math.hypot(...v);
    }).filter(c => c < 0.7);
    const building = 157293741;
    const yard = 157293759;
    const straight = await reshape(line, shapeTool('straighten'));
    const round = await reshape(building, shapeTool('circle'));
    const square = [await reshape(yard, shapeTool('quadrilateralise')), await reshape(yard, key('q'))];
    await select(['node', await ev(w => window.p4.graph.ways.get(w).nodes[1].id, yard)]);
    await shapeTool('quadrilateralise')();
    await select(['way', yard]);
    const viaNode = (await shape())[0];
    await press('#undo');
    check('the toolbox shows more buttons, and fewer again', expanded.join('|') === 'Show more,0|Show less,1', expanded.join('|'));
    check('the straighten button straightens a way', straight.exact && bend(straight.old) > 1e-6 && bend(straight.now) < 1e-9, `${bend(straight.old)} ${bend(straight.now)} ${straight.exact}`);
    check('the circle button makes an area round', round.exact && round.old.length === 5 && round.now.length > 15, `${round.old.length} ${round.now.length} ${round.exact}`);
    check('the right-angle button and Q make the corners of an area right-angled, the button also from a node of it',
      square.every(s => s.exact && Math.max(...corners(s.old)) > 0.01 && Math.max(...corners(s.now)) < 1e-3 && JSON.stringify(s.now) === JSON.stringify(viaNode)), JSON.stringify(square.map(s => [corners(s.old), corners(s.now), s.exact])));
    const park = await reshape(159155844, key('q'));
    check('Q says when an area cannot be made right-angled, and leaves it', park.text === "Couldn't make right-angled" && JSON.stringify(park.old) === JSON.stringify(park.now), park.text);
    const winding = 4705691;
    const coarse = await reshape(winding, key('y'));
    await press('#options');
    await b.focus('#simplify');
    for (let i = 0; i < 4; i++) await b.keyboard.press('ArrowLeft');
    await press('#options');
    const fine = await reshape(winding, key('y'));
    check('Y simplifies a way, less with a higher accuracy in Options', coarse.exact && fine.exact && coarse.now.length < fine.now.length && fine.now.length <= fine.old.length, [coarse.old, coarse.now, fine.now].map(n => n.length).join());
    /** The current state, the ways and nodes made and not deleted, and the map's centre and zoom. */
    const drawn = () => ev(() => {
      const { controller, graph, view } = window.p4;
      const made = m => [...m.values()].filter(e => e.id < 0 && !e.deleted);
      return { state: controller.state.constructor.name, ways: made(graph.ways).map(w => w.nodes.map(n => [n.lon, n.lat, n.latp])), nodes: made(graph.nodes).length, view: `${view.map.getCenter()} ${view.map.getZoom()}` };
    });
    await select(['way', line]);
    const beside = await ev(l => {
      const { graph, view } = window.p4;
      const [p, q] = graph.ways.get(l).nodes.map(n => view.map.project([n.lon, n.lat]));
      const length = Math.hypot(q.x - p.x, q.y - p.y);
      const r = document.getElementById('map').getBoundingClientRect();
      const at = d => [r.left + (p.x + q.x) / 2 + d * (q.y - p.y) / length, r.top + (p.y + q.y) / 2 - d * (q.x - p.x) / length];
      return [at(15), at(-25)];
    }, line);
    await b.mouse.move(...beside[0]);
    await key('p')();
    await b.mouse.move(...beside[1], { steps: 3 });
    await tick();
    const follows = [await drawn(), await tools(), await ev(() => window.p4.view.renderer.dragged.size > 0)];
    await key('Escape')();
    const dropped = await drawn();
    await select(['way', line]);
    await shapeTool('parallel')();
    await b.mouse.move(...beside[1], { steps: 3 });
    await b.mouse.down();
    await b.mouse.up();
    await tick();
    const parallelWay = await drawn();
    const away = await ev(([l, [x, y]]) => {
      const { controller, graph, view } = window.p4;
      const r = document.getElementById('map').getBoundingClientRect();
      const mouse = view.map.unproject([x - r.left, y - r.top]);
      const [p, q] = controller.state.selection[0].nodes.map(n => view.map.project([n.lon, n.lat]));
      const m = view.map.project(mouse);
      return [Math.abs((q.x - p.x) * (m.y - p.y) - (q.y - p.y) * (m.x - p.x)) / Math.hypot(q.x - p.x, q.y - p.y), controller.state.selection[0].nodes.length === graph.ways.get(l).nodes.length];
    }, [line, beside[1]]);
    await key('z')();
    const unmade = await drawn();
    check('P and the parallel button draw a way that follows the mouse, which Esc drops and a click creates there',
      follows[0].state === 'SelectedParallelWay' && follows[0].ways.length === 0 && follows[1] === 'x,x,x,x,x,x,x,x' && follows[2] && dropped.state === 'NoSelection' && dropped.nodes === 0
      && parallelWay.state === 'SelectedWay' && parallelWay.ways.length === 1 && away[0] < 1 && away[1] && unmade.ways.length === 0 && unmade.nodes === 0, JSON.stringify([follows, dropped, parallelWay, away, unmade]));
    const corner = await ev(() => {
      const { view, controller } = window.p4;
      const r = document.getElementById('map').getBoundingClientRect();
      const empty = (x, y) => !view.renderer.hitTest(x, y);
      for (let y = 100; y < r.height - 200; y += 10) for (let x = 100; x < r.width - 300; x += 10) {
        if (!empty(x, y) || !empty(x + 60, y + 40)) continue;
        const { lat, lng } = view.map.unproject([x, y]);
        controller.createPOI({ building: 'yes' }, lat, lng);
        return [r.left + x, r.top + y];
      }
      return null;
    });
    const rectangle = async drag => {
      await b.keyboard.down('Shift');
      await b.mouse.move(corner[0] + 60, corner[1] + 40);
      await b.mouse.down();
      if (drag) await b.mouse.move(corner[0] + 60, corner[1] + 60, { steps: 5 });
      await tick();
      const during = [await drawn(), await ev(() => !!document.querySelector('.maplibregl-boxzoom'))];
      if (drag === 'Escape') await b.keyboard.press('Escape');
      await b.mouse.up();
      await b.keyboard.up('Shift');
      await tick();
      return [...during, await drawn(), await ev(() => window.p4.controller.state.selection[0]?.tags.building)];
    };
    const start = await drawn();
    const plain = await rectangle(false);
    const width = plain[2].ways[0].map(n => n.slice(0, 2));
    await key('z')();
    const poi = await ev(() => [...window.p4.graph.nodes.values()].find(n => n.id < 0 && !n.deleted).id);
    await select(['node', poi]);
    const turned = await rectangle(true);
    await key('z')();
    await select(['node', poi]);
    const escaped = await rectangle('Escape');
    const bends = corners([...turned[2].ways[0]]);
    check('Shift+click from a point draws a rectangle with its tags', plain[2].state === 'SelectedWay' && plain[3] === 'yes' && width[0][0] === width[1][0] && width[1][1] === width[2][1] && width[2][0] === width[3][0] && width[3][1] === width[0][1], JSON.stringify(plain));
    check('dragging then changes the shape of the rectangle, without moving or zooming the map', turned[0].state === 'DrawRectangle' && !turned[1] && turned[2].state === 'SelectedWay' && turned[2].view === start.view
      && JSON.stringify(turned[2].ways) !== JSON.stringify(plain[2].ways) && bends.length === 4 && Math.max(...bends) < 1e-6, JSON.stringify([turned, bends]));
    check('Esc takes the rectangle away', escaped[2].state === 'NoSelection' && escaped[2].ways.length === 0 && escaped[2].nodes === 1, JSON.stringify(escaped));
    const view0 = (await drawn()).view;
    await b.keyboard.down('Shift');
    await b.mouse.move(corner[0] + 60, corner[1] + 40);
    await b.mouse.down();
    await b.mouse.move(corner[0] + 160, corner[1] + 100, { steps: 5 });
    await tick();
    const box = await ev(() => !!document.querySelector('.maplibregl-boxzoom'));
    await b.keyboard.press('Escape');
    await b.mouse.up();
    await b.keyboard.up('Shift');
    await tick();
    check('Shift+drag still zooms to a box with nothing selected', box && (await drawn()).view === view0, `${box}`);
    await key('z')();
    /** The state and the selected objects. */
    const chosen = () => ev(() => [window.p4.controller.state.constructor.name, window.p4.controller.state.selection.map(e => `${e.type}/${e.id}`).sort()]);
    const drawBox = async (from, to, escape = false) => {
      await b.keyboard.down('Control');
      await b.mouse.move(...from);
      await b.mouse.down();
      await b.mouse.move(...to, { steps: 5 });
      await tick();
      const during = [await chosen(), (await drawn()).view];
      if (escape) await b.keyboard.press('Escape');
      await b.mouse.up();
      await b.keyboard.up('Control');
      await tick();
      return during;
    };
    await ev(() => window.p4.controller.select([]));
    const spots = await ev(() => {
      const { view } = window.p4;
      const r = document.getElementById('map').getBoundingClientRect();
      for (let y = 100; y < 300; y += 7) for (let x = 100; x < 300; x += 7) if (!view.renderer.hitTest(x, y)) return [[r.left + x, r.top + y], [r.left + x + 250, r.top + y + 200]];
      return null;
    });
    const boxing = await drawBox(...spots);
    const boxed = await chosen();
    const inBox = await ev(([[x, y], [x2, y2]]) => {
      const { graph, view } = window.p4;
      const r = document.getElementById('map').getBoundingClientRect();
      const within = n => {
        const p = view.map.project([n.lon, n.lat]);
        return p.x > x - r.left && p.x < x2 - r.left && p.y > y - r.top && p.y < y2 - r.top;
      };
      return [...[...graph.ways.values()].filter(w => w.nodes.some(within)), ...[...graph.nodes.values()].filter(n => !n.deleted && n.parentWays.length === 0 && within(n))].map(e => `${e.type}/${e.id}`);
    }, spots);
    await drawBox(...spots);
    const unboxed = await chosen();
    await drawBox(...spots, true);
    const noBox = await chosen();
    check('Ctrl+drag selects everything in a box without moving the map, and the same box again selects nothing',
      boxing[0][0] === 'SelectArea' && boxing[1] === view0 && boxed[0] === 'SelectedMultiple' && inBox.length > 10 && inBox.every(e => boxed[1].includes(e)) && unboxed[0] === 'NoSelection' && (await drawn()).ways.length === 0, JSON.stringify([boxing, boxed[1].length, inBox.length, unboxed]));
    check('Esc drops the box', noBox[0] === 'NoSelection', JSON.stringify(noBox));
    const [around, hole] = await ev(() => {
      const { graph, view } = window.p4;
      let id = 8e9;
      const ring = (x, y, r, tags) => {
        const nodes = [[-r, -r], [r, -r], [r, r], [-r, r]].map(([dx, dy]) => {
          const { lat, lng } = view.map.unproject([x + dx, y + dy]);
          return { type: 'node', id: ++id, version: 1, lat, lon: lng };
        });
        const way = { type: 'way', id: ++id, version: 1, tags, nodes: [...nodes, nodes[0]].map(n => n.id) };
        graph.loadJSON({ elements: [...nodes, way] });
        return way.id;
      };
      return [ring(300, 300, 60, { landuse: 'grass' }), ring(300, 300, 20, { natural: 'water' })];
    });
    await ev(ids => window.p4.controller.select(ids.map(id => window.p4.graph.ways.get(id))), [around, hole]);
    await tick();
    const offers = [await tools(), await b.$eval('.tb-button:nth-child(4)', t => t.title)];
    const multipolygon = () => ev(l => {
      const { graph, controller } = window.p4;
      return JSON.stringify([[...graph.relations.values()].filter(r => r.id < 0 && !r.deleted).map(r => [r.tags, r.members.map(m => [m.role, m.ref])]), graph.ways.get(l).tags, controller.state.constructor.name]);
    }, around);
    const made = [];
    for (const act of [() => press('.tb-button:nth-child(4)'), key('h')]) {
      await act();
      made.push(await multipolygon());
      await key('z')();
      made.push(JSON.parse(await multipolygon())[0].length);
      await ev(ids => window.p4.controller.select(ids.map(id => window.p4.graph.ways.get(id))), [around, hole]);
    }
    const wanted = JSON.stringify([[[{ landuse: 'grass', type: 'multipolygon' }, [['outer', around], ['inner', hole]]]], {}, 'SelectedWay']);
    check('with an area in another selected, the merge button and H make a multipolygon', offers[0].startsWith('delete,arrow,x,multipolygon,') && offers[1] === 'Make multipolygon (H)' && made.join() === [wanted, 0, wanted, 0].join(), JSON.stringify([offers, made]));
    await press('.tb-expand');
    await select(['node', end]);
    const nodeTitle = await b.$eval('.tb-button', t => t.title);
    await select(['way', area]);
    const areaTitle = await b.$eval('.tb-button', t => t.title);
    await select(['way', line]);
    const wayTitle = await b.$eval('.tb-button', t => t.title);
    await tool(1);
    check('the bin deletes the selection, and its tooltip says what it deletes', await ev(l => window.p4.graph.ways.get(l).deleted, line) && await tools() === 'x,x,x,x,x,x,x,x'
      && [nodeTitle, areaTitle, wayTitle].join() === 'Delete Node (Delete),Delete Area (Shift+Delete),Delete Way (Shift+Delete)', [nodeTitle, areaTitle, wayTitle].join());
    const asked = [];
    b.on('dialog', d => {
      asked.push(d.type());
      d.dismiss();
    });
    await ev(() => { location.href = 'about:blank'; });
    await tick();
    const stayed = b.url();
    await press('#undo');
    const height = () => ev(() => window.p4.view.map.getContainer().clientHeight);
    const heights = [];
    for (const width of [1100, 1000, 900, 800]) {
      await b.setViewport({ width, height: 800 });
      for (const message of ['', 'A message '.repeat(40)]) {
        await ev(m => window.p4.controller.onAlert(m), message);
        await tick();
        heights.push(await height());
      }
    }
    await b.setViewport({ width: 1280, height: 800 });
    await tick();
    check('a long status message does not resize the map, and shows whole in its tooltip', heights.every((h, i) => h === heights[i - i % 2]) && (await b.$eval('#status', t => t.title.length)) === 400, heights.join());
    /** The toolbox's edges as distances from the map's: left, top, right and bottom. */
    const place = () => ev(() => {
      const [m, t] = ['#map', '.tb-panel'].map(s => document.querySelector(s).getBoundingClientRect());
      return [t.left - m.left, t.top - m.top, m.right - t.right, m.bottom - t.bottom].map(Math.round);
    });
    /** Drag the toolbox by its title bar. */
    const drag = async (dx, dy) => {
      const t = await (await b.$('.tb-bar')).boundingBox();
      await b.mouse.move(t.x + 20, t.y + 5);
      await b.mouse.down();
      await b.mouse.move(t.x + 20 + dx, t.y + 5 + dy, { steps: 4 });
      await b.mouse.up();
      await b.mouse.move(t.x, t.y - 50);
      return place();
    };
    const [p0, p1] = [await place(), await drag(-300, -200)];
    await drag(0, -3000);
    await press('.tb-expand');
    const grown = await place();
    await press('.tb-expand');
    const viewBefore = await ev(() => window.p4.view.map.getCenter().toString());
    const far = [await drag(-3000, -3000), await drag(3000, 3000)];
    await drag(-600, -400);
    await b.setViewport({ width: 700, height: 350 });
    await tick();
    const small = await place();
    await b.setViewport({ width: 1280, height: 800 });
    check('the toolbox moves with its title bar without moving the map, and stays inside the map, also when that shrinks',
      p1[2] === p0[2] + 300 && p1[3] === p0[3] + 200 && far[0][0] === 0 && far[0][1] === 0 && far[1][2] === 0 && far[1][3] === 0 && [...small, ...grown].every(d => d >= 0)
      && await ev(() => window.p4.view.map.getCenter().toString()) === viewBefore, JSON.stringify([p0, p1, grown, far, small]));
    /** Whether the toolbox shows, and whether its option is ticked. */
    const shown = () => ev(() => `${document.querySelector('.tb-panel').getClientRects().length > 0},${document.getElementById('show-toolbox').checked}`);
    const visible = [await shown()];
    await press('.tb-close');
    visible.push(await shown());
    // Reloading loses the coverage of the code that runs as the page is left, so it is called here too.
    const asksWithoutChanges = await ev(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
    await keepCoverage(b);
    await b.reload();
    await b.waitForFunction(() => window.p4);
    await ev(() => window.p4.ready());
    visible.push(await shown());
    await press('#options');
    await press('#show-toolbox');
    visible.push(await shown());
    check('the simplify accuracy is remembered after a reload', await ev(() => document.getElementById('simplify').value === '1' && window.p4.controller.simplifyTolerance === 0.00001));
    check('closing the toolbox is remembered after a reload, and Options shows it again', visible.join('|') === 'true,true|false,false|false,false|true,true', visible.join('|'));
    check('closing a page with unsaved changes asks first, and one without them does not', stayed.includes('localhost') && asked.join() === 'beforeunload' && !asksWithoutChanges, `${stayed} ${asked} ${asksWithoutChanges}`);
    await ev(() => {
      const start = Date.now;
      window.setInterval = f => { window.minute = m => { Date.now = () => start() + m * 60000; f(); }; return 1; };
      window.clearInterval = () => {};
      window.p4.graph.ways.get(4719645).setTag('surface', 'gravel', window.p4.undo.addAction);
    });
    await tick();
    const label = async m => {
      await ev(x => window.minute(x), m);
      return b.$eval('#save', t => t.textContent);
    };
    const labels = [await label(4), await label(5), await label(20)];
    const reminder = await b.$eval('#status', t => t.textContent);
    await press('#undo');
    labels.push(await b.$eval('#save', t => `${t.textContent} ${t.disabled}`));
    check('Save shows the minutes since the first unsaved change, and after 20 the status bar asks to save', labels.join() === 'Save,Save (5m),Save (20m),Save true' && reminder === '20m since last save - please save regularly', `${labels} ${reminder}`);
    await ev(() => localStorage.clear());
    await b.close();
  })();
  const { p: pp } = await open('?bg=none&zoom=16&lat=31.6121&lon=35.5649');
  const far = await pp.evaluate(() => {
    const elements = [{ type: 'node', id: 9e9, lat: 10, lon: 10, version: 1 }, { type: 'node', id: 9e9 + 1, lat: 10.001, lon: 10, version: 1 }];
    for (let i = 0; i < 3000; i++) elements.push({ type: 'way', id: 9e9 + i, version: 1, nodes: [9e9, 9e9 + 1] });
    window.p4.graph.loadJSON({ elements });
    window.p4.controller.select([window.p4.graph.ways.get(9e9)]);
    return window.p4.graph.ways.size;
  });
  await pp.evaluate(() => window.p4.view.map.panBy([100, 0], { animate: false }));
  await settle(pp);
  const purged = await pp.evaluate(() => {
    const { graph } = window.p4;
    const lake = graph.relations.get(9351124).members;
    return { ways: graph.ways.size, kept: graph.ways.has(9e9), other: graph.ways.has(9e9 + 1), lake: lake.filter(m => graph.ways.has(m.ref)).length, members: lake.length };
  });
  check('with more than 3000 ways loaded, moving the map forgets the ways out of view, except the selected one and the whole lake in view', far > 3000 && purged.kept && !purged.other
    && purged.lake === purged.members && purged.ways < 200, JSON.stringify({ far, purged }));
  await pp.close();
  const failing = (request, url) => (url.pathname.endsWith('/map.json') || url.hostname === 'osmlab.github.io'
    ? { status: 500, contentType: 'text/plain', headers: { 'Access-Control-Allow-Origin': '*' }, body: 'Server down' } : undefined);
  const { p: fp1 } = await open('?bg=none&zoom=18&lat=31.7770&lon=35.2165', failing);
  const failedLoad = await fp1.$eval('#status', el => el.textContent);
  const builtIn = await fp1.$$eval('#background option', options => options.map(o => o.value));
  check('a download that fails says so in the status bar, and without the imagery index the background menu has the built-in sources', failedLoad === 'Load failed: OSM API 500: Server down'
    && builtIn[0] === 'none' && builtIn.includes('osm') && !builtIn.includes('EsriWorldImagery'), `${failedLoad}; ${builtIn.join(', ')}`);
  await fp1.close();
  const { p: rp } = await open('?bg=none&id=r9351124,w999');
  const missing = await rp.$eval('#status', el => el.textContent);
  await rp.evaluate(() => window.p4.view.map.panBy([100, 0], { animate: false }));
  await settle(rp);
  const afterMove = await rp.$eval('#status', el => el.textContent);
  check('an object in the address that cannot be downloaded is reported in the status bar, also after the map fits the others, until the map moves',
    missing === 'Load failed: OSM API 404: Not recorded | Zoom in to download' && afterMove === 'Zoom in to download', `${missing}; then "${afterMove}"`);
  await rp.close();
  const { p: ap, requests: aRequests } = await open('?bg=none&zoom=17&lat=0&lon=179.9995');
  const boxes = aRequests.filter(r => r.startsWith('map.json')).map(r => new URLSearchParams(r.split('?')[1]).get('bbox').split(',').map(Number));
  check('a view across the antimeridian downloads the parts on both sides of it', boxes.length === 2 && boxes.some(b => b[0] > 179.99 && b[2] === 180) && boxes.some(b => b[0] === -180 && b[2] < -179.99), JSON.stringify(boxes));
  await ap.close();
  {
    // The panel, its dialogs and the editors, on an empty map and with a map features file of its own.
    const { p: u } = await open('?bg=none&zoom=14&lat=31.7770&lon=35.2165');
    const ev = (f, ...args) => u.evaluate(f, ...args);
    const wait = () => ev(() => new Promise(r => setTimeout(() => requestAnimationFrame(() => r()), 30)));
    const panel = () => ev(() => document.getElementById('sidebar').innerText.replace(/\s+/g, ' ').trim());
    const dialogs = () => ev(() => [...document.querySelectorAll('dialog[open]')].map(d => d.querySelector('.tv-title span').textContent).join());
    const press = async k => {
      await ev(() => document.activeElement?.blur?.());
      await u.keyboard.press(k);
      await wait();
    };
    /** Click the last element with this selector and text, in the top dialog if one is open. */
    const clickText = async (selector, text) => {
      await ev(([s, t]) => [...([...document.querySelectorAll('dialog[open]')].at(-1) ?? document).querySelectorAll(s)].findLast(e => e.textContent === t).click(), [selector, text]);
      await wait();
    };
    /** Send an event to the nth element with this selector. */
    const send = async (selector, type, n = 0) => {
      await ev(([s, t, i]) => document.querySelectorAll(s)[i].dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true })), [selector, type, n]);
      await wait();
    };
    /** Type into the nth field with this selector instead of what it has, and press Tab. */
    const fill = async (selector, text, n = 0) => {
      const el = (await u.$$(selector))[n];
      await el.focus();
      await el.evaluate(i => i.select());
      if (text) await u.keyboard.type(text);
      else await u.keyboard.press('Backspace');
      await u.keyboard.press('Tab');
      await wait();
    };
    const node = (tags, lat = 31.777, lon = 35.2165) => ev(([t, la, lo]) => window.p4.graph.createNode(t, la, lo, window.p4.undo.addAction).id, [tags, lat, lon]);
    const relation = (tags, members) => ev(([t, ms]) => window.p4.graph.createRelation(t, ms.map(([type, ref, role]) => ({ type, ref, role })), window.p4.undo.addAction).id, [tags, members]);
    const select = async (...refs) => {
      await ev(rs => window.p4.controller.select(rs.map(([t, i]) => window.p4.graph.entity(t, i))), refs);
      await wait();
    };
    const tags = (t, i) => ev(([t, i]) => window.p4.graph.entity(t, i).tags, [t, i]);
    const members = r => ev(r => window.p4.graph.relations.get(r).members.map(m => `${m.ref}:${m.role}`).join(), r);
    /** Use a map features file with these contents. */
    const features = xml => ev(async x => {
      const { loadMapFeatures } = await import('/src/presets/mapfeatures.ts');
      window.p4.tagViewer.setMapFeatures(await loadMapFeatures('x', async () => x));
    }, xml);

    await press('t');
    await press('t');
    const simpleEmpty = await panel();
    await press('+');
    check('with nothing selected, T and + leave the point palette', simpleEmpty.startsWith('Add new points') && await panel() === simpleEmpty);

    const a = await node({ a: '1', b: '2' });
    await select(['node', a]);
    await send('#sidebar input.tv-key', 'dblclick');
    await fill('#sidebar input.tv-key', ' a');
    check('double-clicking a field adds no row, and spaces around a key change nothing', JSON.stringify(await tags('node', a)) === '{"a":"1","b":"2"}' && !(await panel()).includes('new tag'), await panel());
    await ev(() => {
      const key = document.querySelectorAll('#sidebar input.tv-key')[1];
      key.value = 'c';
      key.dispatchEvent(new Event('change'));
    });
    await wait();
    await fill('#sidebar input.tv-value', '');
    check('emptying a value deletes the tag', JSON.stringify(await tags('node', a)) === '{"c":"2"}', JSON.stringify(await tags('node', a)));
    await press('+');
    await fill('#sidebar input.tv-value', 'x', 1);
    const halfRow = JSON.stringify(await tags('node', a));
    await fill('#sidebar input.tv-key', 'n', 1);
    check('a new row becomes a tag once it has both a value and a key, in either order', halfRow === '{"c":"2"}' && JSON.stringify(await tags('node', a)) === '{"c":"2","n":"x"}', `${halfRow} ${JSON.stringify(await tags('node', a))}`);
    await press('+');
    await clickText('#sidebar .tv-links a', 'Delete');
    const rowGone = await ev(() => document.querySelectorAll('#sidebar input.tv-key').length);
    await press('+');
    await (await u.$('#sidebar input.tv-key')).focus();
    await ev(() => {
      const del = [...document.querySelectorAll('#sidebar .tv-links a')].find(e => e.textContent === 'Delete');
      del.click();
      del.click();
    });
    await wait();
    check('Delete removes the selected new row, or the selected tag beside one, and a quick second click removes nothing more', rowGone === 2 && JSON.stringify(await tags('node', a)) === '{"n":"x"}', `${rowGone} ${JSON.stringify(await tags('node', a))}`);

    await send('#sidebar .tv-relations th', 'dblclick');
    const none = await ev(() => document.querySelector('dialog p').textContent);
    await clickText('button', '×');
    check('double-clicking the relations grid opens the relations to add to, which says when there are none', none === 'No relations available' && await dialogs() === '', none);
    const b = await node({ name: 'B' });
    await select(['node', a], ['node', b]);
    await clickText('#sidebar .tv-links a', 'Add to');
    await clickText('button', 'New Relation...');
    const r1 = await ev(() => Math.min(...window.p4.graph.relations.keys()));
    check('New Relation makes a relation of all the selected objects and opens its editor', await members(r1) === `${a}:,${b}:` && await dialogs() === 'Edit Relation', `${await members(r1)} ${await dialogs()}`);
    await features('<mapFeatures/>');
    const outer = await relation({ type: 'x<y>' }, [['relation', r1, ''], ['node', a, '']]);
    await ev(r => window.p4.graph.relations.get(r).setTag('name', 'One', window.p4.undo.addAction), r1);
    await wait();
    await clickText('.tv-bar a', 'Advanced');
    await ev(() => document.querySelector('dialog .tv-relations .tv-description').ondblclick());
    const nested = await dialogs();
    await ev(() => document.querySelector('dialog[open]').close());
    await wait();
    check('closing a relation\'s editor also closes the editor opened from it', nested === 'Edit Relation,Edit Relation' && await dialogs() === '', `${nested}; ${await dialogs()}`);
    await select(['node', a]);
    const described = await ev(() => [...document.querySelectorAll('#sidebar .tv-description')].map(d => d.textContent));
    check('a relation\'s description shows its tags as text', described.join() === ' One,x<y>', described.join());
    await send('#sidebar .tv-description', 'dblclick', 0);
    await send('#sidebar .tv-description', 'dblclick', 1);
    const reopened = await ev(() => `${document.querySelectorAll('dialog[open]').length} ${document.querySelector('dialog .tv-id b').textContent}`);
    await ev(r => window.p4.graph.relations.get(r).remove(window.p4.undo.addAction), outer);
    await wait();
    check('opening another relation\'s editor replaces the open one, and deleting its relation closes it', reopened === `1 ${outer}` && await dialogs() === '', `${reopened}; ${await dialogs()}`);

    await select(['node', a]);
    await send('#sidebar .tv-menu-button', 'click');
    await u.mouse.click(700, 500);
    const menuLeft = await ev(() => document.querySelectorAll('.tv-menu').length);
    await select(['node', a]);
    await send('#sidebar .tv-menu-button', 'click');
    u.once('dialog', d => d.dismiss());
    await clickText('.tv-menu div', 'Delete relation');
    check('a click elsewhere closes the relation actions menu, and Cancel keeps the relation', menuLeft === 0 && !(await ev(r => window.p4.graph.relations.get(r).deleted, r1)), String(menuLeft));
    await send('#sidebar .tv-relations tbody tr', 'click');
    await ev(r => window.p4.graph.relations.get(r).removeMemberByIndex(0, window.p4.undo.addAction), r1);
    await wait();
    await clickText('#sidebar .tv-links a', 'Remove from');
    check('Remove from does nothing once the row it was for has gone', await members(r1) === `${b}:`, await members(r1));
    await select(['node', a], ['node', b]);
    await clickText('#sidebar .tv-links a', 'Add to');
    await u.select('dialog select', String(r1));
    await clickText('dialog button', 'Select');
    const bothIn = await members(r1);
    const c = await node({});
    await ev(([r, n]) => window.p4.graph.relations.get(r).appendMember({ type: 'node', ref: n, role: '' }, window.p4.undo.addAction), [r1, c]);
    await wait();
    await send('#sidebar .tv-relations .tv-delete', 'click');
    check('several objects are added to a relation, and removed from it, together', bothIn === `${b}:,${a}:` && await members(r1) === `${c}:`, `${bothIn}; ${await members(r1)}`);

    /** Load a relation by its id from the Add to dialog. */
    const load = async id => {
      await clickText('#sidebar .tv-links a', 'Add to');
      await clickText('dialog button', 'Load Relation...');
      if (id) await u.keyboard.type(id);
      await u.keyboard.press('Enter');
      await settle(u);
    };
    await select(['node', a]);
    await load('');
    await load('999');
    const notLoaded = await ev(n => [window.p4.graph.nodes.get(n).parents.size, document.getElementById('status').textContent], a);
    await load('9351124');
    const loaded = await ev(n => window.p4.graph.nodes.get(n).parentRelations.map(r => r.id).join(), a);
    check('Load Relation downloads a relation and adds the object to it, but not without an id or when the download fails', notLoaded[0] === 0 && notLoaded[1].startsWith('Load failed: OSM API 404') && loaded === '9351124', `${notLoaded.join()}; ${loaded}`);
    await press('t');
    await select(['relation', 9351124]);
    await features('<mapFeatures><category id="c" name="Water"/><feature name="Lake"><category>c</category><area/><tag k="natural" v="water"/></feature></mapFeatures>');
    await wait();
    await clickText('#sidebar button', 'Lake');
    const areaTiles = await ev(() => [...document.querySelectorAll('.fm-tile')].map(t => t.innerText).join());
    await u.keyboard.press('Escape');
    check('the feature menu of a multipolygon has the features of areas', areaTiles === 'Lake', areaTiles);

    await select(['relation', r1]);
    await clickText('#sidebar .tv-bar a', 'Members');
    await fill('#sidebar .tv-members input', 'stop');
    const roleSet = await members(r1);
    await ev(() => {
      const row = document.querySelector('#sidebar .tv-members tbody tr');
      const dataTransfer = new DataTransfer();
      row.dispatchEvent(new DragEvent('dragstart', { dataTransfer }));
      row.dispatchEvent(new DragEvent('drop', { dataTransfer, cancelable: true }));
    });
    await select(['node', a]);
    const afterMembers = await ev(() => document.querySelector('#sidebar .tv-bar .current').textContent);
    check('the Members tab sets a role, and an object that is not a relation then shows the Advanced tab', roleSet === `${c}:stop` && await members(r1) === roleSet && afterMembers === 'Advanced', `${roleSet}; ${afterMembers}`);

    await press('t');
    /** The Simple tab's summary for a node with `tags` in relations with these tags. */
    const summary = async (nodeTags, ...relations) => {
      const n = await node(nodeTags);
      for (const t of relations) await relation(t, [['node', n, '']]);
      await select(['node', n]);
      return ev(() => document.querySelector('.tv-feature-summary').innerText.replace(/\s+/g, ' '));
    };
    const summaries = [await summary({ amenity: 'zoo', x: '1' }), await summary({ name: 'N' }), await summary({}, { type: 'site', name: 'S' }, { type: 'site' }, { ref: '7' }, {})];
    check('the summary counts one other tag, and names relations by type, name or ref', summaries.join('|') === 'Tags: amenity=zoo; and 1 other tag (edit)|Tags: N (edit)|Tags: none Relations: site (S); site; 7; unknown (edit)', summaries.join('|'));

    await features(`<mapFeatures><category id="c" name="Things"/>
      <feature name="Thing"><category>c</category><point/><tag k="thing" v="yes"/>
        <input type="freetext" key="name" name="Name" presence="always"/><input type="checkbox" key="box" name="Box" presence="always"/>
        <input type="number" key="num" name="Num" presence="always" minimum="1" maximum="9"/><input type="slider" key="slide" name="Slide" presence="always" minimum="1" maximum="5" default="3" labels="low,high"/>
        <input type="choice" key="pick" name="Pick" presence="always"><choice value="p" text="P"/><choice value="q" text="Q"/></input>
        <input type="freetext" key="odd" name="Odd" category="Odd" subcategory="Sub"/><input type="freetext" key="det" name="Det" category="Details"/></feature>
      <feature><category>c</category><point/><within entity="relation" k="group"/></feature></mapFeatures>`);
    const thing = await node({ thing: 'yes', name: 'T', box: 'maybe' });
    await select(['node', thing]);
    const boxNote = await ev(() => document.querySelector('#sidebar .ed-check').textContent);
    const toggle = async () => { await (await u.$('#sidebar .ed-check input')).click(); await wait(); };
    await toggle();
    const boxOn = (await tags('node', thing)).box;
    await toggle();
    check('a check box shows a value that is neither yes nor no as such, and sets yes and no', boxNote === 'Not yes/no' && boxOn === 'yes' && (await tags('node', thing)).box === 'no', `${boxNote} ${boxOn}`);
    await fill('#sidebar .ed-text input', '');
    await (await u.$('#sidebar .ed-number input')).focus();
    await u.keyboard.type('-');
    await ev(() => document.querySelector('#sidebar .ed-number input').dispatchEvent(new Event('change')));
    const badNumber = await ev(() => document.querySelector('#sidebar .ed-number input').value);
    await fill('#sidebar .ed-number input', '4');
    const goodNumber = (await tags('node', thing)).num;
    await fill('#sidebar .ed-number input', '');
    let now = await tags('node', thing);
    check('emptying a text or number field removes its tag, and what is not a number changes nothing', now.name === undefined && badNumber === '' && goodNumber === '4' && now.num === undefined, JSON.stringify([badNumber, goodNumber, now]));
    await (await u.$('#sidebar .ed-slider input')).focus();
    await u.keyboard.press('Home');
    await wait();
    check('a slider at its minimum shows the first label', (await tags('node', thing)).slide === '1' && await ev(() => document.querySelector('#sidebar .ed-value').textContent) === 'low');
    const lists = () => ev(() => document.querySelectorAll('.ed-list').length);
    const drop = '#sidebar .ed-dropdown';
    await u.click(drop);
    await u.click(drop);
    const closedByButton = await lists();
    await u.click(drop);
    await send('#map', 'mousedown');
    const closedOutside = await lists();
    await u.click(drop);
    await u.keyboard.press('a');
    await u.keyboard.press('ArrowUp');
    await u.keyboard.press('Enter');
    await wait();
    const byArrow = (await tags('node', thing)).pick;
    const pickDepth = await ev(() => window.p4.undo.undoActions.length);
    await u.click(drop);
    await clickText('.ed-option', 'Q');
    check('a drop-down list closes with a click on its button or elsewhere, Up goes back in it, and choosing the same value changes nothing', closedByButton === 0 && closedOutside === 0 && byArrow === 'q'
      && await ev(() => window.p4.undo.undoActions.length) === pickDepth && await lists() === 0, JSON.stringify({ closedByButton, closedOutside, byArrow }));
    await clickText('#sidebar .ed-tab', 'Odd');
    const tabs = await ev(() => [...document.querySelectorAll('#sidebar .ed-tab')].map(t => `${t.textContent}${t.querySelector('img') ? '+' : ''}`).join());
    const details = () => ev(async () => {
      document.querySelector('#sidebar .ed-panel summary').click();
      await new Promise(r => setTimeout(r, 50));
      window.p4.tagViewer.refresh();
      return document.querySelector('#sidebar .ed-panel').open;
    });
    const panels = [await details(), await details()];
    check('a category of its own comes after the known ones, without an icon, and its panels stay open or closed', tabs === 'Basic+,Details+,Odd' && panels.join() === 'true,false', `${tabs} ${panels.join()}`);
    await clickText('#sidebar button', 'Thing');
    const tiles = await ev(() => [...document.querySelectorAll('.fm-tile')].map(t => t.innerText).join());
    const menuDepth = await ev(() => window.p4.undo.undoActions.length);
    await clickText('.fm-tile', 'Thing');
    check('choosing the feature that the object has closes the menu and changes nothing', tiles === 'Thing,' && await ev(() => [document.querySelectorAll('.fm-menu').length, window.p4.undo.undoActions.length].join()) === `0,${menuDepth}`, tiles);
    const grouped = await node({ x: '1' });
    await relation({ group: 'yes' }, [['node', grouped, '']]);
    await select(['node', grouped]);
    const nameless = await ev(() => [document.querySelector('.tv-feature-name').textContent, document.querySelectorAll('.tv-feature img').length].join());
    check('a feature without a name, icon and help page shows as unknown', nameless === 'unknown,0', nameless);
    const way = await ev(([m, n]) => window.p4.graph.createWay({}, [m, n].map(i => window.p4.graph.nodes.get(i)), window.p4.undo.addAction).id, [a, b]);
    await select(['way', way]);
    await clickText('#sidebar button', 'unknown');
    check('the feature menu does not open when no feature is for lines', await ev(() => document.querySelectorAll('.fm-menu').length) === 0);
    await features(`<mapFeatures><feature name="Stop"><tag k="s" v="1"/><input type="route" name="Plain"><match k="p" v="1"/></input>
      <input type="route" name="Text"><match k="t" v="1"/><icon>Line \${ref}</icon></input></feature></mapFeatures>`);
    const stop = await node({ s: '1' });
    await relation({ p: '1', type: 'route', ref: '5' }, [['node', stop, '']]);
    await relation({ t: '1', ref: '6' }, [['node', stop, '']]);
    await select(['node', stop]);
    const plain = await ev(() => [...document.querySelectorAll('.ed-route-name')].map(e => `${e.textContent} ${e.querySelectorAll('img').length}`).join());
    check('a route in a list without an icon shows its description, and one without a picture its text', plain === 'route 5 0,Line 6 0', plain);
    await u.close();
  }
  {
    const { p: v } = await open('?bg=none&zoom=14&lat=31.7770&lon=35.2165', saveApi);
    const ev = (f, ...args) => v.evaluate(f, ...args);
    const text = () => ev(() => [...document.querySelectorAll('dialog[open]')].map(d => d.textContent).join(' | '));
    const until = async (test, ms = 10000) => {
      for (let t = 0; t < ms && !(await test()); t += 50) await new Promise(r => setTimeout(r, 50));
      return test();
    };
    const asked = t => until(async () => (await text()).includes(t));
    const saved = () => until(async () => await v.$eval('#status', el => el.textContent) === 'Changes successfully saved');
    const click = label => ev(l => [...document.querySelectorAll('dialog[open] button')].findLast(b => b.textContent === l).click(), label);
    const calls = path => osm.calls.filter(c => c.path.endsWith(path));
    let lon = 35.2165;
    const create = (tags, lat = 31.777) => ev(([t, la, lo]) => window.p4.graph.createNode(t, la, lo, window.p4.undo.addAction).id, [tags, lat, lon += 1e-5]);
    const save = async () => { await ev(() => { document.getElementById('status').textContent = ''; }); await v.click('#save'); };
    await ev(() => localStorage.setItem('potlatch4.token.live', 'tok'));
    const before = osm.calls.length;
    await v.keyboard.press('c');
    await new Promise(r => setTimeout(r, 100));
    check('C without an open changeset closes nothing', osm.calls.length === before);
    const first = await create({ shop: 'a' });
    await save();
    await asked('Save Changes');
    await ev(() => window.p4.saveManager.save());
    check('the Save button opens the Save dialog, once', await ev(() => document.querySelectorAll('dialog[open]').length) === 1);
    await v.type('dialog .sd-comment', 'x');
    await v.keyboard.press('Backspace');
    osm.uploads.push({ status: 409, body: 'The changeset 1 was closed at 2026-12-24 10:00:00 UTC' });
    await click('Save >');
    await asked('no longer valid');
    await click('Yes');
    await until(async () => (await text()).includes('Please enter a description'));
    const noComment = await v.$eval('dialog .sd-comment', el => el.value);
    check('a comment that was emptied is not a tag of the changeset, and is empty again when its changeset has closed', noComment === '' && !calls('changeset/create').at(-1).body.includes('comment'), calls('changeset/create').at(-1).body);
    await click('Save >');
    await saved();
    /** Save with the "Close changeset" box ticked, and return how many changesets that closed. */
    const saveAndClose = async () => {
      await create({ shop: 'b' });
      const closes = calls('/close').length;
      await save();
      await asked('Save Changes');
      const ticked = await v.$eval('dialog label input[type=checkbox]', el => el.checked);
      if (!ticked) await v.click('dialog label input[type=checkbox]');
      await click('Save >');
      await saved();
      return calls('/close').length - closes;
    };
    const closesBefore = calls('/close').length;
    await v.keyboard.press('c');
    await until(() => calls('/close').length > closesBefore);
    const closedOnce = await saveAndClose();
    osm.closeFails = true;
    const closeTried = await saveAndClose();
    osm.closeFails = false;
    check('"Close changeset" closes the changeset after the save, which succeeds also when the closing fails', closedOnce === 1 && await v.$eval('#status', el => el.textContent) === 'Changes successfully saved'
      && await ev(() => window.p4.uploader.changeset) === null, `${closedOnce} ${closeTried}`);
    await create({ shop: 'c' });
    await save();
    await asked('Save Changes');
    await v.click('dialog label input[type=checkbox]');
    await click('Save >');
    await saved();
    const savedId = 5000 - first;
    await ev(id => window.p4.graph.nodes.get(id).remove(window.p4.undo.addAction), savedId);
    osm.uploads.push({ status: 410, body: `The node with the id ${savedId} has already been deleted` });
    await save();
    await asked('already been deleted');
    await click('Yes');
    await saved();
    check('Yes to an object that both deleted forgets it and saves', !(await ev(id => window.p4.graph.nodes.has(id), savedId)));
    const relation = await ev(() => window.p4.graph.createRelation({ type: 'site' }, [{ type: 'node', ref: 77, role: '' }], window.p4.undo.addAction).id);
    const center = () => ev(() => window.p4.view.map.getCenter().toArray().join());
    const start = await center();
    /** Save and answer the problem with the relation with `answer`; returns what is then selected. */
    const problem = async answer => {
      osm.uploads.push({ status: 412, body: `Precondition failed: Relation ${relation} requires the nodes with id in 77, which either do not exist, or are not visible.` });
      await ev(() => window.p4.controller.select([]));
      await save();
      await asked('There is a problem with your changes');
      await click(answer);
      await asked('Failure when uploading data');
      await click('Close');
      return ev(() => window.p4.controller.state.selection.map(e => e.id).join());
    };
    const shownProblems = [await problem('×'), await problem('OK')];
    check('OK to a problem with an object selects it, without moving the map to one that has no nodes here, and closing the question does not', shownProblems.join('|') === `|${relation}` && await center() === start, shownProblems.join('|'));
    await create({ shop: 'd' }, 28);
    await save();
    await asked('a long way away');
    await click('×');
    await until(async () => await text() === '');
    check('closing the question about a far-away edit ends the save', await until(() => ev(() => !window.p4.saveManager.busy)) && await text() === '');
    await ev(() => localStorage.clear());
    await v.close();
  }
  {
    const { p: v } = await open('?bg=none&zoom=18&lat=31.7770&lon=35.2165', saveApi);
    const ev = (f, ...args) => v.evaluate(f, ...args);
    const text = () => ev(() => [...document.querySelectorAll('dialog[open]')].map(d => d.textContent).join(' | '));
    const click = label => ev(l => [...document.querySelectorAll('dialog[open] button, dialog[open] li a')].find(b => b.textContent === l).click(), label);
    const asked = async t => {
      for (let i = 0; i < 100 && !(await text()).includes(t); i++) await new Promise(r => setTimeout(r, 50));
      return text();
    };
    await ev(() => localStorage.setItem('potlatch4.token.live', 'tok'));
    const before = osm.calls.length;
    const [a, b, c, way, at] = await ev(() => {
      const { graph, undo, view } = window.p4;
      const action = undo.addAction;
      const nodes = [35.2163, 35.2165, 35.2165, 35.2167].map(lon => graph.createNode({}, 31.7771, lon, action));
      const way = graph.createWay({ name: 'Twin' }, nodes.slice(0, 2), action);
      graph.createWay({ highway: 'path' }, nodes.slice(2), action);
      const rect = view.map.getCanvas().getBoundingClientRect();
      const p = view.toPoint(31.7771, 35.2165);
      return [nodes[0].id, nodes[1].id, nodes[2].id, way.id, { x: p.x + rect.x, y: p.y + rect.y }];
    });
    await new Promise(r => setTimeout(r, 200));
    const pale = () => ev(() => {
      const { renderer, view } = window.p4;
      const canvas = Object.assign(document.createElement('canvas'), { width: 1280, height: 800 });
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      renderer.draw(ctx, view.view());
      const p = view.toPoint(31.7771, 35.2165);
      const d = ctx.getImageData(Math.round(p.x) - 8, Math.round(p.y) - 8, 16, 16).data;
      let red = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 0 && d[i] > d[i + 1] * 1.5 && d[i] > d[i + 2] * 1.5) red++;
      return red;
    });
    const marked = await pale();
    await v.mouse.click(at.x, at.y);
    const clicked = await ev(() => window.p4.controller.state.selection.map(e => e.type).join());
    check('nodes at the same place are marked in red, and a click on them selects their way', marked > 20 && clicked === 'way', `${marked} ${clicked}`);
    await v.click('#save');
    const listed = await asked('Check your changes');
    await click('Cancel');
    check('Save lists nodes at the same place, and Cancel sends nothing', listed.includes(`Nodes ${b}, ${c} are at the same place`) && listed.includes('Save anyway') && await text() === '' && osm.calls.length === before, listed);
    await v.click('#save');
    await asked('Check your changes');
    await click(`Nodes ${b}, ${c} are at the same place`);
    const chosen = await asked('').then(() => new Promise(r => setTimeout(r, 200))).then(() => ev(() => window.p4.controller.state.selection.map(e => e.id).join()));
    await v.keyboard.press('j');
    await new Promise(r => setTimeout(r, 200));
    const joined = await ev(([x, y]) => [window.p4.graph.nodes.get(x).numParentWays, window.p4.graph.nodes.get(y).deleted], [b, c]);
    await ev(() => window.p4.controller.select([]));
    check('a click on nodes at the same place selects the older one, and J joins them, which removes the mark', chosen === String(b) && joined.join() === '2,true' && await pale() < 10, `${chosen} ${joined} ${await pale()}`);
    await ev(([w, n]) => window.p4.graph.ways.get(w).removeNode(window.p4.graph.nodes.get(n), window.p4.undo.addAction), [way, b]);
    await v.click('#save');
    const few = await asked('Check your changes');
    await click('Save anyway');
    const went = await asked('Save Changes');
    check('a way with one node is listed, and "Save anyway" goes on to the Save dialog', few.includes(`Twin (way ${way}) has fewer than 2 different nodes`) && went.includes('Save Changes') && !went.includes('Check your changes'), few);
    await click('Cancel');
    await ev(([w, n]) => {
      const { graph, undo } = window.p4;
      const nodes = Array.from({ length: 2000 }, (_, i) => graph.createNode({}, 31.778, 35.216 + i * 1e-6, undo.addAction));
      graph.ways.get(w).nodes = [graph.nodes.get(n), ...nodes];
    }, [way, a]);
    await v.click('#save');
    const many = await asked('Check your changes');
    await click(`Twin (way ${way}) has 2001 nodes, and the server accepts up to 2000`);
    await new Promise(r => setTimeout(r, 200));
    check('a way with more than 2,000 nodes cannot be saved, and a click on it selects it', many.includes('cannot be saved yet') && !many.includes('Save anyway') && osm.calls.length === before
      && await ev(() => window.p4.controller.state.selection.map(e => e.id).join()) === String(way), many);
    await ev(() => localStorage.clear());
    await v.close();
  }
  {
    const { p: w, requests: wRequests } = await open('?bg=nonsense&zoom=16&lat=31.6121&lon=35.5649&select=way/999');
    const ev = (f, ...args) => w.evaluate(f, ...args);
    const selected = () => ev(() => window.p4.controller.state.selection.map(e => `${e.type}${e.id}`).join());
    check('a background and an object in the address that are not known show none', await w.$eval('#background', el => el.value) === 'none' && await selected() === '');
    const lakeLoads = () => wRequests.filter(r => r.startsWith('relation/9351124')).length;
    const lakeWays = () => ev(() => window.p4.graph.relations.get(9351124).members.filter(m => window.p4.graph.ways.has(m.ref)).length);
    const jump = async (lat, lon) => {
      await ev(([la, lo]) => window.p4.view.map.jumpTo({ center: [lo, la] }), [lat, lon]);
      await settle(w);
    };
    const whole = await lakeWays();
    await ev(() => {
      const elements = [{ type: 'node', id: 9e9, lat: 10, lon: 10, version: 1 }];
      for (let i = 0; i < 3001; i++) elements.push({ type: 'way', id: 9e9 + i, version: 1, nodes: [9e9] });
      window.p4.graph.loadJSON({ elements });
    });
    await jump(31.777, 35.2165);
    const left = await lakeWays();
    await jump(31.6121, 35.5649);
    check('a lake that was forgotten far from it is downloaded whole again on coming back', whole > 10 && left < whole && await lakeWays() === whole && lakeLoads() === 2, `${whole} ${left} ${await lakeWays()} ${lakeLoads()}`);
    /** Change the address after the # and wait for the page to follow it. */
    const hash = async h => {
      await ev(x => { location.hash = x; }, h);
      await settle(w);
    };
    const inner = await ev(() => {
      const { graph } = window.p4;
      const [way] = graph.ways.values();
      graph.loadJSON({ elements: [{ type: 'relation', id: 5, members: [{ type: 'relation', ref: 9351124, role: '' }, { type: 'node', ref: 6, role: '' }, { type: 'way', ref: way.id, role: '' }] }] });
      return way.nodes.map(n => [n.lon, n.lat]);
    });
    await hash('#background=osm&id=r5');
    const fitted = await ev(() => [window.p4.view.bounds(), document.getElementById('background').value]);
    const b = fitted[0];
    check('an address with an object but no view goes to the nodes that are known of it', await selected() === 'relation5' && fitted[1] === 'osm' && inner.every(([lon, lat]) => lon >= b.west && lon <= b.east && lat >= b.south && lat <= b.north), JSON.stringify(fitted));
    await hash('#background=none&id=r5');
    const kept = await selected();
    const at = await ev(() => window.p4.view.map.getCenter().toArray().join());
    await hash('#id=n4242');
    check('an object in a changed address that cannot be downloaded selects nothing, and leaves the map', kept === 'relation5' && await selected() === '' && await ev(() => window.p4.view.map.getCenter().toArray().join()) === at, `${kept}; ${await selected()}`);
    await hash('#map=16/31.6121/35.5649');
    await w.click('#background-options');
    await w.click('#dim');
    const dimmed = await ev(() => window.p4.view.map.getCanvas().style.opacity);
    await w.click('#dim');
    await w.click('#background-options');
    check('Dim dims the background, and shows it again', dimmed === '0.5' && await ev(() => window.p4.view.map.getCanvas().style.opacity) === '', dimmed);
    const fullscreen = [];
    for (let i = 0; i < 2; i++) {
      await w.click('#fullscreen');
      await new Promise(r => setTimeout(r, 500));
      fullscreen.push(await ev(() => !!document.fullscreenElement));
    }
    check('Full screen shows the page on the full screen, and in its window again', fullscreen.join() === 'true,false', fullscreen.join());
    await w.select('#background', 'EsriWorldImagery');
    await ev(() => window.p4.controller.select([window.p4.graph.createNode({}, 31.6121, 35.5649, window.p4.undo.addAction)]));
    await ev(() => document.activeElement?.blur?.());
    await w.keyboard.press('b');
    check('B sets source to the imagery index\'s id of the background', await ev(() => window.p4.controller.state.selection[0].tags.source) === 'EsriWorldImagery');
    await ev(() => localStorage.setItem('potlatch4.apikeys', '{"mapbox_apikey":"pk.one"}'));
    const mapBoxW = await (await w.$('#map')).boundingBox();
    const middle = { x: mapBoxW.x + mapBoxW.width / 2, y: mapBoxW.y + mapBoxW.height / 2 };
    const states = [await ev(() => window.p4.controller.state.selection.length)];
    await w.mouse.click(middle.x + 200, middle.y, { button: 'right' });
    states.push(await ev(() => window.p4.controller.state.selection.length));
    const from = await ev(() => window.p4.view.map.getCenter().lat);
    await w.mouse.move(middle.x + 200, middle.y);
    await w.mouse.down();
    await w.mouse.move(middle.x + 200, middle.y + 60, { steps: 4 });
    await w.mouse.up();
    await settle(w);
    check('the right button selects and draws nothing, and dragging down pans the map up', states.join() === '1,1' && await ev(() => window.p4.view.map.getCenter().lat) > from && await ev(() => window.p4.controller.state.selection.length) === 1, states.join());
    await w.close();
    const { p: k } = await open('?bg=Mapbox&zoom=16&lat=31.6121&lon=35.5649');
    await k.click('#options');
    await k.click('#mapbox-key', { count: 3 });
    await k.keyboard.type('pk.two');
    await k.keyboard.press('Tab');
    await settle(k);
    const keyed = await k.evaluate(() => window.p4.view.map.getStyle().sources.imagery?.tiles[0] ?? '');
    check('changing the key of the background shown reloads it with the new key', keyed.includes('pk.two'), keyed.replace(/^[^?]+/, ''));
    await k.evaluate(() => localStorage.clear());
    await k.close();
    const { p: none } = await open('?bg=none&id=w999&zoom=18');
    check('an object in the address that is not there leaves nothing selected', await none.evaluate(() => window.p4.controller.state.selection.length) === 0);
    await none.close();
    let answerMap = () => {};
    const held = new Promise(resolve => { answerMap = resolve; });
    const hp2 = await browser.newPage();
    const heldRequests = await mockApi(hp2, async (request, url) => { if (url.pathname.endsWith('/map.json')) await held; });
    await hp2.goto('http://localhost:1422/?bg=none&zoom=16&lat=31.6121&lon=35.5649');
    await hp2.waitForFunction(() => document.getElementById('status').textContent === 'Downloading...');
    await hp2.evaluate(() => window.p4.view.map.jumpTo({ zoom: 0 }));
    const world = await hp2.evaluate(() => { const b = window.p4.view.bounds(); return b.east - b.west; });
    answerMap();
    await hp2.evaluate(() => window.p4.ready());
    await settle(hp2);
    check('zooming out to the whole world during a download still completes the lake that came with it', world >= 360 && heldRequests.some(r => r.startsWith('relation/9351124')), `${world} ${heldRequests.map(r => r.split('?')[0]).join()}`);
    await hp2.close();
    const big = await browser.newPage();
    await big.setViewport({ width: 20480, height: 11520, deviceScaleFactor: 0.25 });
    const bigRequests = await mockApi(big);
    await big.goto('http://localhost:1422/?bg=none&zoom=15&lat=0&lon=0');
    const tooLarge = await big.waitForFunction(() => document.getElementById('status').textContent === 'Area too large to load', { timeout: 20000 }).then(() => true, () => false);
    check('a view larger than the API allows at once, as on a large screen with the browser zoomed out, says so and downloads nothing', tooLarge && !bigRequests.some(r => r.startsWith('map.json')), await big.$eval('#status', el => el.textContent));
    await big.close();
    process.env.VITE_MAPBOX_TOKEN = 'pk.built-in';
    const keyServer = await createServer({ server: { port: 1424, strictPort: true }, logLevel: 'warn' });
    await keyServer.listen();
    const kp = await browser.newPage();
    await mockApi(kp);
    await kp.goto('http://localhost:1424/?bg=none&zoom=14');
    await kp.waitForFunction(() => window.p4);
    await kp.evaluate(() => window.p4.ready());
    const builtInKey = await kp.evaluate(() => { const i = document.getElementById('mapbox-key'); return [i.value, i.placeholder, [...document.getElementById('background').options].some(o => o.value === 'Mapbox')]; });
    check('a build with a Mapbox key offers Mapbox and says so, without showing the key', builtInKey.join() === ',Built-in key,true', builtInKey.join());
    await kp.close();
    await keyServer.close();
    delete process.env.VITE_MAPBOX_TOKEN;
  }
  {
    // The route editor.
    const { p: r } = await open('?fixture=test/fixtures/jerusalem.json&bg=none&zoom=18&lat=31.7770&lon=35.2165');
    const street = 810509487;
    const ev = (f, ...args) => r.evaluate(f, ...args);
    const tick = () => new Promise(res => setTimeout(res, 100));
    const tab = async name => {
      await ev(n => [...document.querySelectorAll('#sidebar .ed-tab')].find(b => b.textContent === n).click(), name);
      await tick();
    };
    /** The routes listed under a heading: text, direction and its choices. */
    const routes = heading => ev(h => [...[...document.querySelectorAll('#sidebar .ed-routes')].find(l => l.querySelector('.ed-heading').textContent === h).querySelectorAll('.ed-route')]
      .map(e => ({ text: e.querySelector('button').innerText.trim(), role: e.querySelector('select').value, roles: [...e.querySelectorAll('option')].map(o => o.text).join(' ') })), heading);
    /** Click a link in the list under a heading. */
    const add = async heading => {
      await ev(h => [...document.querySelectorAll('#sidebar .ed-routes')].find(l => l.querySelector('.ed-heading').textContent === h).querySelector('a').click(), heading);
      await tick();
    };
    const members = id => ev(([i, w]) => window.p4.graph.relations.get(i).members.map((m, n) => (m.ref === w ? `${n}:${m.role}` : '')).filter(Boolean).join(), [id, street]);
    const undos = () => ev(() => window.p4.undo.undoActions.length);
    const press = async (k, shift = false) => {
      await ev(() => document.activeElement.blur());
      if (shift) await r.keyboard.down('Shift');
      await r.keyboard.press(k);
      if (shift) await r.keyboard.up('Shift');
      await tick();
    };
    await ev(w => window.p4.controller.select([window.p4.graph.ways.get(w)]), street);
    await press('t');
    const basic = await routes('Bus Route');
    await tab('Transport');
    const buses = await routes('Bus Route');
    const refs = buses.map(b => parseInt(b.text.replace(/\D+/, ''), 10));
    await ev(() => window.p4.ready());
    const drawn = await ev(() => [...document.querySelectorAll('.ed-route img')].every(i => i.complete && i.naturalWidth > 0));
    check('a street lists its bus routes on the Transport and Basic pages, by number, with icon and direction', buses.length === 15 && JSON.stringify(basic) === JSON.stringify(buses) && drawn
      && refs.join() === [...refs].sort((a, b) => a - b).join() && buses.every(b => b.role === '' && b.roles === '>> << <>'), JSON.stringify(buses));

    const id = 12458892;
    const place = Number((await members(id)).split(':')[0]);
    const selector = `#sidebar select[data-key="Bus Route/${id}/${place}"]`;
    await r.focus(selector);
    await r.select(selector, 'forward');
    await tick();
    const forward = await members(id);
    const focused = await ev(s => document.activeElement === document.querySelector(s), selector);
    const reordered = (await routes('Bus Route')).map(b => b.text).join() !== buses.map(b => b.text).join();
    const roleSteps = [];
    for (const k of ['z', 'Z', 'z', 'Z', 'z']) {
      await press(k, k === 'Z');
      roleSteps.push(await members(id));
    }
    check('choosing a direction sets the role in place, in one undo step, and keeps the order of the list and the focus', forward === `${place}:forward` && focused && !reordered
      && roleSteps.join() === [`${place}:`, forward, `${place}:`, forward, `${place}:`].join() && await undos() === 0, JSON.stringify([forward, focused, reordered, roleSteps]));

    const twice = await ev(w => window.p4.graph.createRelation({ type: 'route', route: 'bus', ref: '1', operator: 'A & <b>' },
      [{ type: 'way', ref: w, role: 'link' }, { type: 'way', ref: 810509487 + 1, role: '' }, { type: 'way', ref: w, role: 'backward' }], window.p4.undo.addAction).id, street);
    await tick();
    const [first, second] = await routes('Bus Route');
    check('a street that is twice in a route is listed twice, and a role that is not a direction shows as it is, unlike Potlatch 3', first.text === 'A & <b> 1' && first.role === 'link' && first.roles === '>> << <> link'
      && second.text === first.text && second.role === 'backward' && second.roles === '>> << <>', JSON.stringify([first, second]));
    await ev(() => {
      const del = document.querySelector('#sidebar .ed-route .tv-delete');
      del.click();
      del.click();
    });
    await tick();
    const left = await members(twice);
    await press('z');
    const back = await members(twice);
    check('removing the street from one place in a route, also with a second click before the list is redrawn, leaves the other, unlike Potlatch 3, in one undo step', left === '1:backward' && back === '0:link,2:backward', `${left} ${back}`);

    await ev(() => document.querySelector('#sidebar .ed-route-name').click());
    await tick();
    const opened = await ev(() => document.querySelector('dialog .tv-id').textContent);
    await r.click('dialog .tv-close');
    check('a click on a route opens it', opened.startsWith(`Relation: ${twice}`), opened);

    await add('Bus Route');
    const offered = await ev(() => [...document.querySelectorAll('dialog .tv-list option')].map(o => window.p4.graph.relations.get(Number(o.value)).tags));
    const free = await ev(w => {
      const o = [...document.querySelectorAll('dialog .tv-list option')].find(e => !window.p4.graph.relations.get(Number(e.value)).members.some(m => m.ref === w));
      return Number(o.value);
    }, street);
    await r.select('dialog .tv-list', String(free));
    await ev(() => [...document.querySelectorAll('dialog button')].find(b => b.textContent === 'Select').click());
    await tick();
    const added = await members(free);
    check('"Add to a route" offers only routes of its kind, and adds the street to the one picked', offered.length === 27 && offered.every(t => t.type === 'route' && t.route === 'bus') && /^\d+:$/.test(added)
      && (await routes('Bus Route')).length === 18, `${offered.length} ${added} ${(await routes('Bus Route')).length}`);

    await tab('Walk');
    const walks = await routes('Regional Walking Route');
    await add('Regional Walking Route');
    const none = await ev(() => document.querySelector('dialog p').textContent);
    await ev(() => [...document.querySelectorAll('dialog button')].find(b => b.textContent === 'New Relation...').click());
    await tick();
    const made = await ev(() => {
      const rel = window.p4.graph.relations.get(Math.min(...window.p4.graph.relations.keys()));
      return JSON.stringify([rel.tags, rel.members]);
    });
    await r.click('dialog .tv-close');
    const shown = await ev(() => { const e = document.querySelector('.ed-route'); return `${e.style.background} ${e.style.color}`; });
    check('a new route from the list has its tags and the street, and shows in the list in its colours', walks.length === 0 && none === 'No relations available' && (await routes('Regional Walking Route')).length === 1 && shown === 'cyan white'
      && made === JSON.stringify([{ type: 'route', route: 'hiking', network: 'rwn' }, [{ type: 'way', ref: street, role: '' }]]), `${none} ${made} ${shown}`);
    await tab('Transport');
    await r.screenshot({ path: 'screenshots/e2e-routes.png' });
    await r.close();
  }
  {
    // The turn restriction editor.
    const { p: q } = await open('?fixture=test/fixtures/jerusalem.json&bg=none&zoom=19&lat=31.7770563&lon=35.2158213');
    const [junction, west, middle, east] = [30054891, 810509449, 1454231017, 1454231018];
    const ev = (f, ...args) => q.evaluate(f, ...args);
    const tick = () => new Promise(res => setTimeout(res, 100));
    /** The turn restrictions listed: sign, from, to and links. */
    const turns = () => ev(() => [...document.querySelectorAll('#sidebar .ed-turn')].map(t => {
      const sign = t.querySelector('.ed-item');
      const [from, to] = [...t.querySelectorAll('select')].map(s => s.value || s.selectedOptions[0].text);
      return [sign.querySelector('img')?.alt ?? sign.textContent, from, to, [...t.querySelectorAll('.ed-turn-links a')].map(a => a.textContent).join(' ')].join('|');
    }));
    const click = async (n, text) => {
      await ev(([i, t]) => [...[...document.querySelectorAll('#sidebar .ed-turn')].at(i).querySelectorAll('a')].find(a => a.textContent === t).click(), [n, text]);
      await tick();
    };
    /** Choose the sign with this name, or a way in the from (0) or to (1) list, in the nth turn restriction. */
    const choose = async (n, what, value) => {
      if (what === 'sign') {
        await ev(i => [...document.querySelectorAll('#sidebar .ed-turn')].at(i).querySelector('.ed-dropdown').click(), n);
        await ev(name => [...document.querySelectorAll('.ed-list .ed-option')].find(o => o.title === name).click(), value);
      } else {
        const list = await q.evaluateHandle(([i, w]) => [...document.querySelectorAll('#sidebar .ed-turn')].at(i).querySelectorAll('select')[w], [n, what]);
        await list.asElement().select(String(value));
      }
      await tick();
    };
    const press = async (k, shift = false) => {
      await ev(() => document.activeElement.blur());
      if (shift) await q.keyboard.down('Shift');
      await q.keyboard.press(k);
      if (shift) await q.keyboard.up('Shift');
      await tick();
    };
    const members = id => ev(i => window.p4.graph.relations.get(i).members.map(m => `${m.role}:${m.ref}`).join(), id);
    const undos = () => ev(() => window.p4.undo.undoActions.length);
    const highlit = () => ev(() => { const s = window.p4.renderer.selection; return `${(s.restrictFrom ?? []).map(w => w.id)}/${(s.restrictTo ?? []).map(w => w.id)}`; });
    const select = async (type, id) => {
      await ev(([t, i]) => window.p4.controller.select([window.p4.graph.entity(t, i)]), [type, id]);
      await tick();
    };
    const tab = async name => {
      await ev(n => [...document.querySelectorAll('#sidebar .ed-tab')].find(b => b.textContent === n).click(), name);
      await tick();
    };
    await select('node', junction);
    await press('t');
    const basic = await turns();
    await tab('Restrictions');
    const listed = await turns();
    const offered = await ev(() => [...document.querySelector('.ed-turn select').options].map(o => o.text).join('; '));
    const links = 'Show Advanced... Delete';
    check('a junction lists its turn restrictions on the Restrictions and Basic pages, with the ways that end there, as in Potlatch 3', listed.join() === [`No U turns|${middle}|${west}|${links}`, `No U turns|${east}|${east}|${links}`].join()
      && basic.join() === listed.join() && offered === [west, middle, east].map(w => `הקרן הקיימת לישראל (way ${w})`).join('; '), `${listed.join()} ${offered}`);

    const [first, second] = [19892366, 19892367];
    await choose(1, 1, west);
    const changed = await members(second);
    await choose(1, 'sign', 'Left turn only');
    const sign = await ev(i => window.p4.graph.relations.get(i).tags.restriction, second);
    const steps = await undos();
    await press('z');
    await press('z');
    check('choosing the to way of a U-turn restriction keeps its from way, unlike Potlatch 3; it and choosing a sign are one undo step each', changed === `from:${east},via:${junction},to:${west}` && sign === 'only_left_turn' && steps === 2
      && await members(second) === `from:${east},via:${junction},to:${east}` && (await turns()).join() === listed.join(), `${changed} ${sign} ${steps} ${await members(second)}`);

    await click(0, 'Show');
    const one = await highlit();
    await click(1, 'Show');
    const two = await highlit();
    const labels = await ev(() => [...document.querySelectorAll('.ed-turn.shown label span')].slice(0, 2).map(s => getComputedStyle(s).color).join(' '));
    await click(0, 'Hide');
    const hidden = await highlit();
    await choose(1, 1, west);
    const moved = await highlit();
    await press('z');
    const back = await highlit();
    await tab('Basic');
    const other = await highlit();
    await tab('Details');
    const away = await highlit();
    await tab('Restrictions');
    const again = await highlit();
    await select('way', west);
    const gone = await highlit();
    check('Show shows the from way in red and the to way in blue, and follows changes, until Hide, another page or another object, unlike Potlatch 3', one === `${middle}/${west}` && two === `${middle},${east}/${west},${east}` && labels === 'rgb(255, 0, 0) rgb(0, 0, 255)'
      && hidden === `${east}/${east}` && moved === `${east}/${west}` && back === hidden && other === hidden && away === '/' && again === hidden && gone === '/', [one, two, labels, hidden, moved, back, other, away, again, gone].join(' '));

    await select('node', junction);
    await tab('Restrictions');
    await click(0, 'Advanced...');
    const opened = await ev(() => document.querySelector('dialog .tv-id').textContent);
    await q.click('dialog .tv-close');
    await click(0, 'Delete');
    const deleted = `${await ev(i => window.p4.graph.relations.get(i).deleted, first)} ${(await turns()).length} ${await undos()}`;
    await press('z');
    check('Advanced... opens a turn restriction, and Delete deletes it in one undo step', opened.startsWith(`Relation: ${first}`) && deleted === 'true 1 1' && (await turns()).join() === listed.join(), `${opened} ${deleted}`);

    const add = async () => {
      await ev(() => [...document.querySelectorAll('.ed-routes > a')].find(a => a.textContent === 'Add new turn restriction').click());
      await tick();
    };
    await add();
    await add();
    const empty = (await turns()).at(-1);
    const rows = (await turns()).length;
    await click(-1, 'Cancel');
    const cancelled = (await turns()).length;
    await add();
    await click(-1, 'Show');
    await choose(-1, 0, middle);
    const half = await highlit();
    await choose(-1, 1, east);
    const unfinished = `${(await turns()).at(-1)} ${await undos()}`;
    await choose(-1, 'sign', 'Straight on only');
    const made = await ev(() => { const r = window.p4.graph.relations.get(Math.min(...window.p4.graph.relations.keys())); return JSON.stringify([r.id, r.tags, r.members.map(m => `${m.type} ${m.ref} ${m.role}`)]); });
    const madeId = JSON.parse(made)[0];
    check('a new turn restriction is made in one undo step once its sign and ways are chosen, unlike Potlatch 3, and Cancel drops it', empty === 'Unset|||Show Cancel' && rows === 3 && cancelled === 2 && half === `${middle}/` && unfinished === `Unset|${middle}|${east}|Hide Cancel 0`
      && made === JSON.stringify([madeId, { type: 'restriction', restriction: 'only_straight_on' }, [`way ${middle} from`, `node ${junction} via`, `way ${east} to`]]) && await undos() === 1
      && await highlit() === `${middle}/${east}` && (await turns()).some(t => t === `Straight on only|${middle}|${east}|Hide Advanced... Delete`), `${empty} ${rows} ${cancelled} ${half} ${unfinished} ${made} ${await highlit()}`);
    const cycle = [];
    for (const k of ['z', 'Z', 'z', 'Z', 'z']) {
      await press(k, k === 'Z');
      cycle.push(`${await ev(i => window.p4.graph.relations.get(i).deleted, madeId)} ${(await turns()).length} ${await highlit()}`);
    }
    check('Z takes it away and Shift+Z brings it back, on the map too', cycle.join() === ['true 2 /', `false 3 ${middle}/${east}`, 'true 2 /', `false 3 ${middle}/${east}`, 'true 2 /'].join(), cycle.join());

    const odd = await ev(([n, w]) => window.p4.graph.createRelation({ type: 'restriction', restriction: 'no_entry' }, [{ type: 'way', ref: w, role: 'from' }, { type: 'way', ref: 999, role: 'from' }, { type: 'node', ref: n, role: 'via' }],
      window.p4.undo.addAction).id, [junction, middle]);
    await tick();
    const strange = (await turns()).find(t => t.startsWith('no_entry'));
    await choose(2, 1, west);
    await choose(2, 0, east);
    check('a sign and ways that are not in the lists show as they are, and stay until others are chosen', strange === `no_entry|הקרן הקיימת לישראל (way ${middle}), way 999||${links}` && await members(odd) === `from:${east},via:${junction},to:${west}`, `${strange} ${await members(odd)}`);
    await add();
    await choose(-1, 'sign', 'No left turn');
    await choose(-1, 1, west);
    await choose(-1, 0, middle);
    const last = (await turns()).at(-1);
    await choose(-1, 'sign', 'No right turn');
    check('a turn restriction made last is listed last, not shown on the map, and stays in its place when its sign changes', last === `No left turn|${middle}|${west}|${links}` && await highlit() === '/' && (await turns()).at(-1) === last.replace('left', 'right'), `${last} ${await highlit()} ${(await turns()).at(-1)}`);
    await click(0, 'Show');
    await q.screenshot({ path: 'screenshots/e2e-turns.png' });
    await q.close();
  }
  {
    // The point palette.
    const { p: d } = await open('?fixture=test/fixtures/jerusalem.json&bg=none&zoom=18&lat=31.7770&lon=35.2165');
    const ev = (f, ...args) => d.evaluate(f, ...args);
    const tick = () => new Promise(r => setTimeout(r, 100));
    /** The categories: name, points, points that show, and the button's text if it shows. */
    const categories = () => ev(() => [...document.querySelectorAll('.pp-category')].map(c => {
      const tiles = c.nextElementSibling;
      const bottom = tiles.getBoundingClientRect().bottom;
      const button = c.querySelector('button');
      return { name: c.querySelector('b').textContent, all: tiles.childElementCount, shown: [...tiles.children].filter(t => t.getBoundingClientRect().bottom <= bottom + 1).length, button: button.hidden ? '' : button.textContent };
    }));
    const listed = await categories();
    const broken = await ev(() => [...document.querySelectorAll('.pp-tile img')].filter(i => !i.complete || !i.naturalWidth).length);
    check('with nothing selected, the sidebar lists the points by category, two rows of each, as in Potlatch 3', listed.length === 15 && listed[0].name === 'Shopping:' && listed.reduce((s, c) => s + c.all, 0) === 139 && broken === 0
      && listed.every(c => c.shown === Math.min(c.all, 6) && c.button === (c.all > 6 ? 'Show all ▸' : '')), `${broken} ${JSON.stringify(listed)}`);
    const names = await ev(() => [...document.querySelectorAll('.pp-tile')].map(t => t.title));
    const airport = await ev(() => [...document.querySelectorAll('.pp-tile')].find(t => t.title === 'Airport').querySelector('img').getAttribute('src'));
    check('it leaves out points that belong on a way, and shows the icons meant for it', names.includes('Pub') && !names.includes('Mini Roundabout') && airport === 'features/pois/transport_airport.n.24.png', airport);
    const toggle = () => ev(() => document.querySelector('.pp-toggle').click());
    await toggle();
    const [expanded] = await categories();
    await toggle();
    const [collapsed] = await categories();
    check('"Show all" shows all the points of a category, and "Collapse" two rows again', expanded.shown === expanded.all && expanded.button === 'Collapse ▾' && collapsed.shown === 6 && collapsed.button === 'Show all ▸', JSON.stringify([expanded, collapsed]));
    await ev(() => { document.getElementById('sidebar').style.width = '900px'; });
    await tick();
    const wide = await categories();
    await ev(() => { document.getElementById('sidebar').style.width = ''; });
    await tick();
    check('in a wider sidebar more points fit, and a category that then shows them all has no button', wide.every(c => c.button === (c.all > 16 ? 'Show all ▸' : '')) && wide.some(c => c.all > 6 && c.button === ''), JSON.stringify(wide));

    const box = await (await d.$('#map')).boundingBox();
    /** Press the button on a point's tile and move to a position in the window. */
    const drag = async (name, x, y, button = 'left') => {
      const t = await (await d.evaluateHandle(n => { const t = [...document.querySelectorAll('.pp-tile')].find(e => e.title === n); t.scrollIntoView({ block: 'nearest' }); return t; }, name)).asElement().boundingBox();
      await d.mouse.move(t.x + 10, t.y + 10);
      await d.mouse.down({ button });
      await d.mouse.move(x, y, { steps: 3 });
    };
    /** Where the dragged icon is, if there is one, and how many objects there are to undo and in the map. */
    const now = () => ev(() => {
      const r = document.querySelector('.pp-dragged img')?.getBoundingClientRect();
      return { icon: r ? [r.x + r.width / 2, r.y + r.height / 2].join() : '', undo: window.p4.undo.undoActions.length, state: window.p4.controller.state.constructor.name };
    });
    const target = { x: box.x + 370, y: box.y + 480 };
    await drag('Pub', target.x, target.y);
    const dragging = await now();
    await d.mouse.up();
    await tick();
    const dropped = await ev(() => {
      const { controller, view } = window.p4;
      const [n] = controller.state.selection;
      const q = view.map.project([n.lon, n.lat]);
      return { tags: n.tags, x: Math.round(q.x), y: Math.round(q.y), id: n.id };
    });
    let after = await now();
    check('a point dragged onto the map follows the mouse, and becomes a selected POI with its tags where it is dropped, as in Potlatch 3', dragging.icon === `${target.x},${target.y}` && dragging.undo === 0 && JSON.stringify(dropped.tags) === '{"amenity":"pub"}'
      && dropped.x === 370 && dropped.y === 480 && after.icon === '' && after.state === 'SelectedPOINode', JSON.stringify({ dragging, dropped, after }));
    const undoRedo = [];
    for (const k of ['z', 'Z', 'z', 'Z', 'z']) {
      if (k === 'Z') await d.keyboard.down('Shift');
      await d.keyboard.press(k);
      if (k === 'Z') await d.keyboard.up('Shift');
      await tick();
      undoRedo.push(await ev(id => `${window.p4.graph.nodes.get(id).deleted} ${!!document.querySelector('.pp-panel')}`, dropped.id));
    }
    check('Z takes the point away in one step, back to the point palette, and Shift+Z brings it back', undoRedo.map(s => s.split(' ')[0]).join() === 'true,false,true,false,true' && undoRedo[0] === 'true true' && (await now()).undo === 0, undoRedo.join());

    const nothing = async () => { const s = await now(); return s.icon === '' && s.undo === 0 && s.state === 'NoSelection'; };
    const refused = [];
    await drag('Pub', box.x + 370, box.y - 10);
    await d.mouse.up();
    refused.push(await nothing());
    await ev(() => { document.getElementById('options-panel').hidden = false; });
    const options = await (await d.$('#options-panel')).boundingBox();
    await drag('Pub', options.x + 5, options.y + 5);
    await d.mouse.up();
    refused.push(await nothing());
    await ev(() => { document.getElementById('options-panel').hidden = true; });
    await drag('Pub', target.x, target.y, 'right');
    refused.push(await nothing());
    await d.mouse.up({ button: 'right' });
    await drag('Pub', target.x, target.y);
    await ev(() => window.dispatchEvent(new PointerEvent('pointercancel')));
    refused.push(await nothing());
    await d.mouse.up();
    refused.push(await nothing());
    await drag('Pub', target.x, target.y);
    await ev(() => window.dispatchEvent(new PointerEvent('pointermove', { buttons: 0 })));
    await d.mouse.up();
    refused.push(await nothing());
    await ev(() => window.p4.view.map.jumpTo({ zoom: 13 }));
    await drag('Pub', target.x, target.y);
    await d.mouse.up();
    refused.push(await nothing());
    check('a drop outside the map or on the options, with the right button, after a cancelled drag, or where Potlatch 3 allows no editing, below zoom 15, adds nothing', refused.every(Boolean), refused.join());

    const clicked = [];
    for (const zoom of [13, 14.9, 15]) {
      await ev(z => window.p4.view.map.jumpTo({ zoom: z - 1 }), zoom);
      await tick();
      const over = await ev(() => window.p4.renderer.hitTest(370, 480)?.id ?? 'empty');
      await d.mouse.click(target.x, target.y);
      await tick();
      const s = await now();
      clicked.push([zoom, over, s.state, s.undo].join(' '));
    }
    await d.keyboard.press('z');
    await tick();
    check('a click on empty map starts a way from zoom 15 only, as in Potlatch 3', clicked.join() === '13 empty NoSelection 0,14.9 empty NoSelection 0,15 empty DrawWay 1' && await nothing(), clicked.join());

    const scrolled = await ev(async () => {
      const { controller, graph } = window.p4;
      const panel = document.querySelector('.pp-panel');
      panel.scrollTop = 200;
      controller.select([[...graph.ways.values()][0]]);
      const selected = document.querySelectorAll('.pp-panel').length;
      controller.select([]);
      await new Promise(r => setTimeout(r, 100));
      return [selected, panel.isConnected, panel.scrollTop];
    });
    check('the palette gives way to a selected object, and comes back scrolled as it was', scrolled.join() === '0,true,200', scrolled.join());
    await d.close();
  }
  {
    const recorded = JSON.parse(readFileSync('test/fixtures/jerusalem.json', 'utf8')).elements;
    const wayId = 4719645;
    const nodeIds = recorded.find(e => e.type === 'way' && e.id === wayId).nodes;
    const extra = { type: 'node', id: 999000001, lat: 31.777, lon: 35.2153, version: 1 };
    const answers = { gone: [], racing: false, fail: false, old: false, history: false };
    const json = (body, status = 200) => ({ status, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(body) });
    const meta = (version, changeset, user) => ({ version, changeset, user, timestamp: `2026-0${version}-02T03:04:05Z` });
    const { p: o, requests: asked } = await open('?fixture=test/fixtures/jerusalem.json&bg=none&zoom=18&lat=31.7770&lon=35.2165', (_request, url) => {
      const path = url.pathname.replace('/api/0.6/', '');
      const many = /^(node|way|relation)s\.json$/.exec(path)?.[1];
      if (answers.fail && many) return json('Down', 500);
      if (many) {
        const list = url.searchParams.get(`${many}s`).split(',');
        return json({ elements: list.map(ref => {
          const [id, version] = ref.split('v').map(Number);
          const e = id === extra.id ? extra : recorded.find(r => r.type === many && r.id === id);
          const hidden = answers.gone.includes(id) || (answers.racing && many === 'node');
          if (!hidden && !answers.history) return { ...e, ...(id === wayId && { nodes: [...nodeIds, extra.id] }), version: answers.old ? 0 : e.version };
          return hidden ? { type: many, id, visible: false, ...meta(9, 9, 'c') } : { ...e, ...meta(version || (id === nodeIds[1] ? 2 : 1), version || id !== nodeIds[1] ? 1 : 2, 'b'), version: version || (id === nodeIds[1] ? 2 : 1) };
        }) });
      }
      if (path === `way/${wayId}/history.json`) {
        return json({ elements: [
          { type: 'way', id: wayId, nodes: nodeIds, tags: { highway: 'path' }, ...meta(1, 1, 'A & <b>') },
          { type: 'way', id: wayId, nodes: nodeIds, tags: { highway: 'residential' }, ...meta(3, 3, 'c') }
        ] });
      }
      if (path === 'changesets.json') return json({ changesets: [{ id: 1, tags: { comment: 'First <i>' } }, { id: 3, tags: { comment: 'Road' } }] });
      return undefined;
    });
    const ev = (f, ...args) => o.evaluate(f, ...args);
    const tick = () => new Promise(r => setTimeout(r, 100));
    const select = async (...list) => {
      await ev(l => {
        document.activeElement.blur();
        const { controller, graph } = window.p4;
        controller.select(l.map(([type, id]) => graph.entity(type, id)));
      }, list);
      await tick();
    };
    const status = () => o.$eval('#status', el => el.textContent);
    const press = async k => {
      await o.keyboard.press(k);
      await tick();
    };
    const dialog = () => ev(() => document.querySelector('dialog[open]')?.innerText ?? null);
    const answer = async label => {
      await ev(l => {
        if (l === 'Yes') document.getElementById('status').textContent = 'Downloading...';
        [...document.querySelectorAll('dialog[open] button')].find(x => x.textContent === l).click();
      }, label);
      await o.waitForFunction(() => document.getElementById('status').textContent !== 'Downloading...');
      await tick();
    };
    /** The way's tags, first node position and modification, and the name of the last action. */
    const now = () => ev(id => {
      const { graph, undo, controller } = window.p4;
      const w = graph.ways.get(id);
      return [w.tags.highway, w.nodes[0].lat, w.modified, undo.lastAction?.name ?? null, controller.state.constructor.name].join();
    }, wayId);
    const before = await now();
    await ev(id => {
      const { graph, undo } = window.p4;
      const w = graph.ways.get(id);
      w.setTag('highway', 'track', undo.addAction);
      w.nodes[0].setLatLon(w.nodes[0].lat + 0.0001, w.nodes[0].lon, undo.addAction);
    }, wayId);
    await select(['way', wayId]);
    const edited = await now();
    await press('Escape');
    const question = await dialog();
    const focused = await ev(() => document.activeElement.textContent);
    await press('Escape');
    const kept = [await dialog(), await now()];
    await press('Escape');
    await answer('Yes');
    const reverted = await now();
    await press('z');
    const back = await now();
    check('Esc asks before returning the selected way to the server\'s version, with Cancel as the default', question.includes('Are you sure?') && question.includes('Revert selected items to the last saved version, discarding your changes?')
      && focused === 'Cancel' && kept[0] === null && kept[1] === edited, JSON.stringify([question, focused, kept]));
    check('then the way and its nodes are as on the server, and one undo brings the changes back', reverted === before.replace(',,', ',Revert to server version,').replace('NoSelection', 'SelectedWay') && back === edited, JSON.stringify([before, edited, reverted, back]));
    const attempt = async (change, ...list) => {
      Object.assign(answers, { gone: [], racing: false, fail: false, old: false }, change);
      await select(...list);
      await press('Escape');
      await answer('Yes');
      return [await now(), await status()];
    };
    const outcomes = [
      await attempt({ fail: true }, ['way', wayId]),
      await attempt({ racing: true }, ['way', wayId]),
      await attempt({ old: true }, ['way', wayId]),
      await attempt({ gone: [wayId] }, ['way', wayId])
    ];
    const some = await attempt({ gone: [560665679] }, ['way', wayId], ['node', 560665679], ['node', 560675176]);
    check('a failed download, or an object deleted on the server, leaves the changes and says so', outcomes.every(r => r[0] === edited)
      && outcomes[0][1].startsWith('Couldn\'t revert: OSM API 500') && [1, 2].every(i => outcomes[i][1] === 'Couldn\'t revert: it was changed on the server at the same time') && outcomes[3][1] === 'Not reverted, since they were deleted on the server: 1', JSON.stringify(outcomes));
    check('the other selected objects are still returned', some[0] === reverted.replace('SelectedWay', 'SelectedMultiple') && some[1] === 'Not reverted, since they were deleted on the server: 1', JSON.stringify(some));

    Object.assign(answers, { gone: [], history: true });
    await select(['way', wayId]);
    await press('h');
    await o.waitForSelector('.hd-body tbody tr');
    const history = await ev(() => {
      const d = document.querySelector('dialog[open]');
      return { title: d.querySelector('.tv-title').innerText, rows: [...d.querySelectorAll('tbody tr')].map(tr => [...tr.cells].map(td => td.textContent)), links: [...d.querySelectorAll('a')].map(x => x.href) };
    });
    await o.screenshot({ path: 'screenshots/e2e-history.png' });
    await answer('Close');
    check('H shows the history of the way with the edits of its nodes, newest first', history.title.includes(`History for way ${wayId}`) && JSON.stringify(history.rows) === JSON.stringify([
      ['3.1', '2026-03-02 03:04:05', 'Changed highway=residential', 'c', 'Road'], ['1.2', '2026-02-02 03:04:05', '(Node edit)', 'b', ''], ['1.1', '2026-01-02 03:04:05', 'Created; highway=path', 'A & <b>', 'First <i>']
    ]) && await dialog() === null, JSON.stringify(history));
    check('with links to the users and the page of the way', history.links.join() === `https://www.openstreetmap.org/user/c,https://www.openstreetmap.org/user/b,https://www.openstreetmap.org/user/A%20%26%20%3Cb%3E,https://www.openstreetmap.org/way/${wayId}`, history.links.join());
    await select(['node', nodeIds[0]]);
    await o.click('#sidebar .tv-id a');
    await o.waitForFunction(() => document.querySelector('.hd-body')?.textContent.startsWith('Couldn\'t'));
    const failure = await dialog();
    await answer('Close');
    check('a click on the id shows it too, or why it could not be downloaded', failure.includes(`History for node ${nodeIds[0]}`) && failure.includes('Couldn\'t download the history: OSM API 404') && asked.includes(`node/${nodeIds[0]}/history.json`), failure);

    await o.click('#help');
    await o.waitForFunction(() => [...document.querySelectorAll('.hp-body img')].every(i => i.complete));
    const help = await ev(() => {
      const d = document.querySelector('dialog[open]');
      const body = d.querySelector('.hp-body');
      const links = [...d.querySelectorAll('.hp-links a')];
      const headings = [...body.querySelectorAll('h2')];
      links[4].click();
      return {
        links: links.map(a => a.textContent).join() === headings.map(h => h.textContent).join() && links.length > 5,
        scrolled: body.scrollTop > 0 && Math.abs(headings[4].getBoundingClientRect().top - body.getBoundingClientRect().top) < 20,
        focused: document.activeElement === body,
        broken: [...body.querySelectorAll('img')].filter(i => !i.naturalWidth).length
      };
    });
    await o.screenshot({ path: 'screenshots/e2e-help.png' });
    await press('Escape');
    check('Help lists its sections and goes to the one clicked, and Esc closes it', help.links && help.scrolled && help.focused && help.broken === 0 && await dialog() === null, JSON.stringify(help));

    await select(['way', wayId]);
    const map = await (await o.$('#map')).boundingBox();
    const canvas = () => ev(() => {
      const c = window.p4.view.dragCanvas;
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let red = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] > 200 && d[i + 1] < 80 && d[i + 2] < 80 && d[i + 3] > 100) red++;
      return red;
    });
    const unmeasured = await canvas();
    await press('e');
    const disabled = await ev(() => [...document.querySelectorAll('.tb-button')].every(x => x.disabled));
    await o.mouse.click(map.x + 200, map.y + 200);
    await o.mouse.move(map.x + 300, map.y + 200, { steps: 3 });
    await tick();
    const line = await canvas() - unmeasured;
    await o.mouse.click(map.x + 300, map.y + 200);
    await tick();
    const metres = await ev(() => {
      const { view } = window.p4;
      const [a, c] = [[200, 200], [300, 200]].map(q => view.map.unproject(q));
      return Math.abs(a.lng - c.lng) * Math.PI / 180 * 3958.75 * 1609 * Math.cos(a.lat * Math.PI / 180);
    });
    const measured = await status();
    check('E measures the distance between two clicks with a dashed red line, and the way stays selected', disabled && line > 20 && Math.abs(Number(/Distance ([\d.]+)m$/.exec(measured)?.[1]) - metres) < 0.2
      && (await now()).endsWith('SelectedWay') && await canvas() === unmeasured, `${measured}; ${metres}; ${line}; ${disabled}`);

    await press('e');
    await o.mouse.click(map.x + 200, map.y + 200);
    await o.mouse.move(map.x + 300, map.y + 200);
    await o.mouse.down();
    await press('Escape');
    await o.mouse.up();
    await tick();
    await press('e');
    await press('Escape');
    check('Esc stops measuring, and releasing the mouse button then is not a click', (await now()).endsWith('SelectedWay') && await status() === measured && await canvas() === unmeasured, `${await now()}; ${await status()}`);

    const position = () => o.$eval('#position', el => (el.checkVisibility() ? el.textContent : null));
    const hidden = await position();
    await o.click('#options');
    await o.click('#show-position');
    await o.click('#options');
    await o.mouse.move(map.x + 250, map.y + 250);
    await tick();
    const shown = await position();
    const place = await ev(() => {
      const { lng, lat } = window.p4.view.map.unproject([250, 250]);
      return `${lng.toFixed(5)}\n${lat.toFixed(5)}`;
    });
    const corner = await o.$eval('#position', el => [el.getBoundingClientRect().x, el.getBoundingClientRect().y]);
    const stored = await ev(() => localStorage.getItem('potlatch4.position'));
    await keepCoverage(o);
    await o.reload();
    await o.waitForFunction(() => window.p4);
    await ev(() => window.p4.ready());
    const again = await o.$eval('#show-position', el => el.checked) && await o.$eval('#position', el => el.checkVisibility());
    await ev(() => localStorage.removeItem('potlatch4.position'));
    check('Options shows the longitude and latitude of the mouse in the corner of the map, and remembers it', hidden === null && shown === place && corner.join() === `${map.x},${map.y}` && stored === 'true' && again, JSON.stringify([hidden, shown, place, stored, again]));
    await o.close();
  }
  {
    const tileRequests = [];
    const failing = { on: false };
    const { p: o } = await open('?fixture=test/fixtures/jerusalem.json&bg=none&zoom=18&lat=31.7770&lon=35.2165', (_request, url) => {
      if (url.hostname === 'tile.openstreetmap.org' || url.hostname === 'mapeak.com') return { status: 500, headers: { 'Access-Control-Allow-Origin': '*' }, body: '' };
      if (url.hostname !== 'tiles.test') return undefined;
      tileRequests.push(url.pathname);
      if (url.pathname === '/invalid.json') return { status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: '{"layers":5,"tiles":[]}' };
      if (url.pathname === '/style.json') return { status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify({ version: 8, sprite: 'https://tiles.test/sprite', sources: { t: { type: 'raster', tiles: ['https://tiles.test/broken/{z}/{x}/{y}.png'] } }, layers: [{ id: 't', type: 'raster', source: 't' }] }) };
      if (failing.on || /^\/(broken|sprite)/.test(url.pathname)) return { status: 500, headers: { 'Access-Control-Allow-Origin': '*' }, body: '' };
      return { status: 200, contentType: 'image/png', headers: { 'Access-Control-Allow-Origin': '*' }, body: STRIPES };
    });
    const ev = (f, ...args) => o.evaluate(f, ...args);
    const tick = () => new Promise(r => setTimeout(r, 200));
    const quiet = async () => {
      await ev(() => window.p4.ready());
      await tick();
    };
    const map = await (await o.$('#map')).boundingBox();
    /** The grey values of the background along a row of the map, as the user sees it with `shown`, else as MapLibre drew it. */
    const row = async shown => {
      const src = shown ? `data:image/png;base64,${await o.screenshot({ encoding: 'base64', clip: { x: map.x + 100, y: map.y + 100, width: 300, height: 1 } })}` : null;
      return ev(async s => {
        const c = document.createElement('canvas');
        c.width = 300;
        c.height = 1;
        const ctx = c.getContext('2d');
        if (s) {
          const image = new Image();
          image.src = s;
          await image.decode();
          ctx.drawImage(image, 0, 0);
        } else {
          ctx.drawImage(window.p4.view.map.getCanvas(), -100, -100);
        }
        return [...ctx.getImageData(0, 0, 300, 1).data].filter((_, i) => i % 4 === 0);
      }, src);
    };
    /** Where the background changes from dark to light. */
    const edge = values => values.findIndex((v, i) => i > 0 && values[i - 1] < 125 && v >= 125);
    /** The values that the user sees, once they pass `test`: a screenshot can catch the page before it is drawn. */
    const rowShown = async test => {
      let values = await row(true);
      for (let i = 0; i < 20 && !test(values); i++) {
        await tick();
        values = await row(true);
      }
      return values;
    };
    const menu = () => o.$$eval('#background option', options => options.map(x => x.textContent));
    const dialog = () => ev(() => document.querySelector('dialog[open]')?.innerText ?? null);
    const editList = async () => {
      if (await o.$eval('#background-panel', el => el.hidden)) await o.click('#background-options');
      await o.click('#my-backgrounds');
      await o.waitForSelector('.bd-dialog');
    };
    const fill = (i, values) => ev(([n, list]) => {
      const inputs = document.querySelectorAll('.bd-dialog tbody tr')[n].querySelectorAll('input');
      list.forEach((v, j) => { inputs[j].value = v; });
    }, [i, values]);
    const button = async label => {
      await ev(l => [...document.querySelectorAll('.bd-dialog button, .bd-dialog a')].find(x => x.textContent === l).click(), label);
      await tick();
    };
    await editList();
    const started = await ev(() => document.activeElement === document.querySelector('.bd-dialog tbody input'));
    const messages = [];
    for (const values of [['', 'https://tiles.test/{z}/{x}/{y}.png'], ['Stripes', 'tiles.test/{z}/{x}/{y}.png']]) {
      await fill(0, values);
      await button('OK');
      messages.push(await o.$eval('.bd-message', el => el.textContent));
    }
    await fill(0, ['Stripes', 'https://tiles.test/a/{z}/{x}/{y}.png']);
    await button('Add');
    const focused = await ev(() => document.activeElement === document.querySelectorAll('.bd-dialog tbody tr')[1].querySelector('input'));
    await fill(1, ['Stripes', 'https://tiles.test/b/{z}/{x}/{y}.png']);
    await button('OK');
    messages.push(await o.$eval('.bd-message', el => el.textContent));
    await o.screenshot({ path: 'screenshots/e2e-my-backgrounds.png' });
    await ev(() => document.querySelectorAll('.bd-dialog tbody tr')[1].querySelector('.tv-delete').click());
    await button('OK');
    await quiet();
    const chosen = await ev(() => [document.getElementById('background').value, new URLSearchParams(location.hash.slice(1)).get('background')]);
    check('My backgrounds asks for a name, a web address and different names', started && focused && messages.join('|') === 'Each background needs a name|The URL of Stripes should start with http:// or https://|Each background needs a different name', messages.join('|'));
    check('a new background is added to the menu and shown', await dialog() === null && (await menu()).includes('Stripes') && chosen.join() === 'own:Stripes,own:Stripes' && tileRequests.some(t => t.startsWith('/a/18/')), `${chosen}; ${tileRequests[0]}`);

    const data = () => ev(() => {
      const { view, graph } = window.p4;
      const n = graph.nodes.get(560675176);
      const { x, y } = view.toPoint(n.lat, n.lon);
      const back = view.toLatLon(x, y);
      return { at: [x, y].map(v => v.toFixed(3)).join(), back: Math.abs(back.lat - n.lat) + Math.abs(back.lon - n.lon) < 1e-9, hash: location.hash, center: view.center(), camera: view.map.getCenter().toArray() };
    });
    const [data0, edge0] = [await data(), edge(await row())];
    const drag = async (dx, dy, options = {}) => {
      await o.mouse.move(map.x + 300, map.y + 300);
      await o.keyboard.down('Space');
      await o.mouse.down();
      await o.mouse.move(map.x + 300 + dx / 2, map.y + 300 + dy / 2);
      await o.mouse.move(map.x + 300 + dx, map.y + 300 + dy);
      if (!options.keep) await o.mouse.up();
      await o.keyboard.up('Space');
      await quiet();
    };
    await o.focus('#background');
    await drag(30, 12);
    const [data1, edge1] = [await data(), edge(await row())];
    check('Space and drag moves the background, and not the data, the address or the selection', edge1 - edge0 === 30 && data1.at === data0.at && data1.back && data1.hash === data0.hash && data1.camera.join() !== data0.camera.join()
      && await ev(() => window.p4.controller.state.constructor.name) === 'NoSelection', JSON.stringify([edge0, edge1, data0, data1]));
    const free = await ev(() => {
      const hits = (x, y) => window.p4.renderer.hitTest(x, y) || [-6, 6].some(d => window.p4.renderer.hitTest(x + d, y) || window.p4.renderer.hitTest(x, y + d));
      for (let y = 100; y < 500; y += 10) for (let x = 100; x < 600; x += 10) if (!hits(x, y)) return [x, y];
      return null;
    });
    await o.mouse.move(map.x + free[0], map.y + free[1]);
    await o.mouse.down();
    await o.mouse.move(map.x + free[0] + 20, map.y + free[1], { steps: 3 });
    await o.mouse.up();
    await new Promise(r => setTimeout(r, 1500));
    await quiet();
    const [data2, edge2] = [await data(), edge(await row())];
    const moved = Number(data2.at.split(',')[0]) - Number(data1.at.split(',')[0]);
    check('then the background and the data move together', moved > 10 && Math.abs(((edge2 - edge1 - moved) % 128 + 128 + 64) % 128 - 64) <= 1 && data2.back, `${moved}; ${edge1}; ${edge2}`);
    await ev(() => { location.hash = '#background=own%3AStripes&map=18/31.777/35.2165'; });
    await tick();
    await quiet();
    const there = await data();
    check('the address and the size of the view stay those of the data', Math.abs(there.center.lat - 31.777) < 1e-6 && Math.abs(there.center.lon - 35.2165) < 1e-6 && await ev(() => {
      const { view } = window.p4;
      const b = view.bounds();
      const [nw, se] = [view.toPoint(b.north, b.west), view.toPoint(b.south, b.east)];
      return Math.abs(nw.x) + Math.abs(nw.y) + Math.abs(se.x - view.view().width) + Math.abs(se.y - view.view().height) < 0.01;
    }), JSON.stringify(there));
    const panned = await ev(async () => {
      const { view, graph } = window.p4;
      const n = graph.nodes.get(560675176);
      view.panTo(n.lat, n.lon);
      await new Promise(r => view.map.once('idle', r));
      const p = view.toPoint(n.lat, n.lon);
      view.fitBounds({ west: n.lon - 0.001, east: n.lon + 0.001, south: n.lat - 0.001, north: n.lat + 0.001 }, 20, 19);
      const q = view.toPoint(n.lat, n.lon);
      return [p.x, p.y, q.x, q.y].map((v, i) => Math.abs(v - (i % 2 ? view.view().height : view.view().width) / 2));
    });
    check('moving to an object puts it in the middle', panned.every(v => v < 1), panned.join());
    await o.keyboard.down('Space');
    await ev(() => window.dispatchEvent(new Event('blur')));
    await o.mouse.move(map.x + 300, map.y + 300);
    const beforeBlur = await data();
    await o.mouse.down();
    await o.mouse.move(map.x + 340, map.y + 300, { steps: 3 });
    await o.mouse.up();
    await o.keyboard.up('Space');
    await new Promise(r => setTimeout(r, 1500));
    check('Space released in another window does not count', (await data()).at !== beforeBlur.at);
    await drag(25, 0, { keep: true });
    await ev(() => window.dispatchEvent(new MouseEvent('mousemove', { buttons: 0, clientX: 600, clientY: 300 })));
    await o.mouse.up();
    const lost = edge(await row());
    await o.mouse.move(map.x + 380, map.y + 330);
    await quiet();
    check('a button released outside the window ends moving the background', edge(await row()) === lost && await ev(() => window.p4.view.map.dragPan.isEnabled() && window.p4.view.map.boxZoom.isEnabled()));

    await o.select('#background', 'none');
    await quiet();
    const unaligned = await data();
    await drag(40, 0);
    const none = await data();
    check('another background starts unaligned, and None does not move', unaligned.camera.every((v, i) => Math.abs(v - [unaligned.center.lon, unaligned.center.lat][i]) < 1e-9) && none.camera.join() === unaligned.camera.join() && none.at === unaligned.at, JSON.stringify([unaligned, none]));

    await o.select('#background', 'own:Stripes');
    await quiet();
    await ev(() => window.p4.view.jumpTo(31.9, 35.2165, 18));
    await quiet();
    const flat = await rowShown(v => v[edge(v) - 1] === 100 && v[edge(v)] === 150);
    await o.click('#sharpen-background');
    await o.click('#dim');
    await tick();
    const stored = await ev(() => [localStorage.getItem('potlatch4.sharpen'), localStorage.getItem('potlatch4.dim')].join());
    await o.click('#dim');
    await tick();
    const sharp = await rowShown(v => edge(v) > 0 && v[edge(v)] > 190);
    const e = edge(flat);
    check('Sharpen raises the contrast at an edge, and leaves plain areas', flat[e - 1] === 100 && flat[e] === 150 && sharp[e - 1] < 60 && sharp[e] > 190 && sharp[e - 20] === 100 && sharp[e + 20] === 150, `${flat.slice(e - 2, e + 2)}; ${sharp.slice(e - 2, e + 2)}; ${sharp[e - 20]}; ${sharp[e + 20]}`);
    await keepCoverage(o);
    await o.reload();
    await o.waitForFunction(() => window.p4);
    await quiet();
    const again = await ev(() => [document.getElementById('sharpen-background').checked, document.getElementById('dim').checked, window.p4.view.map.getCanvas().style.filter, document.getElementById('background').value].join());
    check('Sharpen, Dim and an own background are remembered', stored === 'true,true' && again === 'true,false,url("#sharpen"),own:Stripes', `${stored}; ${again}`);

    await ev(id => {
      const { controller, graph } = window.p4;
      controller.select([graph.nodes.get(id)]);
    }, 560675176);
    await o.keyboard.press('b');
    check('B sets source to the name of an own background', await ev(id => window.p4.graph.nodes.get(id).tags.source, 560675176) === 'Stripes');
    failing.on = true;
    await editList();
    await fill(0, ['Stripes', 'https://tiles.test/c/{z}/{x}/{y}.png']);
    await button('OK');
    await quiet();
    const statusText = () => o.$eval('#status', el => el.textContent);
    const failed = await statusText();
    check('a changed URL is used at once, and map images that do not load show no message', tileRequests.some(t => t.startsWith('/c/')) && !failed.includes('failed to load'), failed);
    failing.on = false;
    const shown = () => ev(() => Object.values(window.p4.view.map.getStyle().sources).map(source => source.tiles[0]).join());
    /** The background shown, chosen in the menu, in the address and stored, and how far it is from the data. */
    const now = async () => ({
      tiles: await shown(), status: (await statusText()).split(' | ')[0], ...await ev(() => {
        const { view } = window.p4;
        const [c, camera] = [view.center(), view.map.getCenter()];
        return { menu: document.getElementById('background').value, address: new URLSearchParams(location.hash.slice(1)).get('background'), stored: localStorage.getItem('potlatch4.background'), at: `${c.lat.toFixed(7)},${c.lon.toFixed(7)}`, shift: `${(c.lat - camera.lat).toFixed(7)},${(c.lon - camera.lng).toFixed(7)}` };
      })
    });
    /** Choose a background, and wait for a message when it should fail. */
    const choose = async (id, fails) => {
      await o.select('#background', id);
      if (fails) await o.waitForFunction(() => document.getElementById('status').textContent.includes('failed to load'), { timeout: 5000 }).catch(() => {});
      await quiet();
      return now();
    };
    await choose('own:Stripes');
    await drag(30, 0);
    const before = await now();
    const back = await choose('mapeak-hike', true);
    check('a MapLibre style that does not load shows a message and goes back to the previous background, where it was aligned', before.shift !== '0.0000000,0.0000000' && before.tiles.startsWith('https://tiles.test/c/') && back.status === 'Mapeak Hike (vector) failed to load'
      && JSON.stringify({ ...back, status: '' }) === JSON.stringify({ ...before, status: '' }), JSON.stringify([before, back]));
    const chosen2 = await choose('osm');
    check('the message goes when another background is chosen', chosen2.status !== back.status && chosen2.menu === 'osm' && chosen2.tiles.startsWith('https://tile.openstreetmap.org/'), JSON.stringify(chosen2));
    await ev(() => { location.hash = location.hash.replace('background=osm', 'background=mapeak-hike'); });
    await o.waitForFunction(() => document.getElementById('status').textContent.includes('failed to load'), { timeout: 5000 }).catch(() => {});
    await quiet();
    const address = await now();
    check('so does a style from the address', address.menu === 'osm' && address.address === 'osm' && address.stored === 'osm' && address.status === back.status, JSON.stringify(address));
    await ev(() => window.p4.view.panTo(31.7775, 35.217));
    await new Promise(r => setTimeout(r, 1500));
    const afterMove = await statusText();
    await editList();
    await button('Add');
    await fill(1, ['Own style', 'https://tiles.test/style.json']);
    await button('OK');
    await quiet();
    await new Promise(r => setTimeout(r, 500));
    const loadedStyle = [await shown(), await statusText()];
    check('the message stays when the map moves, and is not for the tiles and icons of a style that loaded', afterMove.startsWith('Mapeak Hike (vector) failed to load') && loadedStyle[0] === 'https://tiles.test/broken/{z}/{x}/{y}.png' && tileRequests.some(t => t.startsWith('/broken/')) && tileRequests.some(t => t.startsWith('/sprite')) && !loadedStyle[1].includes('failed to load'), JSON.stringify([afterMove, loadedStyle]));
    await editList();
    await fill(1, ['Own style', 'https://tiles.test/invalid.json']);
    await button('OK');
    await o.waitForFunction(() => document.getElementById('status').textContent.includes('failed to load'), { timeout: 5000 }).catch(() => {});
    await quiet();
    const invalid = await now();
    check('a background shown whose URL is changed to one that does not load goes to None', invalid.status === 'Own style failed to load' && invalid.menu === 'none' && invalid.tiles === '', JSON.stringify(invalid));
    await choose('osm');
    const invalid2 = await choose('own:Own style', true);
    check('a file that is not a MapLibre style goes back too', invalid2.status === 'Own style failed to load' && invalid2.menu === 'osm' && invalid2.tiles.startsWith('https://tile.openstreetmap.org/'), JSON.stringify(invalid2));
    await o.select('#background', 'own:Stripes');
    await quiet();
    await drag(30, 0);
    await editList();
    await button('Cancel');
    const cancelled = (await menu()).includes('Stripes');
    await editList();
    const count = tileRequests.length;
    await button('OK');
    const aligned = await data();
    await ev(() => { location.hash = `${location.hash}0`; });
    await tick();
    await quiet();
    const same = tileRequests.length === count && aligned.camera.join() !== [aligned.center.lon, aligned.center.lat].join() && Math.abs((await data()).camera[0] - aligned.camera[0]) < 1e-6;
    await editList();
    await ev(() => document.querySelector('.bd-dialog tbody .tv-delete').click());
    await button('OK');
    check('Cancel changes nothing, and deleting the background shown goes to None', cancelled && same && !(await menu()).includes('Stripes') && await o.$eval('#background', el => el.value) === 'none'
      && await ev(() => localStorage.getItem('potlatch4.background')) === 'none');
    await o.click('#options');
    const panels = await ev(() => [...document.querySelectorAll('.panel')].map(el => `${el.id} ${el.hidden}`).join());
    await o.click('#options');
    check('opening a panel closes the other', panels === 'background-panel true,options-panel false', panels);
    await ev(() => { for (const k of ['sharpen', 'dim', 'background', 'backgrounds']) localStorage.removeItem(`potlatch4.${k}`); });
    await o.close();
  }
  {
    const answers = {
      '/walk.gpx': { status: 200, body: readFileSync(new URL('../test/fixtures/walk.gpx', import.meta.url), 'utf8') },
      '/%D7%A9.osm': { status: 200, body: '<osm><node id="1" lat="31.7771" lon="35.2166"><tag k="amenity" v="cafe"/></node></osm>' },
      '/%zz': { status: 200, body: '<gpx><wpt lat="1" lon="2"/></gpx>' },
      '/': { status: 200, body: '<gpx><wpt lat="1" lon="2"/></gpx>' },
      '/broken.kml': { status: 200, body: '<kml>' },
      '/large.gpx': { status: 200, body: `<gpx><wpt lat="1" lon="2"/>${' '.repeat(50e6)}</gpx>` },
      '/slow.gpx': { status: 404, body: '', delay: 1000 },
      '/missing.gpx': { status: 404, body: '' }
    };
    const { p: o, requests } = await open('?fixture=test/fixtures/jerusalem.json&bg=none&zoom=18&lat=31.7770&lon=35.2165', async (_request, url) => {
      if (url.hostname !== 'files.test') return undefined;
      const { delay = 0, ...answer } = answers[url.pathname] ?? { status: 0 };
      await new Promise(r => setTimeout(r, delay));
      if (!answer.status) return 'abort';
      return { headers: { 'Access-Control-Allow-Origin': '*' }, ...answer };
    });
    const ev = (f, ...args) => o.evaluate(f, ...args);
    /** Wait until no file is being opened, and return the message of the dialog. */
    const opened = async () => {
      await o.waitForFunction(() => !document.querySelector('.ly-dialog .bd-message')?.textContent.startsWith('Opening'));
      await ev(() => window.p4.ready());
      return ev(() => document.querySelector('.ly-dialog .bd-message')?.textContent);
    };
    const button = label => ev(l => [...document.querySelectorAll('dialog button, dialog a')].findLast(x => x.textContent === l).click(), label);
    const fetchFile = async url => {
      await ev(u => { document.querySelector('.ly-open input[type=text]').value = u; }, url);
      await button('Fetch');
    };
    /** The layers in the dialog: whether shown, name, style and address. */
    const rows = () => ev(() => [...document.querySelectorAll('.ly-dialog tbody tr')].map(tr => {
      const [show, , name] = tr.querySelectorAll('input');
      return [show.checked, name.value, tr.querySelector('select').selectedOptions[0].text, name.title].join();
    }));
    /** How many pixels of the layers are drawn, and the colour of the one at a place. */
    const painted = (lat, lon) => ev(([y, x]) => {
      const { layerCanvas: c, view } = { layerCanvas: window.p4.view.layerCanvas, view: window.p4.view };
      if (c.hidden) return { count: 0, colour: '' };
      const ctx = c.getContext('2d');
      const at = view.toPoint(y, x);
      const { data } = ctx.getImageData(0, 0, c.width, c.height);
      return { count: data.filter((v, i) => i % 4 === 3 && v > 0).length, colour: [...ctx.getImageData(at.x, at.y, 1, 1).data].join() };
    }, [lat, lon]);
    const main = () => ev(() => window.p4.view.canvas.toDataURL());
    await ev(() => {
      const { fetch } = window;
      window.fetch = (url, ...rest) => (url === 'stylesheets/wireframe.css' ? Promise.resolve(new Response('', { status: 404 })) : fetch(url, ...rest));
    });
    const before = await main();
    const start = await ev(() => [window.p4.view.center(), window.p4.view.map.getZoom()]);
    const sizes = () => ev(() => [window.p4.graph.nodes.size, window.p4.graph.ways.size, document.getElementById('save').disabled].join());
    const [size0, asked] = [await sizes(), requests.length];
    await o.click('#background-options');
    await o.click('#vector-file');
    const empty = await ev(() => [document.querySelector('.ly-dialog .tv-help').checkVisibility(), document.querySelector('.ly-dialog table').checkVisibility()].join());
    const chooser = o.waitForFileChooser();
    await button('Open...');
    await (await chooser).accept(['test/fixtures/walk.gpx', 'test/fixtures/plan.osm'].map(f => new URL(`../${f}`, import.meta.url).pathname));
    await o.waitForFunction(() => document.querySelectorAll('.ly-dialog tbody tr').length === 2);
    const [message, listed] = [await opened(), await rows()];
    /** Whether the map shows the layers from one place in the list to another, as large as they fit. */
    const fits = (from, to) => ev(([i, j]) => {
      const { view, layers } = window.p4;
      const at = layers.list.slice(i, j).flatMap(l => [...l.renderer.graph.nodes.values()]).map(n => view.toPoint(n.lat, n.lon));
      const [x, y] = [at.map(p => p.x), at.map(p => p.y)];
      const { width, height } = view.view();
      const margins = [Math.min(...x), Math.min(...y), width - Math.max(...x), height - Math.max(...y)];
      return Math.min(...margins) > 19 && (Math.min(...margins) < 21 || view.map.getZoom() > 18.9);
    }, [from, to]);
    const moved = await fits(0, 2);
    await ev(([{ lat, lon }, zoom]) => window.p4.view.jumpTo(lat, lon, zoom), start);
    await ev(() => window.p4.ready());
    const both = await painted(31.7778, 35.2178);
    check('Vector file opens files from the computer as layers', empty === 'true,false' && message === '' && listed.join('|') === 'true,walk.gpx,GPS,|true,plan.osm,Potlatch,' && both.count > 1000 && both.colour !== '0,0,0,0', JSON.stringify([empty, message, listed, both]));
    check('layers leave the OSM data as it is, with nothing to save', await main() === before && await sizes() === size0 && requests.length === asked, `${size0}; ${await sizes()}`);

    const tick = (n, i) => ev(([row, k]) => document.querySelectorAll('.ly-dialog tbody tr')[row].querySelectorAll('input')[k].click(), [n, i]);
    await tick(1, 0);
    await opened();
    const one = await painted(31.7778, 35.2178);
    await tick(0, 0);
    await opened();
    const none = await painted(31.7778, 35.2178);
    await tick(0, 0);
    await tick(1, 0);
    await opened();
    const again = await painted(31.7778, 35.2178);
    // Chrome smooths lines differently once the pixels of a canvas have been read, so the counts are only close.
    check('a layer can be hidden and shown', one.count > 0 && one.count < both.count && one.colour === '0,0,0,0' && none.count === 0 && Math.abs(again.count - both.count) < both.count / 50, JSON.stringify([both, one, none, again]));

    const rename = async name => {
      await ev(n => {
        const input = document.querySelectorAll('.ly-dialog tbody tr')[1].querySelectorAll('input')[2];
        input.value = n;
        input.dispatchEvent(new Event('change'));
      }, name);
      return (await rows())[1].split(',')[1];
    };
    const names = [await rename('walk.gpx'), await rename(' Plan ')];
    const restyle = async url => {
      await ev(u => {
        const select = document.querySelectorAll('.ly-dialog tbody tr')[1].querySelector('select');
        select.value = u;
        select.dispatchEvent(new Event('change'));
      }, url);
      await new Promise(r => setTimeout(r, 500));
      return `${(await rows())[1].split(',')[2]} ${await opened()}`;
    };
    const styles = [await restyle('stylesheets/gpx.css'), await restyle('stylesheets/wireframe.css')];
    const restyled = await painted(31.7778, 35.2178);
    check('a layer can be renamed to a name that is not used, and drawn with another stylesheet', names.join() === 'plan.osm,Plan' && styles.join('|') === 'GPS |GPS Stylesheet failed to load: stylesheets/wireframe.css: HTTP 404' && restyled.colour === '0,0,0,0' && restyled.count > 0, JSON.stringify([names, styles, restyled]));

    const messages = [];
    for (const url of ['files.test/walk.gpx', 'ftp://files.test/a.gpx', 'https://files.test/missing.gpx', 'https://files.test/blocked.gpx', 'https://files.test/broken.kml']) {
      await fetchFile(url);
      messages.push(await opened());
    }
    check('files that cannot be opened say why', messages.join('|') === ['The URL should start with http:// or https://', 'The URL should start with http:// or https://', 'missing.gpx: It could not be loaded: HTTP 404', 'blocked.gpx: It could not be loaded. Its server may not allow web pages to use it', 'broken.kml: It is not a GPX, KML or OSM file, or is broken'].join('|') && (await rows()).length === 2, messages.join('|'));
    for (const url of ['https://files.test/walk.gpx?a=1', 'https://files.test/%D7%A9.osm', 'https://files.test/%zz', 'https://files.test/']) {
      await fetchFile(url);
      await opened();
    }
    const fetched = (await rows()).slice(2);
    const last = await ev(() => window.p4.view.center());
    check('the map moves to the files that are opened', moved && Math.abs(last.lat - 1) < 1e-6 && Math.abs(last.lon - 2) < 1e-6, JSON.stringify([moved, last]));
    check('a file is opened from a URL, named after the file', fetched.join('|') === 'true,walk.gpx (2),GPS,https://files.test/walk.gpx?a=1|true,ש.osm,Potlatch,https://files.test/%D7%A9.osm|true,%zz,GPS,https://files.test/%zz|true,https://files.test/,GPS,https://files.test/', fetched.join('|'));

    await o.click('.ly-open input[type=checkbox]');
    await fetchFile('https://files.test/walk.gpx');
    await opened();
    const lengths = await ev(() => window.p4.layers.list.filter(l => l.name.startsWith('walk')).map(l => [...l.renderer.graph.ways.values()][0].nodes.length));
    check('Simplify paths leaves out points that the shape does not need', lengths[0] === 41 && lengths[1] === 41 && lengths[2] < 30 && lengths[2] > 2, lengths.join());

    const large = [];
    for (const answer of ['Cancel', 'Open']) {
      await fetchFile('https://files.test/large.gpx');
      await o.waitForSelector('.sd-question', { timeout: 20000 });
      large.push(await o.$eval('.sd-question', el => el.textContent));
      await button(answer);
      await opened();
      large.push((await rows()).length);
    }
    check('a large file is opened only after a warning', large[0] === 'large.gpx has 50 MB of data. Moving the map may be slow with it.' && large[1] === 7 && large[3] === 8, large.join('; '));
    for (let i = 0; i < 5; i++) await ev(() => [...document.querySelectorAll('.ly-dialog .tv-delete')].at(-1).click());
    check('X deletes a layer', (await rows()).map(r => r.split(',')[1]).join() === 'walk.gpx,Plan,walk.gpx (2)' && await ev(() => window.p4.layers.list.length) === 3, (await rows()).join('|'));

    await fetchFile('https://files.test/slow.gpx');
    await button('Close');
    const late = await o.waitForSelector('.sd-question', { timeout: 5000 }).then(q => q.evaluate(el => el.textContent), () => '');
    await button('OK');
    check('a file that cannot be opened says so after the dialog was closed too', late === 'slow.gpx: It could not be loaded: HTTP 404', late);

    await ev(() => window.p4.view.jumpTo(31.9, 35.3, 14));
    await ev(() => window.p4.ready());
    const away = (await painted(31.7778, 35.2178)).count;
    await o.click('#vector-file');
    await button('Zoom to');
    await new Promise(r => setTimeout(r, 300));
    await ev(() => window.p4.ready());
    const near = await painted(31.7778, 35.2178);
    const inside = await ev(() => {
      const b = window.p4.view.bounds();
      return [...window.p4.layers.list[0].renderer.graph.nodes.values()].every(n => n.lon > b.west && n.lon < b.east && n.lat > b.south && n.lat < b.north);
    });
    check('Zoom to closes the dialog and shows the layer, and layers follow the map', away === 0 && near.count > 0 && inside && await ev(() => !document.querySelector('dialog')), JSON.stringify([away, near, inside]));
    await o.keyboard.press('d');
    check('D dims the data and not the layers', await ev(() => [window.p4.view.canvas.style.opacity, window.p4.view.layerCanvas.style.opacity].join()) === '0.3,');
    await o.close();
  }
  {
    const { p: o } = await open('?bg=none&fixture=test/fixtures/jerusalem.json&zoom=18&lat=31.7770&lon=35.2165');
    const ev = (f, ...args) => o.evaluate(f, ...args);
    const map = await (await o.$('#map')).boundingBox();
    await ev(async text => {
      window.layer = await window.p4.layers.add('plan.osm', '', [{ size: text.length, read: async () => new TextEncoder().encode(text) }], null);
    }, '<osm><node id="1" lat="31.7779" lon="35.2150"/><node id="2" lat="31.7779" lon="35.2156"/><node id="3" lat="31.7774" lon="35.2156"><tag k="barrier" v="gate"/></node>'
      + '<way id="4"><nd ref="1"/><nd ref="2"/><tag k="highway" v="service"/><tag k="name" v="New"/></way><way id="5"><nd ref="2"/><nd ref="3"/><tag k="highway" v="path"/></way>'
      + '<node id="6" lat="31.79" lon="35.21"><tag k="natural" v="spring"/></node><node id="7" lat="31.79" lon="35.22"/><node id="8" lat="31.79" lon="35.23"/><node id="9" lat="31.8" lon="35.23"/><way id="10"><nd ref="7"/><nd ref="8"/><nd ref="9"/><nd ref="7"/></way></osm>');
    await ev(() => window.p4.ready());
    /** A place in the window on a way of the layer that no OSM object covers, and the id of the way. */
    const place = tag => ev(k => {
      const { view, renderer } = window.p4;
      const way = [...window.layer.renderer.graph.ways.values()].find(w => w.tags.highway === k);
      const [a, b] = way.nodes.map(n => view.toPoint(n.lat, n.lon));
      for (let t = 0.2; t < 0.8; t += 0.02) {
        const [x, y] = [a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t];
        if (!renderer.hitTest(x, y)) return { x, y };
      }
      return null;
    }, tag);
    const go = ({ x, y }) => o.mouse.move(map.x + x, map.y + y);
    const click = async (at, keys = []) => {
      for (const k of keys) await o.keyboard.down(k);
      await go(at);
      await o.mouse.down();
      await o.mouse.up();
      for (const k of keys) await o.keyboard.up(k);
      await ev(() => window.p4.ready());
      await new Promise(r => setTimeout(r, 50));
    };
    const press = async (key, shift = false) => {
      if (shift) await o.keyboard.down('Shift');
      await o.keyboard.press(key);
      if (shift) await o.keyboard.up('Shift');
      await ev(() => window.p4.ready());
      await new Promise(r => setTimeout(r, 50));
    };
    const now = () => ev(() => {
      const { controller, undo } = window.p4;
      const { graph } = window.layer.renderer;
      const inLayer = e => graph.entity(e.type, e.id) === e;
      const names = list => list.map(e => e.tags.highway ?? null);
      const { selection } = controller.state;
      return { state: controller.state.constructor.name, tags: names(selection.filter(e => !inLayer(e))), layer: names(selection.filter(inLayer)).join(), undo: undo.undoActions.length,
        ways: [...window.layer.renderer.graph.ways.values()].filter(w => !w.deleted).length };
    });
    const panel = () => ev(() => [...document.querySelectorAll('#sidebar .tv-compare tbody tr')].map(r => [...r.cells].map(c => `${c.innerText}${c.className ? `(${c.className})` : ''}`).join(',')));
    const service = await place('service');
    const path = await place('path');
    await click(service);
    const plain = await now();
    await press('z');
    check('a click on a layer whose objects are not selected draws a way, as on empty map', plain.state === 'DrawWay' && plain.layer === '' && (await now()).state === 'NoSelection', JSON.stringify(plain));

    await o.click('#background-options');
    await o.click('#vector-file');
    await ev(() => document.querySelector('.ly-dialog tbody input[aria-label=Select]').click());
    await ev(() => [...document.querySelectorAll('.ly-dialog button')].find(b => b.textContent === 'Close').click());
    await o.click('#background-options');
    /** The colour of the layer beside the line of a way. */
    const beside = at => ev(({ x, y }) => [...window.p4.view.layerCanvas.getContext('2d').getImageData(x, y - 5, 1, 1).data].join(), at);
    const dull = await beside(service);
    await go(service);
    await ev(() => window.p4.ready());
    const hovered = [await beside(service), await o.$eval('#map canvas', c => c.style.cursor)];
    await go({ x: 20, y: 20 });
    await ev(() => window.p4.ready());
    check('an object of a layer is highlighted under the mouse', hovered[0] !== dull && hovered[1] === 'pointer' && await beside(service) === dull, JSON.stringify([dull, hovered]));
    await click(service);
    const picked = await now();
    const lit = await beside(service);
    await ev(() => window.p4.tagViewer.selectAdvancedPanel());
    const field = await o.$('#sidebar input[data-key=name][data-field=value]');
    const had = await field.evaluate(i => i.value);
    await field.evaluate(i => { i.focus(); i.select(); });
    await o.keyboard.type('Better');
    await o.keyboard.press('Enter');
    await new Promise(r => setTimeout(r, 100));
    const named = () => ev(() => [[...window.layer.renderer.graph.ways.values()].find(w => w.tags.highway === 'service').tags.name, document.querySelector('#sidebar input[data-key=name][data-field=value]')?.value, document.getElementById('save').disabled].join());
    const edited = await named();
    await o.click('#undo');
    await new Promise(r => setTimeout(r, 100));
    check('with Select, a click on an object of a layer shows its tags, which can be edited and undone', picked.layer === 'service' && picked.undo === 0 && had === 'New' && lit !== dull && edited === 'Better,Better,true' && await named() === 'New,New,true', JSON.stringify([picked, had, lit, edited, await named()]));
    await click(path, ['Control']);
    const two = await ev(() => [document.querySelectorAll('#sidebar .tv-relations').length, document.querySelector('#sidebar input[data-key=highway]')?.value].join());
    const drawn = await beside(service);
    await o.click('.tb-row button');
    await ev(() => window.p4.ready());
    const gone = [(await now()).ways, await beside(service)];
    await press('z');
    check('Ctrl+click selects several objects of a layer, and the toolbox changes them there', two.startsWith('1,') && drawn === lit && gone[0] === 1 && gone[1] !== lit && (await now()).ways === 3 && await beside(service) === dull, JSON.stringify([two, drawn, gone]));

    const others = await ev(road => {
      const { controller, graph } = window.p4;
      const { nodes, ways } = window.layer.renderer.graph;
      const spring = [...nodes.values()].find(n => n.tags.natural);
      controller.select([graph.ways.get(road), spring]);
      const fresh = document.querySelector('.tv-compare .tv-new').innerText;
      controller.select([graph.ways.get(road), spring, [...ways.values()][0]]);
      return [fresh, document.querySelectorAll('#sidebar .tv-tags').length, document.querySelector('.tv-relations') === null].join();
    }, 4719645);
    check('the panel marks tags that the OSM object does not have, and edits the tags of objects in different data together', others === 'spring,1,true', others);
    await ev(() => {
      const way = [...window.layer.renderer.graph.ways.values()].find(w => w.tags.highway === 'service');
      window.p4.controller.select([way]);
    });
    await ev(() => [...document.querySelectorAll('#sidebar .tv-links a')].find(a => a.textContent === 'Add to').click());
    const loadable = await ev(() => [...document.querySelectorAll('dialog button')].find(b => b.textContent === 'Load Relation...').disabled);
    await ev(() => [...document.querySelectorAll('dialog button')].find(b => b.textContent === 'New Relation...').click());
    await new Promise(r => setTimeout(r, 100));
    const related = await ev(() => [window.layer.renderer.graph.relations.size, [...window.p4.graph.relations.values()].filter(r => r.id < 0).length, document.querySelectorAll('dialog[open] .tv-editor').length].join());
    await ev(() => document.querySelector('dialog[open]').close());
    await press('z');
    check('a new relation of an object of a layer is in the layer', loadable && related === '1,0,1', JSON.stringify([loadable, related]));

    const road = await ev(() => {
      const { view, renderer, graph } = window.p4;
      for (const w of graph.ways.values()) {
        if (!w.tags.highway || !w.tags.name || w.isArea()) continue;
        for (let i = 1; i < w.nodes.length; i++) {
          const [a, b] = [w.nodes[i - 1], w.nodes[i]].map(n => view.toPoint(n.lat, n.lon));
          const at = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
          if (at.x > 100 && at.x < 900 && at.y > 100 && at.y < 600 && renderer.hitTest(at.x, at.y) === w) return { ...at, highway: w.tags.highway, name: w.tags.name };
        }
      }
      return null;
    });
    await click(service);
    await click(road, ['Control']);
    const compared = await panel();
    const rowOf = (rows, key) => rows.find(r => r.startsWith(`${key},`));
    await ev(() => [...document.querySelectorAll('.tv-compare button')].find(b => b.title === 'Copy name to the OSM object').click());
    await new Promise(r => setTimeout(r, 100));
    const [merged, after] = [await panel(), await now()];
    await press('z');
    check('Ctrl+click compares the tags with those of an OSM object, and << copies one tag as one undo step', rowOf(compared, 'name') === `name,${road.name},<<,New(tv-conflict)` && rowOf(merged, 'name') === 'name,New,,New(tv-same)'
      && after.undo === 1 && after.layer === 'service' && rowOf(await panel(), 'name') === rowOf(compared, 'name'), JSON.stringify([compared, rowOf(merged, 'name'), after]));

    await click(service, ['Alt']);
    const copied = await now();
    await click(path, ['Control', 'Shift']);
    const both = await now();
    const joined = await ev(() => {
      const [w] = window.p4.controller.state.selection;
      return [w.nodes[0].parentWays.length, w.nodes[1].tags.barrier, document.querySelector('#sidebar .tv-compare') === null];
    });
    check('Alt+click, or Ctrl+Shift+click, moves an object of a layer into the OSM data, joined to those before it', copied.tags.join() === 'service' && copied.undo === 1 && copied.ways === 2
      && both.tags.join() === 'path' && both.undo === 2 && both.ways === 1 && joined.join() === '2,gate,true' && await o.$eval('#save', b => !b.disabled), JSON.stringify([copied, both, joined]));
    await press('z');
    await press('z');
    const undone = await now();
    const clean = await o.$eval('#save', b => b.disabled);
    await click(service);
    await press('z', true);
    await new Promise(r => setTimeout(r, 100));
    const redone = await now();
    await press('z');
    check('undo puts the objects back into the layer, and redo takes the selected one out again', undone.ways === 3 && undone.undo === 0 && clean && redone.ways === 2 && redone.layer === '' && (await now()).ways === 3, JSON.stringify([undone, clean, redone]));

    await click(road);
    await click(service, ['Control']);
    const before = await now();
    await ev(() => window.p4.layers.setVisible(window.layer, false));
    const hidden = await now();
    await ev(() => window.p4.layers.setVisible(window.layer, true));
    check('hiding the layer leaves only the OSM object selected', before.layer === 'service' && hidden.layer === '' && hidden.tags.join() === road.highway, JSON.stringify([before, hidden]));
    await click(road);
    await click(service, ['Control']);
    const line = at => ev(({ x, y }) => {
      const { layerCanvas, dragCanvas } = window.p4.view;
      return [layerCanvas, dragCanvas].map(c => [...c.getContext('2d').getImageData(x - 1, y - 2, 3, 5).data].some((v, i) => i % 4 === 3 && v > 0));
    }, at);
    const north = () => ev(() => {
      const way = [...window.layer.renderer.graph.ways.values()].find(w => w.tags.highway === 'service');
      return [way.nodes[0].lat, window.p4.controller.state.selection[0].nodes[0].lat];
    });
    const atStart = [await north(), await line(service)];
    await go(road);
    await o.mouse.down();
    await new Promise(r => setTimeout(r, 400));
    await o.mouse.move(map.x + road.x, map.y + road.y + 60, { steps: 4 });
    await new Promise(r => setTimeout(r, 200));
    const during = [await line(service), await line({ x: service.x, y: service.y + 60 })];
    await o.mouse.up();
    await ev(() => window.p4.ready());
    const dropped = [await north(), await line({ x: service.x, y: service.y + 60 }), (await now()).undo];
    await press('z');
    const shifts = dropped[0].map((lat, i) => atStart[0][i] - lat);
    check('dragging an OSM object moves the selected objects of layers with it, as one undo step', atStart[1].join() === 'true,false' && during[0].join() === 'false,false' && during[1][1] && shifts[0] > 0 && Math.abs(shifts[0] - shifts[1]) < 1e-6
      && dropped[1].join() === 'true,false' && dropped[2] === 1 && (await north()).join() === atStart[0].join(), JSON.stringify([atStart, during, dropped, shifts]));
    await ev(() => window.p4.controller.select([]));
    await ev(() => window.p4.ready());
    const from = await ev(() => window.p4.view.center());
    await go(service);
    await o.mouse.down();
    await o.mouse.move(map.x + service.x + 60, map.y + service.y + 20, { steps: 4 });
    await o.mouse.up();
    await new Promise(r => setTimeout(r, 1000));
    const to = await ev(() => window.p4.view.center());
    check('dragging an object of a layer moves the map', to.lon < from.lon && (await now()).state === 'NoSelection' && (await now()).undo === 0, JSON.stringify([from, to]));
    await o.close();
  }
  {
    const recorded = JSON.parse(readFileSync(new URL('../test/fixtures/jerusalem.json', import.meta.url), 'utf8')).elements;
    const [shop, footway] = [560675176, 155220900].map(id => structuredClone(recorded.find(e => e.id === id)));
    const current = { shop, down: false };
    const headers = { 'Access-Control-Allow-Origin': '*' };
    const osc = (create, modify, remove) => `<osmChange version="0.6"><create>${create}</create><modify>${modify}</modify><delete>${remove}</delete></osmChange>`;
    const way = (id, version, refs, tags) => `<way id="${id}" version="${version}">${refs.map(r => `<nd ref="${r}"/>`).join('')}${tags}</way>`;
    const EDITS = osc('<node id="-1" lat="31.7790" lon="35.2190"><tag k="amenity" v="bench"/></node>' + way(-2, 0, [-1, footway.nodes[0]], '<tag k="highway" v="path"/>'),
      way(footway.id, footway.version, footway.nodes, '<tag k="highway" v="steps"/>'), `<node id="${shop.id}" version="${shop.version}"/>`);
    const DELETION = osc('', '', `<node id="${shop.id}" version="${shop.version}"/>`);
    const WRONG = osc(way(-2, 0, [-9, shop.id], '<tag k="name" v="New road"/>'), '', '');
    const SAME = osc('', way(footway.id, footway.version, footway.nodes, Object.entries(footway.tags).map(([k, v]) => `<tag k="${k}" v="${v}"/>`).join('')), '');
    const GPX = '<gpx><wpt lat="31.777" lon="35.2166"><name>A</name></wpt></gpx>';
    /** A zip file with files that are not packed. */
    const zip = files => {
      const [local, list] = [[], []];
      let at = 0;
      for (const [name, text] of Object.entries(files)) {
        const start = Buffer.alloc(30);
        start.writeUInt32LE(0x04034b50);
        start.writeUInt16LE(name.length, 26);
        const entry = Buffer.alloc(46);
        entry.writeUInt32LE(0x02014b50);
        entry.writeUInt32LE(text.length, 20);
        entry.writeUInt32LE(text.length, 24);
        entry.writeUInt16LE(name.length, 28);
        entry.writeUInt32LE(at, 42);
        local.push(start, Buffer.from(name + text));
        list.push(entry, Buffer.from(name));
        at += 30 + name.length + text.length;
      }
      const end = Buffer.alloc(22);
      end.writeUInt32LE(0x06054b50);
      end.writeUInt16LE(list.length / 2, 10);
      end.writeUInt32LE(at, 16);
      return Buffer.concat([...local, ...list, end]);
    };
    const answers = { '/edits.osc': EDITS, '/same.osc': SAME, '/a.gpx': GPX, '/both.zip': zip({ 'edits.osc': DELETION, 'a.gpx': GPX }), '/wrong.osc': WRONG };
    const { p: o } = await open('?fixture=test/fixtures/jerusalem.json&bg=none&zoom=18&lat=31.7770&lon=35.2165', (_request, url) => {
      if (url.hostname === 'files.test') return { status: 200, headers, body: answers[url.pathname] };
      if (url.hostname !== 'api.openstreetmap.org') return undefined;
      if (current.down) return { status: 503, headers, body: 'busy' };
      const path = url.pathname.replace('/api/0.6/', '');
      const json = elements => ({ status: 200, headers, contentType: 'application/json', body: JSON.stringify({ elements }) });
      if (/^node\/\d+\/(way|relation)s\.json$/.test(path)) return json([]);
      const [type, ids] = [...url.searchParams][0] ?? [];
      if (path !== `${type}.json`) return undefined;
      return json(ids.split(',').map(id => (Number(id) === shop.id ? current.shop : recorded.find(e => `${e.type}s` === type && e.id === Number(id)))));
    });
    const ev = (f, ...args) => o.evaluate(f, ...args);
    const button = label => ev(l => [...document.querySelectorAll('dialog button')].findLast(x => x.textContent === l).click(), label);
    /** Fetch a file with "Apply changes" on or off, and return the message of the dialog, or of the list of problems. */
    const fetchFile = async (name, apply) => {
      await ev(([n, on]) => {
        const [, box] = document.querySelectorAll('.ly-open input[type=checkbox]');
        if (box.checked !== on) box.click();
        document.querySelector('.ly-open input[type=text]').value = `https://files.test/${n}`;
      }, [name, apply]);
      await button('Fetch');
      return opened();
    };
    const opened = async () => {
      await o.waitForFunction(() => document.querySelector('.ly-problems') || !document.querySelector('.ly-dialog .bd-message').textContent.startsWith('Opening'));
      await ev(() => window.p4.ready());
      return ev(() => (document.querySelector('.ly-problems') ? document.querySelector('.ly-problems').closest('dialog').innerText : document.querySelector('.ly-dialog .bd-message').textContent));
    };
    /** Whether the message is shown as a failure. */
    const failed = () => o.$eval('.ly-dialog .bd-message', el => el.classList.contains('ly-failed') && getComputedStyle(el).color === 'rgb(204, 0, 0)');
    /** Close the list of problems, and return the message of the dialog. */
    const closeList = async () => {
      await button('OK');
      await o.waitForFunction(() => !document.querySelector('.ly-problems') && ![...document.querySelectorAll('.ly-dialog button')].some(b => b.disabled));
      return opened();
    };
    /** What is loaded and changed, which can be undone, the layers and where the map is. */
    const state = () => ev(([shopId, wayId]) => {
      const { graph, undo, uploader, layers, view } = window.p4;
      const all = [...graph.nodes.values(), ...graph.ways.values(), ...graph.relations.values()].filter(e => e.id > 0 || !e.deleted);
      const { lat, lon } = view.center();
      return {
        changed: all.filter(e => e.modified).map(e => `${e.type}${e.id > 0 ? e.id : ' new'}${e.deleted ? ' deleted' : ''}`).join(), highway: graph.ways.get(wayId).tags.highway, shop: graph.nodes.get(shopId).deleted,
        undo: undo.canUndo(), toSave: uploader.hasChanges(), layers: layers.list.map(l => l.name).join(), at: `${lat.toFixed(4)},${lon.toFixed(4)}`
      };
    }, [shop.id, footway.id]);
    await ev(id => {
      const { controller, graph } = window.p4;
      controller.select([graph.nodes.get(id)]);
    }, shop.id);
    const start = await state();
    await o.click('#background-options');
    await o.click('#vector-file');
    const off = await ev(() => [...document.querySelectorAll('.ly-open input[type=checkbox]')].map(b => b.checked).join());

    const formats = await o.$$eval('.ly-dialog .tv-help a', as => as.map(a => `${a.textContent} ${a.href} ${a.target}`).join());
    check('the dialog links to the descriptions of the files with changes', formats === 'OsmChange https://wiki.openstreetmap.org/wiki/OsmChange _blank,JOSM https://wiki.openstreetmap.org/wiki/JOSM_file_format _blank', formats);
    current.shop = { ...shop, version: shop.version + 1 };
    const refused = await fetchFile('edits.osc', true);
    const links = await o.$$eval('.ly-problems a', as => as.map(a => a.href).join());
    const afterRefusal = await state();
    const listClosed = await closeList();
    check('Apply changes lists the problems, first saying that the file can be opened as a layer, and applies nothing', off === 'false,false' && refused.replace(/\s+/g, ' ').trim() === `The changes in edits.osc were not applied × No changes were applied because of the problems below. You can open the file again without "Apply changes", to see it as a layer. Node ${shop.id} was changed by another mapper since the file was made OK`
      && links === `https://www.openstreetmap.org/node/${shop.id}` && JSON.stringify(afterRefusal) === JSON.stringify(start) && !start.undo && listClosed === '', JSON.stringify([refused, links, start, afterRefusal, listClosed]));

    const wrong = await fetchFile('wrong.osc', true);
    await closeList();
    check('new objects are listed with their name', wrong.includes('New way -2 (New road) uses node -9, which is not in the file'), wrong);

    current.shop = shop;
    const twice = await ev(() => {
      const input = document.querySelector('.ly-open input[type=text]');
      input.value = 'https://files.test/edits.osc';
      const buttons = [...document.querySelectorAll('.ly-dialog button')].filter(b => ['Fetch', 'Open...'].includes(b.textContent));
      buttons[1].click();
      const busy = buttons.every(b => b.disabled);
      buttons[1].click();
      return busy;
    });
    const message = await opened();
    const applied = await state();
    check('Apply changes puts the created, modified and deleted objects of a file in the OSM data, and shows them', message === 'edits.osc: 2 created, 1 modified, 1 deleted. Click Save to send them to OSM.' && applied.changed === `node${shop.id} deleted,node new,way${footway.id},way new` && applied.highway === 'steps' && applied.shop && applied.toSave && applied.layers === '' && applied.at !== start.at && twice && !await failed()
      && await ev(() => window.p4.controller.state.selection.length) === 0, JSON.stringify([message, applied]));
    const again = await fetchFile('edits.osc', true);
    await closeList();
    check('a file is not applied to objects with unsaved changes', again.includes(`Way ${footway.id} was also changed by you, and is not saved yet`) && again.includes(`Node ${shop.id} was also changed by you, and is not saved yet`), again);
    await button('Close');
    await o.click('#undo');
    const undone = await state();
    await o.click('#redo');
    const redone = await state();
    await o.click('#undo');
    check('Undo and Redo take all changes of the file back and forth', undone.changed === '' && !undone.shop && !undone.undo && !undone.toSave && undone.highway === footway.tags.highway && JSON.stringify(redone) === JSON.stringify(applied), JSON.stringify([undone, redone]));

    await o.click('#vector-file');
    const layer = await fetchFile('edits.osc', false);
    const asLayer = await state();
    const gps = await fetchFile('a.gpx', true);
    check('without Apply changes, or without changes in it, a file is opened as a layer', layer === '' && gps === '' && asLayer.changed === '' && asLayer.layers === 'edits.osc' && (await state()).layers === 'edits.osc,a.gpx', JSON.stringify([layer, gps, asLayer]));
    const same = await fetchFile('same.osc', true);
    check('changes that are already in OSM are not applied again', same === 'same.osc: its changes are already in OSM' && !(await state()).undo, same);
    current.down = true;
    const down = await fetchFile('edits.osc', true);
    current.down = false;
    check('changes are not applied when OSM cannot be asked about them', await failed() && down === 'edits.osc: OSM API 503: busy' && !(await state()).undo, down);
    const both = await fetchFile('both.zip', true);
    const mixed = await state();
    check('a zip file can have changes and a layer', both === 'both.zip: 1 deleted. Click Save to send them to OSM.' && mixed.shop && mixed.layers === 'edits.osc,a.gpx,both.zip', JSON.stringify([both, mixed]));

    const folder = mkdtempSync(join(tmpdir(), 'p4-'));
    const paths = Object.entries({ 'bad.gpx': '<gpx>', 'good.gpx': GPX, 'worse.kml': 'x' }).map(([name, text]) => {
      writeFileSync(join(folder, name), text);
      return join(folder, name);
    });
    await (await o.$('.ly-open input[type=file]')).uploadFile(...paths);
    await o.waitForFunction(() => window.p4.layers.list.length === 4);
    const several = await opened();
    rmSync(folder, { recursive: true });
    check('all files that cannot be opened are listed, also when others can', several === 'bad.gpx: It is not a GPX, KML or OSM file, or is broken\nworse.kml: It is not a GPX, KML or OSM file, or is broken', several);
    await o.close();
  }
  {
    const o = await browser.newPage();
    await o.setViewport({ width: 1280, height: 800 });
    await mockApi(o, (_request, url) => (url.hostname === 'mapeak.com' ? { status: 500, headers: { 'Access-Control-Allow-Origin': '*' }, body: '' } : undefined));
    await o.evaluateOnNewDocument(() => localStorage.setItem('potlatch4.background', 'mapeak-hike'));
    await o.goto('http://localhost:1422/?fixture=test/fixtures/jerusalem.json&zoom=18&lat=31.7770&lon=35.2165');
    await o.waitForFunction(() => window.p4 && document.getElementById('status').textContent.includes('841 nodes'));
    await o.waitForFunction(() => document.getElementById('status').textContent.includes('failed to load'), { timeout: 5000 }).catch(() => {});
    const text = await o.$eval('#status', el => el.textContent);
    const drawn = await o.waitForFunction(() => {
      const { canvas } = window.p4.view;
      return canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data.some(v => v > 0);
    }, { timeout: 5000 }).then(() => true, () => false);
    const [menu, stored] = await o.evaluate(() => [document.getElementById('background').value, localStorage.getItem('potlatch4.background')]);
    check('a remembered MapLibre style that does not load at the start shows the message and goes to None, but stays remembered, and the data is drawn', text.startsWith('Mapeak Hike (vector) failed to load') && menu === 'none' && stored === 'mapeak-hike' && drawn, `${text}; ${menu}; ${stored}; ${drawn}`);
    await o.evaluate(() => localStorage.removeItem('potlatch4.background'));
    await o.close();
  }
  /** The whole text of a page opened after `init` runs in it. */
  const startupMessage = async init => {
    const page = await browser.newPage();
    await page.evaluateOnNewDocument(init);
    await page.goto('http://localhost:1422/?bg=none');
    const text = await page.waitForSelector('.startup-message', { timeout: 10000 }).then(() => page.evaluate(() => document.body.innerText.trim())).catch(() => '');
    await page.close();
    return text;
  };
  const noStorage = await startupMessage(() => Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('The operation is insecure.', 'SecurityError'); } }));
  check('with site storage blocked, the page shows only a message that Potlatch 4 needs it', noStorage === 'Potlatch 4 needs to store its settings, but this browser blocks site storage here. Allow cookies and site data for this site, then reload.', noStorage);
  const noWebGL = await startupMessage(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...rest) { return type === 'webgl2' ? null : getContext.call(this, type, ...rest); };
  });
  check('without WebGL 2, the page shows only a message that Potlatch 4 needs it', noWebGL === "Potlatch 4 needs WebGL 2, which this browser doesn't support or has turned off.", noWebGL);
  const fp = await browser.newPage();
  await fp.setRequestInterception(true);
  fp.on('request', request => (/\/(map_features\/roads\.xml|stylesheets\/wireframe\.css)$/.test(request.url()) ? request.respond({ status: 404, body: 'Not found' }) : request.continue()));
  await fp.goto('http://localhost:1422/?fixture=test/fixtures/jerusalem.json&bg=none&zoom=18&lat=31.7770&lon=35.2165');
  const failedStatus = await fp.waitForFunction(() => document.getElementById('status').textContent.includes('Map features'), { timeout: 10000 }).then(() => fp.$eval('#status', el => el.textContent)).catch(() => '');
  await fp.evaluate(() => window.p4.ready());
  await fp.evaluate(() => window.p4.controller.onAlert('Next message'));
  const laterStatus = await fp.$eval('#status', el => el.textContent);
  check('a map features file that fails to load is named in the status bar, and stays there', failedStatus.startsWith('Map features failed to load: map_features/roads.xml: HTTP 404')
    && laterStatus === 'Map features failed to load: map_features/roads.xml: HTTP 404 | Next message', `${failedStatus}; then ${laterStatus}`);
  const ruleset = await fp.waitForFunction(() => window.p4.renderer.ruleset?.choosers.length > 0 && window.p4.renderer.ruleset);
  await fp.select('#stylesheet', 'stylesheets/wireframe.css');
  const styleStatus = await fp.waitForFunction(() => document.getElementById('status').textContent.includes('Stylesheet'), { timeout: 10000 }).then(() => fp.$eval('#status', el => el.textContent)).catch(() => '');
  check('a stylesheet that fails to load is named in the status bar, and the map keeps its stylesheet', styleStatus.startsWith('Stylesheet failed to load: stylesheets/wireframe.css: HTTP 404 | Map features failed to load')
    && await fp.evaluate(r => window.p4.renderer.ruleset === r, ruleset), styleStatus);
  await fp.close();
  const bad = await browser.newPage();
  await bad.setRequestInterception(true);
  bad.on('request', request => (/\/map_features\/roads\.xml$/.test(request.url()) ? request.respond({ status: 200, contentType: 'text/xml', body: '<featureGroup>' }) : request.continue()));
  await bad.goto('http://localhost:1422/?fixture=test/fixtures/jerusalem.json&bg=none&zoom=18&lat=31.7770&lon=35.2165');
  const badStatus = await bad.waitForFunction(() => document.getElementById('status').textContent.includes('Map features'), { timeout: 10000 }).then(() => bad.$eval('#status', el => el.textContent)).catch(() => '');
  check('a map features file that is not XML is named in the status bar', badStatus.startsWith('Map features failed to load: map_features/roads.xml: '), badStatus);
  await bad.close();
} finally {
  if (process.env.COVERAGE) {
    for (const page of [...coverage.pages]) await stopCoverage(page);
    const report = MCR({
      outputDir: 'coverage/browser',
      reports: [['raw', { outputDir: 'raw' }], 'console-summary']
    });
    await report.add(coverage.entries);
    await report.generate();
  }
  await browser.close();
  await server.close();
}
const failed = results.filter(r => !r.ok).length;
console.log(`${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
