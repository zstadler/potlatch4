import { CompositeUndoableAction, type Perform } from '../osm/actions';
import type { Node, Way } from '../osm/model';

/** A place, or a direction, in degrees of longitude and of latitude in Mercator projection, which keeps angles. */
interface Point {
  x: number;
  y: number;
}

/** Creates a node, for shapes that need more of them. */
type CreateNode = (tags: Record<string, string>, lat: number, lon: number, performAction: Perform) => Node;

/** A way is too bendy to straighten when a node is further than this from the straight line, in metres. */
const MAX_BEND = 50;
/** OSM keeps 7 decimals, so moving a node by less than half of the last one changes nothing. */
const PRECISION = 5e-8;
/** Steps of `quadrilateralise`, and the score at which all corners are right enough (Potlatch 3 Quadrilateralise). */
const NUM_STEPS = 1000;
const TOLERANCE = 1e-8;
/** A score that is good enough when it can't be improved: right angles are within 0.03 degrees, and straight ones within 2. */
const CLOSE_ENOUGH = 1e-3;

/** The place of a node. */
const at = (n: Node): Point => ({ x: n.lon, y: n.latp });
/** The direction from `b` to `a`, of length 1, or 0 when they are at the same place. */
const direction = (a: Point, b: Point): Point => {
  const length = Math.hypot(a.x - b.x, a.y - b.y) || 1;
  return { x: (a.x - b.x) / length, y: (a.y - b.y) / length };
};
/** Latitude from Mercator projection (Potlatch 3 Node.latp2lat). */
export const latp2lat = (latp: number) => 180 / Math.PI * (2 * Math.atan(Math.exp(latp * Math.PI / 180)) - Math.PI / 2);

/** Move a node, unless it is there already. */
function move(node: Node, to: Point, performAction: Perform): void {
  const lat = latp2lat(to.y);
  if (Math.abs(lat - node.lat) >= PRECISION || Math.abs(to.x - node.lon) >= PRECISION) node.setLatLon(lat, to.x, performAction);
}

/** Whether a node of `way` can go: untagged, and in no other way or relation, where Potlatch 3 also deletes members of relations. */
function isSpare(node: Node): boolean {
  return !node.hasTags() && node.parents.size === 1;
}

/**
 * Make a way straight between its ends: delete its spare nodes on the screen, and move the others onto the line.
 * Returns false when the way is too bendy, or its ends are at the same place (Potlatch 3 Straighten).
 */
export function straighten(way: Way, onScreen: (node: Node) => boolean, performAction: Perform): boolean {
  if (way.nodes.length < 3 || way.isArea()) return true;
  const first = way.nodes[0];
  const last = way.nodes[way.nodes.length - 1];
  const [a, b] = [at(first), at(last)];
  const between = [...new Set(way.nodes)].filter(n => n !== first && n !== last);
  const onLine = (n: Node): Point => {
    const p = at(n);
    const u = ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / ((b.x - a.x) ** 2 + (b.y - a.y) ** 2);
    return { x: a.x + u * (b.x - a.x), y: a.y + u * (b.y - a.y) };
  };
  const metres = 111200 * Math.cos(first.lat * Math.PI / 180);
  for (const n of between) {
    const p = onLine(n);
    if (!(Math.hypot(p.x - n.lon, p.y - n.latp) * metres <= MAX_BEND)) return false;
  }
  const action = new CompositeUndoableAction('Straighten');
  for (const n of between) {
    if (isSpare(n) && onScreen(n)) n.remove(action.push);
    else move(n, onLine(n), action.push);
  }
  performAction(action);
  return true;
}

/**
 * Make an area round: move its nodes to their average distance from the centre, and add nodes where they are more than
 * 20 degrees apart (Potlatch 3 Circularise). Potlatch 3 counts the first node twice in the centre, loses a node that is
 * at the centre, as the inner corner of an L can be, and adds a whole circle of nodes where the outline turns back.
 */
export function circularise(way: Way, createNode: CreateNode, performAction: Perform): void {
  if (!way.isArea() || way.nodes.length < 4) return;
  const nodes = way.nodes.slice(0, -1);
  const points = nodes.map(at);
  const centre = { x: points.reduce((sum, p) => sum + p.x, 0) / points.length, y: points.reduce((sum, p) => sum + p.y, 0) / points.length };
  const distance = (p: Point) => Math.hypot(p.x - centre.x, p.y - centre.y);
  const radius = points.reduce((sum, p) => sum + distance(p), 0) / points.length;
  /** The point of the circle at an angle clockwise from north. */
  const onCircle = (angle: number): Point => ({ x: centre.x + radius * Math.sin(angle * Math.PI / 180), y: centre.y + radius * Math.cos(angle * Math.PI / 180) });
  const angles = points.map((p, i) => {
    let d = direction(p, centre);
    if (distance(p) < radius * 0.01) {
      const [before, after] = [points[(i + points.length - 1) % points.length], points[(i + 1) % points.length]].map(q => direction(q, centre));
      d = { x: before.x + after.x, y: before.y + after.y };
    }
    return Math.atan2(d.x, d.y) * 180 / Math.PI;
  });
  const turn = way.clockwise ? 1 : -1;
  const action = new CompositeUndoableAction('Circularise');
  let index = 0;
  nodes.forEach((n, i) => {
    move(n, onCircle(angles[i]), action.push);
    index++;
    let gap = (angles[(i + 1) % angles.length] - angles[i]) * turn;
    while (gap <= -180) gap += 360;
    while (gap > 180) gap -= 360;
    for (let step = 20; step < gap - 10; step += 20) {
      const p = onCircle(angles[i] + step * turn);
      way.insertNode(index, createNode({}, latp2lat(p.y), p.x, action.push), action.push);
      index++;
    }
  });
  performAction(action);
}

/**
 * Make the corners of an area right-angled, leaving nearly straight ones straight. Returns false, changing nothing, when
 * that does not work out. Potlatch 3 also gives up when the last steps make corners that are close enough a little worse
 * (Potlatch 3 Quadrilateralise).
 */
export function quadrilateralise(way: Way, performAction: Perform): boolean {
  if (!way.isArea()) return false;
  const nodes = way.nodes.slice(0, -1);
  let points = nodes.map(at);
  const n = points.length;
  /** How far the corners are from 0, 90 and 180 degrees, added up. */
  const score = () => points.reduce((sum, b, i) => {
    const p = direction(points[(i + n - 1) % n], b);
    const q = direction(points[(i + 1) % n], b);
    const cosine = p.x * q.x + p.y * q.y;
    return sum + 2 * Math.min(Math.abs(cosine - 1), Math.abs(cosine), Math.abs(cosine + 1));
  }, 0);
  /** Move each corner towards its neighbours, or away from them, depending on its angle. */
  const step = () => points.map((b, i) => {
    const a = points[(i + n - 1) % n];
    const c = points[(i + 1) % n];
    const p = direction(a, b);
    const q = direction(c, b);
    let cosine = p.x * q.x + p.y * q.y;
    if (cosine < -Math.SQRT1_2) cosine += 1;
    const v = direction({ x: p.x + q.x, y: p.y + q.y }, { x: 0, y: 0 });
    const length = 0.1 * cosine * (Math.hypot(a.x - b.x, a.y - b.y) + Math.hypot(c.x - b.x, c.y - b.y));
    return { x: b.x + v.x * length, y: b.y + v.y * length };
  });
  let last = score();
  for (let i = 0; i < NUM_STEPS && last >= TOLERANCE; i++) {
    const before = points;
    points = step();
    const next = score();
    if (next > last) {
      if (last > CLOSE_ENOUGH) return false;
      points = before;
      break;
    }
    last = next;
  }
  const action = new CompositeUndoableAction('Make right-angled');
  nodes.forEach((node, i) => move(node, points[i], action.push));
  performAction(action);
  return true;
}

/**
 * The spare nodes on the screen that are within `tolerance` degrees of the line without them, by the Douglas-Peucker
 * algorithm, or null when an area would be left with fewer than three corners.
 */
export function findSpare(way: Way, onScreen: (node: Node) => boolean, tolerance: number): Set<Node> | null {
  const { nodes } = way;
  if (nodes.length < 3) return new Set();
  const points = nodes.map(at);
  const keep = new Set([nodes[0], nodes[nodes.length - 1]]);
  const stack = [[0, nodes.length - 1]];
  for (let part = stack.pop(); part; part = stack.pop()) {
    const [from, to] = part;
    let furthest = 0;
    let furthestDistance = tolerance;
    for (let i = from + 1; i < to; i++) {
      const d = distanceFromLine(points[i], points[from], points[to]);
      if (d > furthestDistance) {
        furthest = i;
        furthestDistance = d;
      }
    }
    if (furthest === 0) continue;
    keep.add(nodes[furthest]);
    stack.push([from, furthest], [furthest, to]);
  }
  const spare = new Set(nodes.filter(n => !keep.has(n) && isSpare(n) && onScreen(n)));
  return spare.size > 0 && way.isArea() && new Set(nodes).size - spare.size < 3 ? null : spare;
}

/**
 * Delete the spare nodes of a way (see `findSpare`). Returns false, changing nothing, when an area would be left with
 * fewer than three corners, where Potlatch 3 flattens it (Potlatch 3 Simplify).
 */
export function simplify(way: Way, onScreen: (node: Node) => boolean, tolerance: number, performAction: Perform): boolean {
  const spare = findSpare(way, onScreen, tolerance);
  if (!spare) return false;
  const action = new CompositeUndoableAction('Simplify');
  for (const n of spare) n.remove(action.push);
  performAction(action);
  return true;
}

/**
 * A function that gives the places of the nodes of a way parallel to `way`, at an offset to its left in degrees; the
 * closing node of an area is left out (Potlatch 3 Parallelise).
 */
export function parallel(way: Way): (offset: number) => { lat: number; lon: number }[] {
  const points = way.nodes.map(at);
  const area = way.isArea();
  if (area) points.pop();
  const n = points.length;
  /** The direction to the left of the line from the point at `i` to the next one. */
  const left = points.map((p, i) => {
    const d = direction(points[(i + 1) % n], p);
    return { x: -d.y, y: d.x };
  });
  /** How far each node goes when the offset is 1: to where the lines before and after it, moved to the left, cross. */
  const moves = points.map((b, i) => {
    if (!area && i === 0) return left[0];
    const before = left[(i + n - 1) % n];
    if (!area && i === n - 1) return before;
    const a = points[(i + n - 1) % n];
    const c = points[(i + 1) % n];
    const turn = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    const along = turn === 0 ? 0 : ((left[i].x - before.x) * (c.y - b.y) - (left[i].y - before.y) * (c.x - b.x)) / turn;
    return { x: before.x + along * (b.x - a.x), y: before.y + along * (b.y - a.y) };
  });
  return offset => points.map((p, i) => ({ lat: latp2lat(p.y + offset * moves[i].y), lon: p.x + offset * moves[i].x }));
}

/**
 * The distance of a place from a way in degrees, negative to the right of it. Potlatch 3 measures too far when the
 * place is not near the way, so that its parallel way is not at the mouse (Potlatch 3 Way.distanceFromWay).
 */
export function distanceFromWay(way: Way, lon: number, latp: number): number {
  let nearest = Infinity;
  let aside = 0;
  for (let i = 1; i < way.nodes.length; i++) {
    const a = at(way.nodes[i - 1]);
    const d = direction(at(way.nodes[i]), a);
    const length = Math.hypot(way.nodes[i].lon - a.x, way.nodes[i].latp - a.y);
    const along = (lon - a.x) * d.x + (latp - a.y) * d.y;
    const side = d.x * (latp - a.y) - d.y * (lon - a.x);
    const distance = Math.hypot(side, along - Math.max(0, Math.min(length, along)));
    // Nearest to the corner between two lines, the line that the place is further aside of tells its side of the way.
    const same = Math.abs(distance - nearest) < 1e-12;
    if (same ? Math.abs(side) > Math.abs(aside) : distance < nearest) {
      nearest = distance;
      aside = side;
    }
  }
  return aside < 0 ? -nearest : nearest;
}

/** Whether a way has a node or a part of a line in a box, in degrees and with latitudes in Mercator projection (Potlatch 3 Way.intersects). */
export function intersects(way: Way, west: number, south: number, east: number, north: number): boolean {
  return way.nodes.some((n, i) => {
    const a = at(way.nodes[Math.max(0, i - 1)]);
    const b = at(n);
    let from = 0;
    let to = 1;
    // Cut the line from a to b at each side of the box, and see whether anything is left.
    for (const [start, change, low, high] of [[a.x, b.x - a.x, west, east], [a.y, b.y - a.y, south, north]]) {
      if (change === 0) {
        if (start < low || start > high) return false;
        continue;
      }
      const cuts = [(low - start) / change, (high - start) / change];
      from = Math.max(from, Math.min(...cuts));
      to = Math.min(to, Math.max(...cuts));
    }
    return from <= to;
  });
}

/** The distance of `p` from the line through `a` and `b`, or from `a` when they are at the same place. */
function distanceFromLine(p: Point, a: Point, b: Point): number {
  const length = Math.hypot(b.x - a.x, b.y - a.y);
  return length > 0 ? Math.abs((p.x - a.x) * (b.y - a.y) - (p.y - a.y) * (b.x - a.x)) / length : Math.hypot(p.x - a.x, p.y - a.y);
}
