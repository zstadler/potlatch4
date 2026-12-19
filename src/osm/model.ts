export type Tags = Record<string, string>;
export type EntityType = 'node' | 'way' | 'relation';

/** Tag keys that do not make an entity "interesting" (as in Potlatch 3's Entity.hasInterestingTags). */
const UNINTERESTING = new Set(['attribution', 'created_by', 'source', 'odbl', 'note']);

/** Base class for OSM entities. Parents are the ways and relations that contain this entity. */
export abstract class Entity {
  readonly id: number;
  tags: Tags;
  version: number;
  parents = new Set<Way | Relation>();

  /** Create an entity with its id, tags and version. */
  constructor(id: number, tags: Tags = {}, version = 0) {
    this.id = id;
    this.tags = tags;
    this.version = version;
  }

  abstract get type(): EntityType;

  /** MapCSS subject test: 'node', 'way', 'relation', and for ways also 'line' or 'area'. */
  isType(subject: string): boolean {
    return subject === this.type;
  }

  /** Whether the entity has any tags at all. */
  hasTags(): boolean {
    return Object.keys(this.tags).length > 0;
  }

  /** Whether the entity has tags other than meta-tags (source, created_by, tiger:...). */
  hasInterestingTags(): boolean {
    return Object.keys(this.tags).some(k => !UNINTERESTING.has(k) && !k.startsWith('tiger:'));
  }

  /** Parent ways and relations, used to test descendant MapCSS selectors. */
  get parentObjects(): Entity[] {
    return [...this.parents];
  }

  /** Parent relations whose type tag is `type`, optionally only where this entity has the member role `role`. */
  findParentRelationsOfType(type: string, role?: string): Relation[] {
    const result: Relation[] = [];
    for (const p of this.parents) {
      if (p instanceof Relation && p.tags.type === type && (role === undefined || p.hasMemberInRole(this, role))) result.push(p);
    }
    return result;
  }
}

/** An OSM node. */
export class Node extends Entity {
  lat: number;
  lon: number;

  /** Create a node at lat/lon. */
  constructor(id: number, lat: number, lon: number, tags: Tags = {}, version = 0) {
    super(id, tags, version);
    this.lat = lat;
    this.lon = lon;
  }

  get type(): EntityType { return 'node'; }

  /** Number of parent ways. */
  get numParentWays(): number {
    let n = 0;
    for (const p of this.parents) if (p instanceof Way) n++;
    return n;
  }

  /** Whether the node belongs to any way. */
  get hasParentWays(): boolean {
    return this.numParentWays > 0;
  }
}

/** An OSM way. */
export class Way extends Entity {
  nodes: Node[] = [];

  get type(): EntityType { return 'way'; }

  /** A way is an area if it is closed with more than two nodes (Potlatch 3 Way.isArea). */
  isArea(): boolean {
    return this.nodes.length > 2 && this.nodes[0] === this.nodes[this.nodes.length - 1];
  }

  /** Way subject test including 'line' and 'area'. */
  override isType(subject: string): boolean {
    if (subject === 'way') return true;
    if (subject === 'line') return !this.isArea();
    if (subject === 'area') return this.isArea();
    return false;
  }
}

export interface Member {
  type: EntityType;
  ref: number;
  role: string;
}

/** An OSM relation. */
export class Relation extends Entity {
  members: Member[] = [];
  graph: Graph;

  /** Create a relation that resolves its members through `graph`. */
  constructor(graph: Graph, id: number, tags: Tags = {}, version = 0) {
    super(id, tags, version);
    this.graph = graph;
  }

  get type(): EntityType { return 'relation'; }

  /** Whether `entity` is a member with role `role`. */
  hasMemberInRole(entity: Entity, role: string): boolean {
    return this.members.some(m => m.type === entity.type && m.ref === entity.id && m.role === role);
  }

  /** Loaded member ways with role `role`. */
  findMembersByRole(role: string): Way[] {
    const result: Way[] = [];
    for (const m of this.members) {
      if (m.type !== 'way' || m.role !== role) continue;
      const w = this.graph.ways.get(m.ref);
      if (w) result.push(w);
    }
    return result;
  }
}

/** OSM API JSON element, as returned by /api/0.6/map.json. */
interface JsonElement {
  type: EntityType;
  id: number;
  lat?: number;
  lon?: number;
  version?: number;
  tags?: Tags;
  nodes?: number[];
  members?: Member[];
}

/** The set of loaded entities. */
export class Graph {
  nodes = new Map<number, Node>();
  ways = new Map<number, Way>();
  relations = new Map<number, Relation>();

  /** Merge an OSM API JSON response into the graph. Entities already loaded are kept as they are. */
  loadJSON(json: { elements: JsonElement[] }): void {
    const newWays: [Way, number[]][] = [];
    const newRelations: Relation[] = [];
    for (const e of json.elements) {
      if (e.type === 'node' && !this.nodes.has(e.id)) {
        this.nodes.set(e.id, new Node(e.id, e.lat!, e.lon!, e.tags ?? {}, e.version ?? 0));
      } else if (e.type === 'way' && !this.ways.has(e.id)) {
        const w = new Way(e.id, e.tags ?? {}, e.version ?? 0);
        this.ways.set(e.id, w);
        newWays.push([w, e.nodes ?? []]);
      } else if (e.type === 'relation' && !this.relations.has(e.id)) {
        const r = new Relation(this, e.id, e.tags ?? {}, e.version ?? 0);
        r.members = e.members ?? [];
        this.relations.set(e.id, r);
        newRelations.push(r);
      }
    }
    for (const [w, refs] of newWays) {
      for (const ref of refs) {
        const n = this.nodes.get(ref);
        if (!n) continue;
        w.nodes.push(n);
        n.parents.add(w);
      }
    }
    for (const r of newRelations) {
      for (const m of r.members) {
        const e = this.entity(m.type, m.ref);
        if (e) e.parents.add(r);
      }
    }
    for (const r of this.relations.values()) {
      if (newRelations.includes(r)) continue;
      for (const m of r.members) {
        const e = this.entity(m.type, m.ref);
        if (e && !e.parents.has(r)) e.parents.add(r);
      }
    }
  }

  /**
   * Drop ways that lie entirely outside a box, with their nodes unless other ways use them, and POIs
   * outside it (Potlatch 3 Connection.purgeOutside). Entities in `keep` stay. Relations are kept.
   */
  purgeOutside(boxes: { west: number; south: number; east: number; north: number }[], keep: Set<Entity> = new Set()): void {
    const inside = (n: Node) => boxes.some(b => n.lon >= b.west && n.lon <= b.east && n.lat >= b.south && n.lat <= b.north);
    for (const w of [...this.ways.values()]) {
      if (keep.has(w)) continue;
      const lons = w.nodes.map(n => n.lon);
      const lats = w.nodes.map(n => n.lat);
      if (w.nodes.length > 0 && boxes.some(b => Math.max(...lons) >= b.west && Math.min(...lons) <= b.east && Math.max(...lats) >= b.south && Math.min(...lats) <= b.north)) continue;
      for (const n of w.nodes) {
        n.parents.delete(w);
        if (!n.hasParentWays && !keep.has(n)) this.removeNode(n);
      }
      this.ways.delete(w.id);
    }
    for (const n of [...this.nodes.values()]) {
      if (n.hasParentWays || keep.has(n)) continue;
      if (!inside(n)) this.removeNode(n);
    }
  }

  /** Remove a node from the graph. */
  private removeNode(n: Node): void {
    this.nodes.delete(n.id);
  }

  /** Look up an entity by type and id. */
  entity(type: EntityType, id: number): Entity | undefined {
    if (type === 'node') return this.nodes.get(id);
    if (type === 'way') return this.ways.get(id);
    return this.relations.get(id);
  }
}
