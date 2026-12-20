/*
 * Multipolygon ring assembly, adapted from iD (https://github.com/openstreetmap/iD):
 * osmJoinWays in modules/osm/multipolygon.ts, osmRelation#multipolygon in modules/osm/relation.ts,
 * and geoPointInPolygon / geoPolygonContainsPolygon / geoPolygonIntersectsPolygon in modules/geo/geom.ts.
 *
 * ISC License
 *
 * Copyright (c) iD Contributors
 *
 * Permission to use, copy, modify, and/or distribute this software for any
 * purpose with or without fee is hereby granted, provided that the above
 * copyright notice and this permission notice appear in all copies.
 *
 * THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
 * REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY
 * AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
 * INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
 * LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
 * OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
 * PERFORMANCE OF THIS SOFTWARE.
 */
import type { Node, Relation, Way } from './model';

/** A chain of connected ways and its ordered nodes. */
export interface Sequence {
  ways: Way[];
  nodes: Node[];
}

/** One filled area: an outer ring and the inner rings (holes) inside it. Rings are closed node lists. */
export interface Polygon {
  outer: Node[];
  inners: Node[][];
}

/**
 * Join ways into sequences of connected ways (iD osmJoinWays). Ways sharing start or end nodes are
 * chained, reversing node order where needed. Empty ways are ignored.
 */
export function joinWays(toJoin: Way[]): Sequence[] {
  const remaining = toJoin.filter(w => w.nodes.length > 0);
  const sequences: Sequence[] = [];
  while (remaining.length) {
    const first = remaining.shift()!;
    const ways = [first];
    const nodes = first.nodes.slice();
    while (remaining.length) {
      const start = nodes[0];
      const end = nodes[nodes.length - 1];
      let found = -1;
      let add: Node[] = [];
      let atEnd = true;
      for (let i = 0; i < remaining.length; i++) {
        const n = remaining[i].nodes;
        if (n[0] === end) { add = n.slice(1); found = i; break; }
        if (n[n.length - 1] === end) { add = n.slice(0, -1).reverse(); found = i; break; }
        if (n[n.length - 1] === start) { add = n.slice(0, -1); atEnd = false; found = i; break; }
        if (n[0] === start) { add = n.slice(1).reverse(); atEnd = false; found = i; break; }
      }
      if (found === -1) break;
      const [way] = remaining.splice(found, 1);
      if (atEnd) {
        ways.push(way);
        nodes.push(...add);
      } else {
        ways.unshift(way);
        nodes.unshift(...add);
      }
    }
    sequences.push({ ways, nodes });
  }
  return sequences;
}

/** Whether a sequence forms a closed ring. */
function isClosed(nodes: Node[]): boolean {
  return nodes.length > 3 && nodes[0] === nodes[nodes.length - 1];
}

/** Ray-casting point-in-polygon test on lon/lat (iD geoPointInPolygon). */
export function pointInPolygon(lon: number, lat: number, ring: Node[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].lon, yi = ring[i].lat;
    const xj = ring[j].lon, yj = ring[j].lat;
    if ((yi > lat) !== (yj > lat) && lon < (xj - xi) * (lat - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * Assemble a multipolygon relation's loaded outer and inner members into polygons (iD osmRelation#multipolygon).
 * Members with an empty role count as outer. Each inner ring goes to the first outer ring that contains it
 * entirely, else to the first it overlaps. Unlike iD, rings that do not close (for example because
 * part of the relation is not downloaded) are left out, as JOSM does, and so are inner rings that lie in no
 * outer ring, so nothing is filled from guesswork.
 */
export function multipolygonRings(relation: Relation): Polygon[] {
  const ways = (role: (r: string) => boolean) => relation.members
    .filter(m => m.type === 'way' && role(m.role))
    .map(m => relation.graph.ways.get(m.ref))
    .filter((w): w is Way => w !== undefined);
  const outerWays = ways(r => (r || 'outer') === 'outer');
  const innerWays = ways(r => r === 'inner');
  const outers = joinWays(outerWays).map(s => s.nodes).filter(isClosed);
  const inners = joinWays(innerWays).map(s => s.nodes).filter(isClosed);
  const result: Polygon[] = outers.map(outer => ({ outer, inners: [] }));
  for (const inner of inners) {
    let o = outers.findIndex(outer => inner.every(n => pointInPolygon(n.lon, n.lat, outer)));
    if (o === -1) o = outers.findIndex(outer => inner.some(n => pointInPolygon(n.lon, n.lat, outer)));
    if (o !== -1) result[o].inners.push(inner);
  }
  return result;
}
