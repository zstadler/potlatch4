/** A one-dimensional interval [min, max) (Potlatch 3 bboxes/Interval). */
export class Interval {
  min: number;
  max: number;

  /** Create an interval. */
  constructor(min: number, max: number) {
    this.min = min;
    this.max = max;
  }

  /** Whether x lies within the interval (half-open, as in Potlatch 3). */
  contains(x: number): boolean { return x >= this.min && x < this.max; }

  /** Whether the interval has any size. */
  get valid(): boolean { return this.max > this.min; }

  /** Length of the interval. */
  get size(): number { return this.max - this.min; }

  /** Whether two intervals overlap. */
  intersects(o: Interval): boolean { return this.max > o.min && this.min < o.max; }

  /** Whether two intervals are the same. */
  equals(o: Interval): boolean { return this.min === o.min && this.max === o.max; }

  /** Smallest interval covering both. */
  union(o: Interval): Interval { return new Interval(Math.min(this.min, o.min), Math.max(this.max, o.max)); }

  /** Overlap of both (may be invalid). */
  intersection(o: Interval): Interval { return new Interval(Math.max(this.min, o.min), Math.min(this.max, o.max)); }
}

/** A lon/lat box (Potlatch 3 bboxes/Box). */
export class Box {
  x: Interval;
  y: Interval;

  /** Create a box from two intervals. */
  constructor(x: Interval, y: Interval) {
    this.x = x;
    this.y = y;
  }

  /** Create a box from west, south, east, north. */
  static fromBbox(minx: number, miny: number, maxx: number, maxy: number): Box {
    return new Box(new Interval(minx, maxx), new Interval(miny, maxy));
  }

  get left(): number { return this.x.min; }
  get right(): number { return this.x.max; }
  get bottom(): number { return this.y.min; }
  get top(): number { return this.y.max; }

  /** Whether the box has any area. */
  get valid(): boolean { return this.x.valid && this.y.valid; }

  /** Area of the box. */
  get size(): number { return this.x.size * this.y.size; }

  /** Overlap of two boxes (may be invalid). */
  intersection(o: Box): Box { return new Box(this.x.intersection(o.x), this.y.intersection(o.y)); }

  /** Smallest box covering both. */
  union(o: Box): Box { return new Box(this.x.union(o.x), this.y.union(o.y)); }

  /** Four boxes covering all space except this one. */
  get inverse(): Box[] {
    return [
      Box.fromBbox(-Infinity, this.y.max, Infinity, Infinity),
      Box.fromBbox(-Infinity, this.y.min, this.x.min, this.y.max),
      Box.fromBbox(this.x.max, this.y.min, Infinity, this.y.max),
      Box.fromBbox(-Infinity, -Infinity, Infinity, this.y.min)
    ];
  }

  /** This box minus another, as disjoint boxes. */
  subtract(o: Box): Box[] {
    return o.inverse.map(i => this.intersection(i)).filter(b => b.valid);
  }

  /** This box minus all of `others`, as disjoint boxes. */
  subtractAll(others: Box[]): Box[] {
    let memo: Box[] = [this];
    for (const o of others) memo = memo.flatMap(b => b.subtract(o));
    return memo;
  }

  /** Whether the boxes share a whole edge. */
  adjacentTo(o: Box): boolean {
    return (this.x.equals(o.x) && (this.y.min === o.y.max || this.y.max === o.y.min)) ||
      (this.y.equals(o.y) && (this.x.min === o.x.max || this.x.max === o.x.min));
  }

  /** Whether this box contains another entirely (edges included). */
  encloses(o: Box): boolean {
    return o.x.min >= this.x.min && o.x.max <= this.x.max && o.y.min >= this.y.min && o.y.max <= this.y.max;
  }

  /** Merge adjacent boxes of a disjoint set without increasing its total area. */
  static merge(boxes: Box[]): Box[] {
    if (boxes.length === 0) return [];
    let first = boxes[0];
    const kept: Box[] = [];
    for (const b of boxes.slice(1)) {
      if (first.adjacentTo(b)) first = first.union(b);
      else kept.push(b);
    }
    return [first, ...Box.merge(kept)];
  }
}

/** Partitions tried when choosing which boxes to fetch. */
const MAX_PARTITION_TRIALS = 100;
/** Gaps thinner than this many degrees (about 1 cm) are rounding errors between box edges, not missing data. */
const SLIVER = 1e-7;

/**
 * The areas already downloaded, and which boxes to fetch for a new view (Potlatch 3 bboxes/FetchSet).
 * A new view is reduced to the parts not yet downloaded, then grouped into at most `maxBoxes` boxes so
 * that the area fetched twice is as small as possible.
 */
export class FetchSet {
  private existing: Box[] = [];

  /** Boxes to fetch so that `bbox` is fully downloaded. */
  getBoxes(bbox: Box, maxBoxes: number): Box[] {
    const bits = Box.merge(bbox.subtractAll(this.existing).filter(b => b.x.size > SLIVER && b.y.size > SLIVER));
    return this.optimalPart(maxBoxes, bits);
  }

  /** Record a downloaded box. */
  add(bbox: Box): void {
    this.existing = this.existing.filter(b => !bbox.encloses(b));
    this.existing.push(bbox);
  }

  /** Number of boxes recorded. */
  get size(): number {
    return this.existing.length;
  }

  /** Restricted growth strings: each assigns every element of a set to one of up to numSets groups. */
  private rgString(prefix: number[], numSets: number, numElts: number, numTries: number): number[][] {
    if (numElts === 0) return [prefix];
    const maxDigit = Math.min(Math.max(...prefix) + 1, numSets - 1);
    let result: number[][] = [];
    for (let digit = 0; digit <= maxDigit; digit++) {
      if (numTries > 0) {
        const rv = this.rgString([...prefix, digit], numSets, numElts - 1, numTries);
        numTries -= rv.length;
        result = result.concat(rv);
      }
    }
    return result;
  }

  /** Partitions of `set` into at most n groups. */
  private partsOfSize(n: number, set: Box[]): Box[][][] {
    if (set.length === 0) return [];
    return this.rgString([0], n, set.length - 1, MAX_PARTITION_TRIALS).map(rgs => {
      const groups: Box[][] = [];
      for (let j = 0; j <= Math.max(...rgs); j++) groups.push([]);
      rgs.forEach((g, i) => groups[g].push(set[i]));
      return groups;
    });
  }

  /** The partition whose group bounding boxes cover the least area not in `set`. */
  private optimalPart(n: number, set: Box[]): Box[] {
    const parts = this.partsOfSize(n, set);
    if (parts.length === 0) return [];
    let best = parts[0];
    let bestWaste = this.wasteSize(best, set);
    for (const p of parts.slice(1)) {
      const w = this.wasteSize(p, set);
      if (w < bestWaste) { best = p; bestWaste = w; }
    }
    return this.unionPartitions(best);
  }

  /** Area fetched by a partition beyond what `set` needs. */
  private wasteSize(groups: Box[][], set: Box[]): number {
    let waste = 0;
    for (const b of this.unionPartitions(groups)) {
      let included = 0;
      for (const s of set) {
        const i = s.intersection(b);
        if (i.valid) included += i.size;
      }
      waste += b.size - included;
    }
    return waste;
  }

  /** Bounding box of each group. */
  private unionPartitions(groups: Box[][]): Box[] {
    return groups.map(g => g.reduce((a, b) => a.union(b)));
  }
}
