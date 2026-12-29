import { describe, expect, it } from 'vitest';
import { Graph } from '../src/osm/model';
import { joinWays, multipolygonMembers, multipolygonRings } from '../src/osm/multipolygon';

/** Build a graph from nodes given as id: [lon, lat], ways as id: node ids, and one multipolygon relation. */
function build(nodes: Record<number, [number, number]>, ways: Record<number, number[]>, members: [number, string][]): Graph {
  const g = new Graph();
  g.loadJSON({ elements: [
    ...Object.entries(nodes).map(([id, [lon, lat]]) => ({ type: 'node', id: Number(id), lon, lat })),
    ...Object.entries(ways).map(([id, nds]) => ({ type: 'way', id: Number(id), nodes: nds })),
    { type: 'relation', id: 100, tags: { type: 'multipolygon', landuse: 'forest' }, members: members.map(([ref, role]) => ({ type: 'way', ref, role })) }
  ] as never[] });
  return g;
}

/** Square ring node ids around (x, y) with half-size r, ids starting at `id`. */
function square(id: number, x: number, y: number, r: number): Record<number, [number, number]> {
  return { [id]: [x - r, y - r], [id + 1]: [x + r, y - r], [id + 2]: [x + r, y + r], [id + 3]: [x - r, y + r] };
}

const ring = (id: number) => [id, id + 1, id + 2, id + 3, id];

describe('multipolygon assembly', () => {
  it('joins ways into one sequence, reversing where needed', () => {
    const g = build({ 1: [0, 0], 2: [1, 0], 3: [1, 1], 4: [0, 1] }, { 10: [1, 2], 11: [3, 2], 12: [3, 4, 1] }, []);
    const seqs = joinWays([g.ways.get(10)!, g.ways.get(11)!, g.ways.get(12)!]);
    expect(seqs).toHaveLength(1);
    expect(seqs[0].nodes.map(n => n.id)).toEqual([1, 2, 3, 4, 1]);
  });

  it('joins ways that come before the first way, in either direction', () => {
    const g = build({ 1: [0, 0], 2: [1, 0], 3: [1, 1], 4: [0, 1] }, { 10: [2, 3], 11: [1, 2], 12: [1, 4] }, []);
    const seqs = joinWays([g.ways.get(10)!, g.ways.get(11)!, g.ways.get(12)!]);
    expect(seqs.map(s => [s.ways.map(w => w.id), s.nodes.map(n => n.id)])).toEqual([[[12, 11, 10], [4, 1, 2, 3]]]);
  });

  it('gives each inner ring only to the outer that contains it', () => {
    const g = build({ ...square(1, 0, 0, 2), ...square(5, 0, 0, 1), ...square(11, 10, 0, 2), ...square(15, 10, 0, 1) },
      { 20: ring(1), 21: ring(5), 22: ring(11), 23: ring(15) }, [[20, 'outer'], [21, 'inner'], [22, 'outer'], [23, 'inner']]);
    const polys = multipolygonRings(g.relations.get(100)!);
    expect(polys).toHaveLength(2);
    expect(polys.map(p => p.inners.length)).toEqual([1, 1]);
    expect(polys[0].inners[0][0].id).toBe(5);
    expect(polys[1].inners[0][0].id).toBe(15);
  });

  it('gives an inner ring that no outer contains to the first it overlaps, and leaves out one that lies in none', () => {
    const g = build({ ...square(1, 0, 0, 2), ...square(5, 2, 0, 1), ...square(9, 9, 9, 1) }, { 20: ring(1), 21: ring(5), 22: ring(9) }, [[20, 'outer'], [21, 'inner'], [22, 'inner']]);
    expect(multipolygonRings(g.relations.get(100)!).map(p => p.inners.map(i => i[0].id))).toEqual([[5]]);
  });

  it('assembles an outer ring split over several ways, and counts an empty role as outer', () => {
    const g = build(square(1, 0, 0, 1), { 20: [1, 2], 21: [2, 3], 22: [3, 4, 1] }, [[20, 'outer'], [21, ''], [22, 'outer']]);
    const polys = multipolygonRings(g.relations.get(100)!);
    expect(polys).toHaveLength(1);
    expect(polys[0].outer.map(n => n.id)).toEqual([1, 2, 3, 4, 1]);
  });

  it('keeps an island inside a hole as its own polygon', () => {
    const g = build({ ...square(1, 0, 0, 3), ...square(5, 0, 0, 2), ...square(9, 0, 0, 1) },
      { 20: ring(1), 21: ring(5), 22: ring(9) }, [[20, 'outer'], [21, 'inner'], [22, 'outer']]);
    const polys = multipolygonRings(g.relations.get(100)!);
    expect(polys).toHaveLength(2);
    expect(polys[0].inners).toHaveLength(1);
    expect(polys[1].inners).toHaveLength(0);
  });

  it('leaves out rings that do not close because a member is not loaded', () => {
    const g = build(square(1, 0, 0, 1), { 20: [1, 2, 3] }, [[20, 'outer'], [21, 'outer']]);
    expect(multipolygonRings(g.relations.get(100)!)).toEqual([]);
  });
});

describe('What to make a multipolygon of (Potlatch 3 ControllerState.multipolygonMembers)', () => {
  /** The outer way, inner ways and relation for the ways with these ids, as ids. */
  const members = (g: Graph, ...ids: number[]) => {
    const m = multipolygonMembers(ids.map(id => g.ways.get(id)!));
    return m && [m.outer.id, m.inners.map(w => w.id), m.relation?.id];
  };
  /** A large square 20, squares 21 and 22 in it, a square 23 in 21, and a square 24 far away, in a multipolygon of `list`. */
  const squares = (...list: [number, string][]) => build(
    { ...square(1, 0, 0, 10), ...square(5, -5, 0, 3), ...square(9, 5, 0, 3), ...square(13, -5, 0, 1), ...square(17, 50, 0, 20) },
    { 20: ring(1), 21: ring(5), 22: ring(9), 23: ring(13), 24: ring(17) }, list
  );

  it('takes the largest area with others in it, whatever the order, and leaves out those outside', () => {
    const g = squares();
    expect([members(g, 20, 21, 22), members(g, 22, 21, 20), members(g, 21, 24, 20)]).toEqual([[20, [21, 22], undefined], [20, [22, 21], undefined], [20, [21], undefined]]);
    expect([members(g, 21, 22), members(g, 20), members(g)]).toEqual([null, null, null]);
  });

  it('adds to the multipolygon that one of the ways is the outer way of, but only new holes', () => {
    const g = squares([20, 'outer'], [21, 'inner']);
    expect([members(g, 21, 22, 20), members(g, 20, 21), members(g, 24, 22, 20)]).toEqual([[20, [22], 100], null, [20, [22], 100]]);
  });

  it('makes a new one around the outer way of another one', () => {
    const g = squares([21, 'outer'], [23, 'inner']);
    expect(members(g, 20, 21)).toEqual([20, [21], undefined]);
  });

  it('finds a hole whose first node is on the outer way, but not an area with only nodes of that way', () => {
    const g = build({ ...square(1, 0, 0, 10), 5: [0, 0], 6: [5, 0] }, { 20: ring(1), 21: [3, 5, 6, 3], 22: [1, 2, 3, 1] }, []);
    expect([members(g, 20, 21), members(g, 21, 20), members(g, 20, 22)]).toEqual([[20, [21], undefined], [20, [21], undefined], null]);
  });
});
