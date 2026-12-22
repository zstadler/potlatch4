import puppeteer from 'puppeteer-core';
import { createServer } from 'vite';
const server = await createServer({ server: { port: 1424, strictPort: true }, logLevel: 'error' });
await server.listen();
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'] });
const p = await browser.newPage();
await p.setViewport({ width: 1280, height: 800 });
await p.goto('http://localhost:1424/?fixture=big.tmp.json&bg=none&zoom=15&lat=31.8150&lon=35.2470');
await p.waitForFunction(() => window.p4);
await p.evaluate(() => window.p4.ready());
const box = await (await p.$('#map')).boundingBox();
const target = await p.evaluate(() => {
  const { graph, view, renderer, controller } = window.p4;
  for (const w of graph.ways.values()) {
    if (!w.tags.highway || w.nodes.length < 4) continue;
    const q = view.map.project([w.nodes[1].lon, w.nodes[1].lat]);
    if (Math.abs(q.x - 640) < 200 && Math.abs(q.y - 385) < 150) {
      controller.select([w]);
      return { id: w.id, node: w.nodes[1].id };
    }
  }
});
await new Promise(r => setTimeout(r, 1500));
const pt = await p.evaluate(t => {
  const n = window.p4.graph.nodes.get(t.node);
  const q = window.p4.view.map.project([n.lon, n.lat]);
  window.times = [];
  const r = window.p4.renderer;
  const draw = r.draw.bind(r);
  r.draw = (ctx, v, d) => { const t0 = performance.now(); draw(ctx, v, d); window.times.push([d ? 'drag' : 'main', Math.round(performance.now() - t0)]); };
  return { x: q.x, y: q.y, hit: window.p4.renderer.hitTest(q.x, q.y)?.id, ways: window.p4.graph.ways.size, hits: window.p4.renderer.hits.length };
}, target);
for (let i = 0; i < 6; i++) { await p.evaluate(() => window.p4.view.redraw()); await new Promise(r => setTimeout(r, 300)); }
console.log('plain redraws', JSON.stringify(await p.evaluate(() => window.times.splice(0))));
await p.mouse.move(box.x + pt.x, box.y + pt.y);
await p.mouse.down();
const t0 = Date.now();
for (let i = 1; i <= 20; i++) { await p.mouse.move(box.x + pt.x + i * 3, box.y + pt.y + i * 2); await p.evaluate(() => new Promise(r => requestAnimationFrame(r))); }
const t1 = Date.now();
await p.mouse.up();
await new Promise(r => setTimeout(r, 1500));
const times = await p.evaluate(() => window.times);
console.log(`20 moves in ${t1 - t0} ms`, JSON.stringify(times));
const state = await p.evaluate(() => window.p4.controller.state.constructor.name);
console.log(state);
await browser.close(); await server.close();
