#!/usr/bin/env node
/**
 * End-to-end check of interactions in headless Chrome, with real mouse and key events:
 * select a way by clicking it, pan by dragging, zoom with the wheel, and deselect by clicking empty map.
 * Then opens objects from the address as iD does, and checks that a lake larger than the view is filled.
 * Uses offline fixtures and recorded OSM API responses, so it needs no network. Exits non-zero on failure.
 */
import { mkdirSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import { createServer } from 'vite';
import { mockApi } from './mock-api.mjs';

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
  const loaded = await page.evaluate(() => `${window.p4.graph.ways.size} ways, ${window.p4.renderer.hits.length} hit zones, status "${document.getElementById('status').textContent}"`);
  check('found a residential way on screen', !!target, target ? `way ${target.id}` : loaded);
  if (target) {
    await page.mouse.click(mapBox.x + target.x, mapBox.y + target.y);
    await new Promise(r => setTimeout(r, 300));
    const selected = await page.evaluate(() => window.p4.renderer.selection.selected?.id ?? null);
    check('click selects the way', selected === target.id, `selected ${selected}`);
    const hash = await page.evaluate(() => location.hash);
    check('the address follows the selection as id=', hash.startsWith(`#background=none&id=w${target.id}&map=`), hash);
    const info = await page.$eval('#info', el => getComputedStyle(el).display !== 'none' && el.textContent.includes('highway=residential'));
    check('tag panel shows the way', info);
    const link = await page.$eval('#info a', el => `${el.textContent} ${el.href}`);
    check('tag panel heads with a link to the way on openstreetmap.org, without its version', link === `way ${target.id} https://www.openstreetmap.org/way/${target.id}`, link);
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
  const open = async query => {
    const p = await browser.newPage();
    await p.setViewport({ width: 1280, height: 800 });
    const requests = await mockApi(p);
    await p.goto(`http://localhost:1422/${query}`);
    await p.waitForFunction(() => window.p4);
    await p.evaluate(() => window.p4.ready());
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
  await p.evaluate(() => window.p4.view.select(null));
  if (edge) await p.mouse.click(mapBox2.x + edge.x, mapBox2.y + edge.y);
  await new Promise(r => setTimeout(r, 300));
  s = await state(p);
  const panel = await p.evaluate(() => ({ picker: document.querySelector('#info select')?.selectedOptions[0]?.text, link: document.querySelector('#info a')?.textContent, water: document.getElementById('info').textContent.includes('natural=water') }));
  check('clicking an untagged outer way selects the way, and the tag panel shows its multipolygon, as in Potlatch 3', !!edge && s.selected === `way/${edge.way}` && panel.picker === 'Multipolygon' && panel.link === 'relation 9351124' && panel.water, `${edge ? `way ${edge.way}` : 'no untagged outer way on screen'} -> ${s.selected} ${JSON.stringify(panel)}`);
  await p.select('#info select', '0');
  const wayPanel = await p.evaluate(() => ({ link: document.querySelector('#info a')?.textContent, water: document.getElementById('info').textContent.includes('natural=water') }));
  check('the tag panel drop-down switches to the way', !!edge && wayPanel.link === `way ${edge.way}` && !wayPanel.water, JSON.stringify(wayPanel));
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
  await p.evaluate(() => window.p4.view.select(null));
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
} finally {
  await browser.close();
  await server.close();
}
const failed = results.filter(r => !r.ok).length;
console.log(`${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
