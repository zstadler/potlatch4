#!/usr/bin/env node
/**
 * End-to-end check of interactions in headless Chrome, with real mouse and key events:
 * select a way by clicking it, pan by dragging empty map, zoom with the wheel, and deselect by clicking empty map.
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
  await p.evaluate(() => window.p4.controller.select([]));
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
  const info = await p.evaluate(() => document.getElementById('info').style.display);
  check('the tag panel closes when nothing is selected', info === 'none', info);

  const poiAt = await freeNear({ x: 700, y: 500 });
  await click(poiAt);
  await click(poiAt);
  e = await edit();
  check('a double click on empty map adds a POI, as in Potlatch 3', e.state === 'SelectedPOINode' && e.ways.length === 0 && e.nodes === 1, JSON.stringify(e));
  await key('Delete');
  e = await edit();
  check('Delete deletes the selected POI', e.state === 'NoSelection' && e.nodes === 0, JSON.stringify(e));

  const d1 = await freeNear({ x: 300, y: 600 });
  const d2 = await freeNear({ x: d1.x + 60, y: d1.y });
  const d3 = await freeNear({ x: d1.x + 120, y: d1.y });
  await click(d1);
  await click(d2);
  await click(d3);
  await key('Backspace');
  e = await edit();
  check('Backspace while drawing takes back the last node', e.state === 'DrawWay' && e.ways.length === 1 && e.ways[0].length === 2 && e.nodes === 2, JSON.stringify(e));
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
  check('while a node is dragged, only its ways are redrawn, on their own layer', during.way && during.node && during.draws.filter(d => d === 'main').length === 1 && during.draws.filter(d => d === 'drag').length >= 4, JSON.stringify(during));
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
  const [m2, m3] = [await at(nodes0[2]), await at(nodes0[3])];
  const len = Math.hypot(m3.x - m2.x, m3.y - m2.y);
  let st = await shiftClickEmpty({ x: (m2.x + m3.x) / 2 + 30 * (m2.y - m3.y) / len, y: (m2.y + m3.y) / 2 + 30 * (m3.x - m2.x) / len });
  const bent = await wayNodes(way);
  check('Shift+click on empty map with a node selected adds a node there to the middle of the nearest segment', st === 'SelectedWay' && bent.length === nodes0.length + 1 && bent[3] < 0, JSON.stringify({ st, bent }));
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
  await key('Delete', true);
  const kept = await p.evaluate(n => window.p4.graph.nodes.get(n).deleted, nodes0[2]);
  check('deleting the old way then keeps the node the new way uses, so the upload has no missing node', !kept);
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
    while (stacks.redoActions.length > 0) await press(true);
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
  await click(await freeNear({ x: 900, y: 600 }));
  await click(await freeNear({ x: 960, y: 600 }));
  pairs = await balancedUndoRedo();
  check('so does it in the middle of drawing a way', pairs.failed.length === 0 && pairs.backAtTop && pairs.tested > 100, JSON.stringify(pairs));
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
  await p.close();
} finally {
  await browser.close();
  await server.close();
}
const failed = results.filter(r => !r.ok).length;
console.log(`${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
