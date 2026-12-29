import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { circularise, distanceFromWay, intersects, parallel, quadrilateralise, simplify, straighten } from '../src/edit/shapes';
import { UndoStack, type Perform } from '../src/osm/actions';
import { Graph, type Node, type Way } from '../src/osm/model';

/** Degrees per unit of the test shapes, about a metre. */
const UNIT = 1e-5;

/** A graph with an undo stack, and functions that make nodes and ways in units from a place at 60 degrees north. */
function setup(lat = 60) {
  const graph = new Graph();
  const undo = new UndoStack();
  const done: Perform = a => { a.doAction(); };
  const node = (x: number, y: number, tags = {}): Node => graph.createNode(tags, lat + y * UNIT * Math.cos(lat * Math.PI / 180), 30 + x * UNIT, done);
  /** A way through places or nodes; an area when `closed`. */
  const way = (points: ([number, number] | Node)[], closed = false): Way => {
    const nodes = points.map(p => (Array.isArray(p) ? node(...p) : p));
    return graph.createWay({}, closed ? [...nodes, nodes[0]] : nodes, done);
  };
  const create = (tags: Record<string, string>, la: number, lo: number, p: Perform) => graph.createNode(tags, la, lo, p);
  return { graph, undo, node, way, create, done };
}

/** A node's place in units. */
const place = (n: Node, lat = 60) => [(n.lon - 30) / UNIT, (n.lat - lat) / UNIT / Math.cos(lat * Math.PI / 180)].map(d => Math.round(d * 10) / 10 + 0);
const everywhere = () => true;

/** The largest angle in degrees by which an area's corners are off from 90 degrees, and those that are nearly straight from 180. */
function offRight(way: Way): number[] {
  const nodes = way.nodes.slice(0, -1);
  const angles = nodes.map((b, i) => {
    const a = nodes[(i + nodes.length - 1) % nodes.length];
    const c = nodes[(i + 1) % nodes.length];
    return Math.abs(Math.atan2(a.latp - b.latp, a.lon - b.lon) - Math.atan2(c.latp - b.latp, c.lon - b.lon)) * 180 / Math.PI;
  });
  const off = (targets: number[]) => angles.map(a => Math.min(...targets.map(t => Math.abs(a - t))));
  return [Math.max(...off([90, 270]).filter(o => o < 45)), Math.max(0, ...off([180]).filter(o => o < 45))];
}

describe('Straighten (Potlatch 3 Straighten)', () => {
  it('deletes the spare nodes on the screen and moves the others onto the line', () => {
    const { graph, undo, node, way, done } = setup();
    const [tagged, junction, offScreen, member] = [node(20, 5, { barrier: 'gate' }), node(40, -5), node(60, 5), node(80, 5)];
    way([junction, [40, 50]]);
    graph.createRelation({}, [{ type: 'node', ref: member.id, role: 'stop' }], done);
    const w = way([[0, 0], [10, 3], tagged, junction, [50, 1], offScreen, member, [100, 0]]);
    const ends = [w.nodes[0], w.nodes[7]];
    expect(straighten(w, n => n !== offScreen, undo.addAction)).toBe(true);
    expect(w.nodes).toEqual([ends[0], tagged, junction, offScreen, member, ends[1]]);
    expect(w.nodes.map(n => place(n))).toEqual([[0, 0], [20, 0], [40, 0], [60, 0], [80, 0], [100, 0]]);
  });

  it('changes nothing when a node is more than 50 metres off, at any latitude, or the ends are at one place', () => {
    for (const [lat, x] of [[0, 0], [60, 0]]) {
      const { undo, way } = setup(lat);
      const metre = 1 / Math.cos(lat * Math.PI / 180) / 1.112;
      expect([straighten(way([[x, 0], [100, 51 * metre], [200, 0]]), everywhere, undo.addAction), undo.canUndo()]).toEqual([false, false]);
      expect(straighten(way([[x, 0], [100, 49 * metre], [200, 0]]), everywhere, undo.addAction)).toBe(true);
    }
    const { undo, way } = setup();
    expect([straighten(way([[0, 0], [10, 10], [0, 0]]), everywhere, undo.addAction), undo.canUndo()]).toEqual([false, false]);
  });

  it('leaves areas, and ways that are straight already', () => {
    const { undo, node, way } = setup();
    expect(straighten(way([[0, 0], [10, 0], [10, 10]], true), everywhere, undo.addAction)).toBe(true);
    expect(straighten(way([[0, 0], [10, 7]]), everywhere, undo.addAction)).toBe(true);
    expect(straighten(way([[0, 0], node(10, 0, { barrier: 'gate' }), [20, 0]]), everywhere, undo.addAction)).toBe(true);
    expect(undo.canUndo()).toBe(false);
  });
});

describe('Make circular (Potlatch 3 Circularise)', () => {
  /** The distances of an area's nodes from a place, in units, and the turns between them, in degrees, clockwise. */
  const measure = (w: Way, x: number, y: number) => {
    const places = w.nodes.map(n => [(n.lon - 30) / UNIT - x, (n.lat - 60) / UNIT / Math.cos(Math.PI / 3) - y]);
    const angles = places.map(p => Math.atan2(p[0], p[1]) * 180 / Math.PI);
    return { radii: places.map(p => Math.hypot(...p)), turns: angles.slice(1).map((a, i) => ((a - angles[i] + 540) % 360) - 180) };
  };

  it('puts a square on a circle around its middle, with a node at least every 30 degrees, in both directions', () => {
    for (const corners of [[[0, 0], [0, 100], [100, 100], [100, 0]], [[0, 0], [100, 0], [100, 100], [0, 100]]] as [number, number][][]) {
      const { undo, way, create } = setup();
      const w = way(corners, true);
      const old = w.nodes.slice(0, 4);
      const { clockwise } = w;
      circularise(w, create, undo.addAction);
      const { radii, turns } = measure(w, 50, 50);
      expect(Math.max(...radii.map(r => Math.abs(r - 50 * Math.SQRT2)))).toBeLessThan(0.1);
      expect([w.nodes.length >= 17, w.isArea(), w.clockwise, old.every(n => w.nodes.includes(n))]).toEqual([true, true, clockwise, true]);
      expect(turns.every(t => (clockwise ? t : -t) > 9 && Math.abs(t) < 31)).toBe(true);
    }
  });

  it('places a corner that is at the centre between its neighbours, and adds no nodes where the outline turns back', () => {
    const { undo, way, create } = setup();
    const w = way([[0, 0], [0, 200], [100, 200], [100, 100], [200, 100], [200, 0]], true);
    const inner = w.nodes[3];
    circularise(w, create, undo.addAction);
    const { radii } = measure(w, 100, 100);
    expect(Math.max(...radii) - Math.min(...radii)).toBeLessThan(0.2);
    expect(place(inner)[0]).toBeCloseTo(place(inner)[1], 0);
    expect(w.nodes.length).toBeLessThan(20);
    const star = way([[0, 0], [50, 100], [40, 20], [100, 60], [100, 0]], true);
    circularise(star, create, undo.addAction);
    expect(star.nodes.length).toBeLessThan(24);
  });

  it('leaves lines and areas of two nodes', () => {
    const { undo, node, way, create } = setup();
    circularise(way([[0, 0], [10, 0], [10, 10]]), create, undo.addAction);
    circularise(way([node(0, 0), node(5, 5)], true), create, undo.addAction);
    expect(undo.canUndo()).toBe(false);
  });
});

describe('Make right-angled (Potlatch 3 Quadrilateralise)', () => {
  it('makes the corners of a skewed L right-angled, and keeps a nearly straight one straight', () => {
    const { undo, way } = setup();
    const w = way([[0, 0], [2, 200], [100, 203], [99, 100], [150, 101], [200, 100], [201, -2]], true);
    expect(quadrilateralise(w, undo.addAction)).toBe(true);
    expect(w.nodes.length).toBe(8);
    expect(offRight(w)[0]).toBeLessThan(0.01);
    expect(offRight(w)[1]).toBeLessThan(0.02);
  });

  it('changes nothing when it does not work out, or for a line, and does not move nodes that are right already', () => {
    const { undo, way } = setup();
    expect(quadrilateralise(way([[0, 0], [100, 173], [200, 0]], true), undo.addAction)).toBe(false);
    expect(quadrilateralise(way([[0, 0], [100, 10], [100, 100]]), undo.addAction)).toBe(false);
    expect(quadrilateralise(way([[0, 0], [0, 100], [100, 100], [100, 0]], true), undo.addAction)).toBe(true);
    expect(undo.canUndo()).toBe(false);
  });

  it('keeps nodes of an area that are at one place at real places', () => {
    const { undo, way } = setup();
    const w = way([[0, 0], [0, 100], [0, 100], [100, 103], [100, 0]], true);
    quadrilateralise(w, undo.addAction);
    expect(w.nodes.every(n => place(n).every(d => d > -20 && d < 120))).toBe(true);
  });

  it('succeeds for buildings that Potlatch 3 gives up on when they are nearly there', () => {
    const { undo } = setup();
    const g = new Graph();
    g.loadJSON(JSON.parse(readFileSync(new URL('fixtures/jerusalem.json', import.meta.url), 'utf8')));
    for (const id of [157749704, 159083865, 159143755, 159155849]) {
      const w = g.ways.get(id)!;
      expect([id, quadrilateralise(w, undo.addAction)]).toEqual([id, true]);
      const [right, straight] = offRight(w);
      expect([id, right < 0.05, straight < 2]).toEqual([id, true, true]);
    }
  });
});

describe('Parallel way (Potlatch 3 Parallelise)', () => {
  /** The places of a way parallel to `w`, in units, at an offset in units. */
  const at = (w: Way, offset: number) => parallel(w)(offset * UNIT).map(p => place(p as Node));

  it('puts the ends beside the ends of a way, and the corners where the parallel lines cross', () => {
    const { way } = setup();
    const w = way([[0, 0], [100, 0], [100, 100], [100, 200]]);
    expect(at(w, 10)).toEqual([[0, 10], [90, 10], [90, 100], [90, 200]]);
    expect(at(w, -10)).toEqual([[0, -10], [110, -10], [110, 100], [110, 200]]);
    expect(at(w, 0)).toEqual(w.nodes.map(n => place(n)));
  });

  it('makes an area larger or smaller all round, without its closing node', () => {
    const { way } = setup();
    const w = way([[0, 0], [100, 0], [100, 100], [0, 100]], true);
    expect(at(w, 10)).toEqual([[10, 10], [90, 10], [90, 90], [10, 90]]);
    expect(at(w, -10)).toEqual([[-10, -10], [110, -10], [110, 110], [-10, 110]]);
  });

  it('measures the distance to the nearest line, node or corner, negative on the right', () => {
    const { node, way } = setup();
    const w = way([[0, 0], [100, 0], [100, 100]]);
    const sharp = way([[0, 0], [100, 0], [0, 50]]);
    const distance = (x: number, y: number, of = w) => {
      const n = node(x, y);
      return Math.round(distanceFromWay(of, n.lon, n.latp) / UNIT * 10) / 10;
    };
    expect([distance(50, 10), distance(50, -10), distance(90, 50), distance(120, 50), distance(-30, 40), distance(103, -4)]).toEqual([10, -10, 10, -20, 50, -5]);
    expect([distance(150, 10, sharp), distance(150, -10, sharp)]).toEqual([-51, -51]);
  });
});

describe('Whether a way is in a box (Potlatch 3 Way.intersects)', () => {
  it('finds nodes in it and lines through it, also straight up and across, but not an area around it', () => {
    const { node, way } = setup();
    const [low, high] = [node(0, 0), node(100, 100)];
    const inBox = (points: [number, number][], closed = false) => intersects(way(points, closed), low.lon, low.latp, high.lon, high.latp);
    expect([inBox([[50, 50], [200, 50]]), inBox([[-50, 50], [150, 60]]), inBox([[50, -50], [50, 150]]), inBox([[-50, 50], [150, 50]]), inBox([[-10, 50], [50, 110]]), inBox([[50, 50]])]).toEqual([true, true, true, true, true, true]);
    expect([inBox([[-50, 90], [50, 190]]), inBox([[-50, -50], [-50, 150]]), inBox([[-50, 150], [150, 150]]), inBox([[110, 50], [200, 50]]), inBox([[-100, 50], [-10, 50]]), inBox([[-10, -10], [110, -10], [110, 110], [-10, 110]], true)]).toEqual([false, false, false, false, false, false]);
  });
});

describe('Simplify (Potlatch 3 Simplify)', () => {
  it('deletes spare nodes on the screen that are close to the line without them', () => {
    const { graph, undo, node, way, done } = setup();
    const [tagged, junction, offScreen, member] = [node(20, 1, { barrier: 'gate' }), node(40, 1), node(60, 1), node(80, 1)];
    way([junction, [40, 50]]);
    graph.createRelation({}, [{ type: 'node', ref: member.id, role: 'stop' }], done);
    const w = way([[0, 0], [10, 1], tagged, junction, [50, 1], offScreen, member, [90, 1], [100, 0], [100, 50], [101, 60], [100, 100]]);
    expect(simplify(w, n => n !== offScreen, 3 * UNIT, undo.addAction)).toBe(true);
    expect(w.nodes.map(n => place(n))).toEqual([[0, 0], [20, 1], [40, 1], [60, 1], [80, 1], [100, 0], [100, 100]]);
  });

  it('keeps the corners of an area, and never leaves it with fewer than three', () => {
    const { undo, way } = setup();
    const w = way([[0, 0], [50, 1], [100, 0], [100, 100], [0, 100]], true);
    expect([simplify(w, everywhere, 5 * UNIT, undo.addAction), w.nodes.length, w.isArea()]).toEqual([true, 5, true]);
    const shed = way([[0, 0], [3, 0], [3, 3], [0, 3]], true);
    expect([simplify(shed, everywhere, 5 * UNIT, undo.addAction), shed.nodes.length]).toEqual([false, 5]);
    const triangle = way([[0, 0], [100, 0], [100, 100]], true);
    expect([simplify(triangle, everywhere, 5 * UNIT, undo.addAction), triangle.nodes.length]).toEqual([true, 4]);
  });

  it('leaves a way of two nodes', () => {
    const { undo, way } = setup();
    expect([simplify(way([[0, 0], [10, 0]]), everywhere, 1, undo.addAction), undo.canUndo()]).toEqual([true, false]);
  });
});
