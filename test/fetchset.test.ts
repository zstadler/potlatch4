import { describe, expect, it } from 'vitest';
import { Box, FetchSet } from '../src/osm/fetchset';
import { Graph } from '../src/osm/model';

/** Total area of a set of boxes. */
function area(boxes: Box[]): number {
  return boxes.reduce((a, b) => a + b.size, 0);
}

describe('FetchSet', () => {
  it('fetches the whole view when nothing is loaded', () => {
    const fs = new FetchSet();
    const boxes = fs.getBoxes(Box.fromBbox(0, 0, 10, 10), 3);
    expect(boxes).toHaveLength(1);
    expect(boxes[0].size).toBe(100);
  });

  it('fetches nothing for a view inside a loaded area', () => {
    const fs = new FetchSet();
    fs.add(Box.fromBbox(0, 0, 10, 10));
    expect(fs.getBoxes(Box.fromBbox(2, 2, 8, 8), 3)).toEqual([]);
  });

  it('fetches only the strip uncovered by a small pan', () => {
    const fs = new FetchSet();
    fs.add(Box.fromBbox(0, 0, 10, 10));
    const boxes = fs.getBoxes(Box.fromBbox(1, 0, 11, 10), 3);
    expect(boxes).toHaveLength(1);
    expect([boxes[0].left, boxes[0].bottom, boxes[0].right, boxes[0].top]).toEqual([10, 0, 11, 10]);
  });

  it('covers an L-shaped gap with at most 3 boxes and no extra area', () => {
    const fs = new FetchSet();
    fs.add(Box.fromBbox(0, 0, 10, 10));
    const boxes = fs.getBoxes(Box.fromBbox(2, 2, 12, 12), 3);
    expect(boxes.length).toBeLessThanOrEqual(3);
    expect(area(boxes)).toBeCloseTo(100 - 64);
  });

  it('forgets boxes enclosed by a newer one', () => {
    const fs = new FetchSet();
    fs.add(Box.fromBbox(2, 2, 4, 4));
    fs.add(Box.fromBbox(0, 0, 10, 10));
    expect(fs.size).toBe(1);
  });
});

describe('Graph.purgeOutside', () => {
  it('drops ways and POIs outside the box and keeps shared nodes', () => {
    const g = new Graph();
    g.loadJSON({ elements: [
      { type: 'node', id: 1, lat: 0, lon: 0 }, { type: 'node', id: 2, lat: 0, lon: 1 },
      { type: 'node', id: 3, lat: 0, lon: 5 }, { type: 'node', id: 4, lat: 0, lon: 6 },
      { type: 'node', id: 5, lat: 0, lon: 7, tags: { amenity: 'bench' } },
      { type: 'way', id: 10, nodes: [1, 2] }, { type: 'way', id: 11, nodes: [2, 3, 4] }, { type: 'way', id: 12, nodes: [3, 4] }
    ] as never[] });
    g.purgeOutside([{ west: -0.5, south: -0.5, east: 1.5, north: 0.5 }]);
    expect([...g.ways.keys()]).toEqual([10, 11]);
    expect(g.nodes.has(5)).toBe(false);
    expect(g.nodes.has(3)).toBe(true);
    expect(g.nodes.get(3)!.parents.size).toBe(1);
  });
});
