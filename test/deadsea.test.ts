import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadNestedCSS, RuleSet } from '../src/mapcss/ruleset';
import { Graph } from '../src/osm/model';
import { multipolygonRings } from '../src/osm/multipolygon';
import { mercator, Renderer } from '../src/render/renderer';

/** Read a recorded OSM API response from test/fixtures. */
function fixture(name: string): { elements: never[] } {
  return JSON.parse(readFileSync(new URL(`fixtures/${name}.json`, import.meta.url), 'utf8'));
}

/** A renderer with potlatch.css, set directly since setRuleset loads icons through the DOM. */
async function renderer(graph: Graph): Promise<Renderer> {
  const css = await loadNestedCSS('stylesheets/potlatch.css', async url => readFileSync(new URL(`../public/${url}`, import.meta.url), 'utf8'));
  const rs = new RuleSet();
  rs.parse(css);
  const r = new Renderer(graph);
  (r as unknown as { ruleset: RuleSet }).ruleset = rs;
  return r;
}

describe('Dead Sea, a lake relation larger than the view (recorded data)', () => {
  it('is incomplete after a map download of the shore, so it has no closed ring to fill', async () => {
    const g = new Graph();
    g.loadJSON(fixture('deadsea-map'));
    const rel = g.relations.get(9351124)!;
    expect(rel.members.filter(m => g.ways.has(m.ref)).length).toBeLessThan(rel.members.length);
    expect(multipolygonRings(rel)).toEqual([]);
    expect((await renderer(g)).fillsArea(rel, 16)).toBe(true);
  });

  it('closes into one ring once the whole relation is loaded on top', () => {
    const g = new Graph();
    g.loadJSON(fixture('deadsea-map'));
    g.loadJSON(fixture('deadsea-relation-9351124'));
    const rel = g.relations.get(9351124)!;
    expect(rel.members.every(m => g.ways.has(m.ref))).toBe(true);
    const polys = multipolygonRings(rel);
    expect(polys).toHaveLength(1);
    expect(polys[0].outer[0]).toBe(polys[0].outer[polys[0].outer.length - 1]);
  });

  it('keeps the relation members that purging is told to keep', () => {
    const g = new Graph();
    g.loadJSON(fixture('deadsea-relation-9351124'));
    const rel = g.relations.get(9351124)!;
    const members = rel.findMembersByRole('outer');
    g.purgeOutside([{ west: 35.56, south: 31.61, east: 35.57, north: 31.62 }], new Set(members));
    expect(multipolygonRings(rel)).toHaveLength(1);
    g.purgeOutside([{ west: 35.56, south: 31.61, east: 35.57, north: 31.62 }]);
    expect(multipolygonRings(rel)).toEqual([]);
  });

  it('writes its name once at zoom 10, not once per member way', async () => {
    const g = new Graph();
    g.loadJSON(fixture('deadsea-relation-9351124'));
    const r = await renderer(g);
    const written: string[] = [];
    const ctx = new Proxy({}, {
      get: (_, k) => (k === 'fillText' ? (text: string) => written.push(text) : k === 'measureText' ? () => ({ width: 10 }) : () => {}),
      set: () => true
    }) as unknown as CanvasRenderingContext2D;
    (globalThis as Record<string, unknown>).Path2D ??= class { constructor() { return new Proxy(this, { get: () => () => {} }); } };
    const [centerX, centerY] = mercator(35.5, 31.5);
    r.draw(ctx, { width: 1000, height: 800, centerX, centerY, worldSize: 512 * 2 ** 9, zoom: 10 });
    expect(written.filter(t => t === g.relations.get(9351124)!.tags.name)).toHaveLength(1);
  });
});
