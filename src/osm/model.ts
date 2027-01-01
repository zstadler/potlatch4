import {
  AddMemberToRelationAction, AddNodeToWayAction, CompositeUndoableAction, CreateEntityAction, DeleteNodeAction, DeleteRelationAction, DeleteWayAction,
  MoveNodeAction, RemoveEntityFromRelationAction, RemoveMemberByIndexAction, RemoveNodeByIndexAction, RemoveNodeFromWayAction,
  RenameTagAction, ReplaceNodeAction, ReverseNodesAction, SetTagAction, type Perform
} from './actions';

export type Tags = Record<string, string>;
export type EntityType = 'node' | 'way' | 'relation';

/** Tag keys that do not make an entity "interesting" (as in Potlatch 3's Entity.hasInterestingTags). */
const UNINTERESTING = new Set(['attribution', 'created_by', 'source', 'odbl', 'note']);

/** Base class for OSM entities. Parents are the ways and relations that contain this entity. */
export abstract class Entity {
  id: number;
  tags: Tags;
  version: number;
  parents = new Set<Way | Relation>();
  /** Changed since loaded, or new (Potlatch 3 Entity.isDirty). */
  modified = false;
  /** Deleted entities stay in the graph until saved, so that downloads do not bring them back. */
  deleted = false;

  /** Create an entity with its id, tags and version. */
  constructor(id: number, tags: Tags = {}, version = 0) {
    this.id = id;
    this.tags = tags;
    this.version = version;
  }

  abstract get type(): EntityType;

  /** Delete the entity. */
  abstract remove(performAction: Perform): void;

  /** Delete the entity when its creation is undone. */
  removeCreated(performAction: Perform): void {
    this.remove(performAction);
  }

  /** Mark the entity deleted or undeleted. */
  setDeletedState(isDeleted: boolean): void {
    this.deleted = isDeleted;
  }

  /** Set a tag; a null value deletes it. */
  setTag(key: string, value: string | null, performAction: Perform): void {
    performAction(new SetTagAction(this, key, value));
  }

  /** Rename a tag's key; an empty new key deletes the tag (Potlatch 3 Entity.renameTag). */
  renameTag(oldKey: string, newKey: string, performAction: Perform): void {
    performAction(new RenameTagAction(this, oldKey, newKey));
  }

  /** Remove the entity from its ways and relations, deleting those left empty (Potlatch 3 Entity.removeFromParents). */
  removeFromParents(performAction: Perform): void {
    for (const o of [...this.parents]) {
      if (o instanceof Relation) o.removeMember(this, performAction);
      else o.removeNode(this as unknown as Node, performAction);
      if (o.isEmpty()) o.remove(performAction);
    }
  }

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

  /** Ways the entity is a node of. */
  get parentWays(): Way[] {
    return [...this.parents].filter((p): p is Way => p instanceof Way);
  }

  /** Relations the entity is a member of. */
  get parentRelations(): Relation[] {
    return [...this.parents].filter((p): p is Relation => p instanceof Relation);
  }

  /** Each membership of the entity in its relations, sorted by position (Potlatch 3 Entity.memberships). */
  get memberships(): { relation: Relation; position: number; role: string }[] {
    const list: { relation: Relation; position: number; role: string }[] = [];
    for (const r of this.parentRelations) {
      r.members.forEach((m, i) => {
        if (m.type === this.type && m.ref === this.id) list.push({ relation: r, position: i, role: m.role });
      });
    }
    return list.sort((a, b) => a.position - b.position);
  }

  /** Copy `source`'s tags; a different value is joined with "; ". Returns whether any value differed (Potlatch 3 Entity.mergeTags). */
  mergeTags(source: Entity, performAction: Perform): boolean {
    let conflict = false;
    for (const [k, v2] of Object.entries(source.tags)) {
      const v1 = this.tags[k];
      if (v1 && v1 !== v2) {
        this.setTag(k, `${v1}; ${v2}`, performAction);
        conflict = true;
      } else {
        this.setTag(k, v2, performAction);
      }
    }
    return conflict;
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

/**
 * Whether `a` is older than `b`: already in OSM with a lower id, or created earlier here. JOSM and iD keep the older
 * one when merging.
 */
export function isOlder(a: Entity, b: Entity): boolean {
  if (a.id > 0 !== b.id > 0) return a.id > 0;
  return Math.abs(a.id) < Math.abs(b.id);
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

  /** Move the node. */
  setLatLon(lat: number, lon: number, performAction: Perform): void {
    performAction(new MoveNodeAction(this, lat, lon));
  }

  /** Delete the node. */
  remove(performAction: Perform): void {
    performAction(new DeleteNodeAction(this, d => this.setDeletedState(d)));
  }

  /** Put `target` in place of this node in all its ways and relations, and delete this node. */
  replaceWith(target: Node, performAction: Perform): void {
    performAction(new ReplaceNodeAction(this, target));
  }

  /** Latitude in Mercator projection, in which Potlatch 3 measures closeness (Potlatch 3 Node.latp). */
  get latp(): number {
    return 180 / Math.PI * Math.log(Math.tan(Math.PI / 4 + this.lat * (Math.PI / 180) / 2));
  }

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

  /** Insert a node at an index, unless it would repeat the node next to it (Potlatch 3 Way.insertNode). */
  insertNode(index: number, node: Node, performAction: Perform): void {
    if (index > 0 && this.nodes[index - 1] === node) return;
    if (index < this.nodes.length - 1 && this.nodes[index] === node) return;
    performAction(new AddNodeToWayAction(this, node, this.nodes, index, false));
  }

  /** Add a node at the end, unless it is the last node already. */
  appendNode(node: Node, performAction: Perform): void {
    if (node !== this.nodes[this.nodes.length - 1]) performAction(new AddNodeToWayAction(this, node, this.nodes, -1));
  }

  /** Add a node at the start, unless it is the first node already. */
  prependNode(node: Node, performAction: Perform): void {
    if (node !== this.nodes[0]) performAction(new AddNodeToWayAction(this, node, this.nodes, 0));
  }

  /** Remove every occurrence of a node. */
  removeNode(node: Node, performAction: Perform): void {
    performAction(new RemoveNodeFromWayAction(this, node, this.nodes));
  }

  /** Remove the node at an index. */
  removeNodeByIndex(index: number, performAction: Perform): void {
    performAction(new RemoveNodeByIndexAction(this, this.nodes, index));
  }

  /** Delete the way. */
  remove(performAction: Perform): void {
    performAction(new DeleteWayAction(this, d => this.setDeletedState(d), this.nodes));
  }

  /**
   * Delete the way when its creation is undone, or when drawing stops with one node. Its nodes existed before it, so
   * they stay, unlike in Potlatch 3, which deletes an untagged node that the way was started from.
   */
  override removeCreated(performAction: Perform): void {
    performAction(new DeleteWayAction(this, d => this.setDeletedState(d), this.nodes, true));
  }

  /** The way's ref and name, if any, and its id (Potlatch 3 Entity.getDescription). */
  getDescription(): string {
    const title = [this.tags.ref, this.tags.name].filter(Boolean).join(' ');
    return title ? `${title} (way ${this.id})` : `way ${this.id}`;
  }

  /** Whether `node` occurs in the way once only. */
  hasOnceOnly(node: Node): boolean {
    return this.nodes.indexOf(node) === this.nodes.lastIndexOf(node);
  }

  /** Whether one end of the way joins the way elsewhere, as in a P (Potlatch 3 Way.isPShape). */
  isPShape(): boolean {
    const first = this.nodes[0];
    const last = this.nodes[this.nodes.length - 1];
    return first !== last && (!this.hasOnceOnly(first) || !this.hasOnceOnly(last));
  }

  /** In a P-shaped way, the index of the node where the loop joins the stem (Potlatch 3 Way.getPJunctionNodeIndex). */
  getPJunctionNodeIndex(): number {
    const first = this.nodes[0];
    return this.hasOnceOnly(first) ? this.nodes.indexOf(this.nodes[this.nodes.length - 1]) : this.nodes.lastIndexOf(first);
  }

  /** Remove the nodes from `start` on, last first. */
  deleteNodesFrom(start: number, performAction: Perform): void {
    for (let i = this.nodes.length - 1; i >= start; i--) performAction(new RemoveNodeByIndexAction(this, this.nodes, i));
  }

  /** Add a node at the start (`toPos` 0) or the end, unless it is there already (Potlatch 3 Way.addToEnd). */
  addToEnd(toPos: number, node: Node, performAction: Perform): void {
    if (toPos === 0) {
      if (this.nodes[0] !== node) this.prependNode(node, performAction);
    } else if (this.nodes[this.nodes.length - 1] !== node) {
      this.appendNode(node, performAction);
    }
  }

  /** Reverse the nodes. */
  reverseNodes(performAction: Perform): void {
    performAction(new ReverseNodesAction(this, this.nodes));
  }

  /**
   * Insert a node between the two nodes it lies closest to, measured by the detour through it, optionally moving it
   * onto the way. Returns the index (Potlatch 3 Way.insertNodeAtClosestPosition).
   */
  insertNodeAtClosestPosition(newNode: Node, isSnap: boolean, performAction: Perform): number {
    const nx = newNode.lon;
    const ny = newNode.latp;
    let closest = Infinity;
    let index = 0;
    let snapped: [number, number] | null = null;
    for (let i = 0; i < this.nodes.length - 1; i++) {
      const x1 = this.nodes[i].lon;
      const y1 = this.nodes[i].latp;
      const x2 = this.nodes[i + 1].lon;
      const y2 = this.nodes[i + 1].latp;
      const proportion = Math.abs((Math.hypot(nx - x1, ny - y1) + Math.hypot(x2 - nx, y2 - ny)) / Math.hypot(x2 - x1, y2 - y1) - 1);
      if (proportion < closest) {
        closest = proportion;
        index = i + 1;
        const u = ((nx - x1) * (x2 - x1) + (ny - y1) * (y2 - y1)) / ((x2 - x1) ** 2 + (y2 - y1) ** 2);
        snapped = [x1 + u * (x2 - x1), y1 + u * (y2 - y1)];
      }
    }
    if (isSnap && snapped) newNode.setLatLon(180 / Math.PI * (2 * Math.atan(Math.exp(snapped[1] * Math.PI / 180)) - Math.PI / 2), snapped[0], performAction);
    this.insertNode(index, newNode, performAction);
    return index;
  }

  /** A way is empty once deleted or without nodes (Potlatch 3 Entity.isEmpty). */
  isEmpty(): boolean {
    return this.deleted || this.nodes.length === 0;
  }

  /** A way is an area if it is closed with more than two nodes (Potlatch 3 Way.isArea). */
  isArea(): boolean {
    return this.nodes.length > 2 && this.nodes[0] === this.nodes[this.nodes.length - 1];
  }

  /** Whether an area's nodes go clockwise on the map; Potlatch 3 Way.clockwise says the opposite. */
  get clockwise(): boolean {
    let sum = 0;
    for (let i = 1; i < this.nodes.length; i++) sum += (this.nodes[i].lon - this.nodes[i - 1].lon) * (this.nodes[i].latp + this.nodes[i - 1].latp);
    return sum > 0;
  }

  /** The direction from the first node to the last, in degrees clockwise from north (Potlatch 3 Way.angle). */
  get angle(): number {
    const first = this.nodes[0];
    const last = this.nodes[this.nodes.length - 1];
    return Math.atan2(last.lon - first.lon, last.latp - first.latp) * 180 / Math.PI;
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

  /** Index of the first membership of `entity`, or -1. */
  findEntityMemberIndex(entity: Entity): number {
    return this.members.findIndex(m => m.type === entity.type && m.ref === entity.id);
  }

  /** Indexes of every membership of `entity`. */
  findEntityMemberIndexes(entity: Entity): number[] {
    return this.members.flatMap((m, i) => (m.type === entity.type && m.ref === entity.id ? [i] : []));
  }

  /** The loaded member objects, each once. */
  get memberEntities(): Entity[] {
    const list = new Set<Entity>();
    for (const m of this.members) {
      const e = this.graph.entity(m.type, m.ref);
      if (e) list.add(e);
    }
    return [...list];
  }

  /** Replace the member at an index (Potlatch 3 Relation.setMember). */
  setMember(index: number, member: Member, performAction: Perform): void {
    const composite = new CompositeUndoableAction(`Set Member at index ${index}`);
    composite.push(new RemoveMemberByIndexAction(this, this.members, index));
    composite.push(new AddMemberToRelationAction(this, index, member, this.members));
    performAction(composite);
  }

  /**
   * A description from the type, network, ref and name tags; a route without a ref or name is described by the names
   * of its first and last members (Potlatch 3 Relation.getDescription).
   */
  getDescription(): string {
    const tags = this.tags;
    let desc = '';
    let named = false;
    if (tags.type) {
      desc = tags.type;
      if (tags[desc]) desc += ` ${tags[desc]}`;
    }
    if (tags.network) desc += ` ${tags.network}`;
    if (tags.ref) { desc += ` ${tags.ref}`; named = true; }
    if (tags.name) { desc += ` ${tags.name}`; named = true; }
    if (!named && tags.type === 'route' && this.members.length > 0) {
      const first = this.significantName(this.members[0]);
      const last = this.significantName(this.members[this.members.length - 1]);
      if (first + last !== '') desc += ` ${first}-${last}`;
    }
    return desc;
  }

  /** The type tag, or "relation" (Potlatch 3 Relation.getRelationType). */
  getRelationType(): string {
    return this.tags.type || 'relation';
  }

  /** The name or ref of a member node, or of a member way's first or last node (Potlatch 3 Relation.getSignificantName). */
  private significantName(member: Member | Node): string {
    const e = member instanceof Node ? member : this.graph.entity(member.type, member.ref);
    if (e instanceof Way) return e.nodes.length > 0 ? this.significantName(e.nodes[0]) || this.significantName(e.nodes[e.nodes.length - 1]) : '';
    if (!(e instanceof Node)) return '';
    return e.tags.name || Object.entries(e.tags).find(([k]) => k.endsWith('ref'))?.[1] || '';
  }

  /** Insert a member at an index. */
  insertMember(index: number, member: Member, performAction: Perform): void {
    performAction(new AddMemberToRelationAction(this, index, member, this.members));
  }

  /** Add a member at the end. */
  appendMember(member: Member, performAction: Perform): void {
    performAction(new AddMemberToRelationAction(this, -1, member, this.members));
  }

  /** Make a member the only one with its role, in the place of the first one that has it, or else at the end. */
  setRoleMember(member: Member, performAction: Perform): void {
    const [first, ...others] = this.members.flatMap((m, i) => (m.role === member.role ? [i] : []));
    const undo = new CompositeUndoableAction(`Set ${member.role} of ${this.id}`);
    for (const i of others.reverse()) this.removeMemberByIndex(i, undo.push);
    if (first === undefined) this.appendMember(member, undo.push);
    else this.setMember(first, member, undo.push);
    performAction(undo);
  }

  /** Remove an entity from the relation, or delete the relation if it is the only member (Potlatch 3 Relation.removeMember). */
  removeMember(entity: Entity, performAction: Perform): void {
    if (this.members.length > 1) performAction(new RemoveEntityFromRelationAction(this, entity, this.members));
    else performAction(new DeleteRelationAction(this, d => this.setDeletedState(d)));
  }

  /** Remove the member at an index, or delete the relation if it is the only member. */
  removeMemberByIndex(index: number, performAction: Perform): void {
    if (this.members.length > 1) performAction(new RemoveMemberByIndexAction(this, this.members, index));
    else performAction(new DeleteRelationAction(this, d => this.setDeletedState(d)));
  }

  /** Delete the relation. */
  remove(performAction: Perform): void {
    performAction(new DeleteRelationAction(this, d => this.setDeletedState(d)));
  }

  /** A relation is empty once deleted or without members (Potlatch 3 Entity.isEmpty). */
  isEmpty(): boolean {
    return this.deleted || this.members.length === 0;
  }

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
export interface JsonElement {
  type: EntityType;
  id: number;
  lat?: number;
  lon?: number;
  version?: number;
  tags?: Tags;
  nodes?: number[];
  members?: Member[];
  /** False for a deleted object, which only some requests return. */
  visible?: boolean;
}

/** The set of loaded entities. */
export class Graph {
  nodes = new Map<number, Node>();
  ways = new Map<number, Way>();
  relations = new Map<number, Relation>();
  /** Ids for new entities count down from -1 (Potlatch 3 Connection.nextNegative). */
  private negativeId = -1;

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
      if (newRelations.includes(r) || r.deleted) continue;
      for (const m of r.members) {
        const e = this.entity(m.type, m.ref);
        if (e && !e.parents.has(r)) e.parents.add(r);
      }
    }
  }

  /**
   * Drop ways that lie entirely outside a box, with their nodes unless other ways use them, and POIs
   * outside it (Potlatch 3 Connection.purgeOutside). Entities in `keep` stay, and so do modified ones and the ways
   * with modified nodes. Relations are kept.
   */
  purgeOutside(boxes: { west: number; south: number; east: number; north: number }[], keep: Set<Entity> = new Set()): void {
    const inside = (n: Node) => boxes.some(b => n.lon >= b.west && n.lon <= b.east && n.lat >= b.south && n.lat <= b.north);
    for (const w of [...this.ways.values()]) {
      if (keep.has(w) || w.modified || w.nodes.some(n => n.modified)) continue;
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
      if (n.hasParentWays || keep.has(n) || n.modified) continue;
      if (!inside(n)) this.removeNode(n);
    }
  }

  /** Create a node with a new id (Potlatch 3 Connection.createNode). */
  createNode(tags: Tags, lat: number, lon: number, performAction: Perform): Node {
    const node = new Node(this.negativeId--, lat, lon, tags);
    performAction(new CreateEntityAction(node, () => this.nodes.set(node.id, node)));
    return node;
  }

  /** Create a way with a new id (Potlatch 3 Connection.createWay). */
  createWay(tags: Tags, nodes: Node[], performAction: Perform): Way {
    const way = new Way(this.negativeId--, tags);
    way.nodes = nodes.slice();
    for (const n of nodes) n.parents.add(way);
    performAction(new CreateEntityAction(way, () => this.ways.set(way.id, way)));
    return way;
  }

  /** Create a relation with a new id (Potlatch 3 Connection.createRelation). */
  createRelation(tags: Tags, members: Member[], performAction: Perform): Relation {
    const relation = new Relation(this, this.negativeId--, tags);
    relation.members = members.slice();
    for (const m of members) this.entity(m.type, m.ref)?.parents.add(relation);
    performAction(new CreateEntityAction(relation, () => this.relations.set(relation.id, relation)));
    return relation;
  }

  /**
   * Give a saved entity the id and version the server gave it, updating the relations that refer to it (Potlatch 3
   * Connection.renumberNode, renumberWay and renumberRelation).
   */
  renumber(entity: Entity, id: number, version: number): void {
    const map = this.map(entity.type);
    const oldId = entity.id;
    map.delete(oldId);
    entity.id = id;
    entity.version = version;
    map.set(id, entity);
    for (const r of this.relations.values()) {
      for (const m of r.members) if (m.type === entity.type && m.ref === oldId) m.ref = id;
    }
  }

  /** Drop an entity that is deleted on the server (Potlatch 3 Connection.killNode, killWay and killRelation). */
  forget(entity: Entity): void {
    this.map(entity.type).delete(entity.id);
  }

  /**
   * Replace a loaded entity with the server's version in `json`, loading anything new that it refers to, as Potlatch 3
   * does before retrying an upload that conflicts (Connection.revertBeforeUpload).
   */
  revertJSON(entity: Entity, json: { elements: JsonElement[] }): void {
    this.loadJSON(json);
    const e = json.elements.find(x => x.type === entity.type && x.id === entity.id);
    if (!e) return;
    entity.tags = e.tags ?? {};
    entity.version = e.version ?? 0;
    entity.modified = false;
    entity.deleted = false;
    if (entity instanceof Node) {
      entity.lat = e.lat!;
      entity.lon = e.lon!;
    } else if (entity instanceof Way) {
      for (const n of entity.nodes) n.parents.delete(entity);
      entity.nodes = (e.nodes ?? []).flatMap(ref => this.nodes.get(ref) ?? []);
      for (const n of entity.nodes) n.parents.add(entity);
    } else {
      const relation = entity as Relation;
      for (const m of relation.members) this.entity(m.type, m.ref)?.parents.delete(relation);
      relation.members = e.members ?? [];
      for (const m of relation.members) this.entity(m.type, m.ref)?.parents.add(relation);
    }
  }

  /** The map that holds entities of a type. */
  private map(type: EntityType): Map<number, Entity> {
    return type === 'node' ? this.nodes : type === 'way' ? this.ways : this.relations;
  }

  /** Undeleted nodes at exactly this position (Potlatch 3 Connection.getNodesAtPosition). */
  nodesAtPosition(lat: number, lon: number): Node[] {
    return [...this.nodes.values()].filter(n => !n.deleted && n.lat === lat && n.lon === lon);
  }

  /** Groups of undeleted nodes among `nodes` at exactly the same position. */
  static samePlace(nodes: Iterable<Node>): Node[][] {
    const first = new Map<number, Node>();
    const places = new Map<string, Set<Node>>();
    const add = (n: Node) => {
      const key = `${n.lat},${n.lon}`;
      const place = places.get(key);
      if (place) place.add(n);
      else places.set(key, new Set([n]));
    };
    // Text keys are slow with many nodes, so only the nodes that share their latitude get one.
    for (const n of nodes) {
      if (n.deleted) continue;
      const other = first.get(n.lat);
      if (!other) {
        first.set(n.lat, n);
        continue;
      }
      add(other);
      add(n);
    }
    return [...places.values()].filter(place => place.size > 1).map(place => [...place]);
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
