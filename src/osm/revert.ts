import { UndoableAction } from './actions';
import { Node, Relation, Way, type Entity, type Graph, type JsonElement, type Member, type Tags } from './model';

/** What an entity is at one moment. `list` holds a way's nodes or a relation's members. */
export interface State {
  entity: Entity;
  tags: Tags;
  version: number;
  modified: boolean;
  deleted: boolean;
  lat: number;
  lon: number;
  list: (Node | Member)[];
}

/**
 * Return entities, and the nodes of ways, to the server's version in `elements`. Potlatch 3 replaces them outside the
 * undo stack, and leaves nodes added to a way as POIs (Potlatch 3 ControllerState.revertSelection).
 */
export class RevertAction extends UndoableAction {
  private graph: Graph;
  private elements: JsonElement[];
  private before: State[] = [];
  private after: State[] = [];
  /** Nodes of the server's version that were not loaded before. */
  private added: Node[] = [];

  /** Create the action. */
  constructor(graph: Graph, elements: JsonElement[]) {
    super();
    this.name = 'Revert to server version';
    this.graph = graph;
    this.elements = elements;
  }

  /** Apply the server's version, or repeat that. */
  override doAction(): number {
    if (this.after.length > 0) {
      for (const n of this.added) this.load(n);
      this.after.forEach(restore);
      return UndoableAction.SUCCESS;
    }
    const graph = this.graph;
    const known = this.elements.flatMap(e => {
      const entity = graph.entity(e.type, e.id);
      return entity ? [{ e, entity }] : [];
    });
    const loaded = new Set(known.map(({ e }) => e));
    graph.loadJSON({ elements: this.elements });
    this.added = this.elements.filter(e => e.type === 'node' && !loaded.has(e)).map(e => graph.nodes.get(e.id)!);
    const left = new Set(known.flatMap(({ entity }) => (entity instanceof Way ? entity.nodes : [])));
    const changing = new Set<Entity>([...known.map(k => k.entity), ...left]);
    this.before = [...changing].map(stateOf);
    for (const { e, entity } of known) {
      restore({
        entity, tags: e.tags ?? {}, version: e.version!, modified: false, deleted: false, lat: e.lat!, lon: e.lon!,
        list: e.nodes?.map(id => graph.nodes.get(id)!) ?? e.members ?? []
      });
    }
    for (const n of left) if (n.id < 0 && n.parents.size === 0 && !n.hasInterestingTags()) n.deleted = true;
    this.after = [...changing].map(stateOf);
    return UndoableAction.SUCCESS;
  }

  /** Bring back what was there, without the nodes that came with the server's version. */
  override undoAction(): number {
    this.before.forEach(restore);
    for (const n of this.added) if (!n.hasParentWays) this.graph.nodes.delete(n.id);
    return UndoableAction.SUCCESS;
  }

  /** Keep what is unmodified after the revert, and would be modified again after undoing it. */
  override keeps(): Entity[] {
    return this.before.map(s => s.entity);
  }

  /** Add a node to the graph again, in place of one downloaded with other ways since the undo. */
  private load(node: Node): void {
    const other = this.graph.nodes.get(node.id);
    if (other && other !== node) {
      for (const p of other.parents) {
        node.parents.add(p);
        if (p instanceof Way) p.nodes.forEach((n, i) => { if (n === other) p.nodes[i] = node; });
      }
    }
    this.graph.nodes.set(node.id, node);
  }
}

/** Record what an entity is. */
export function stateOf(entity: Entity): State {
  const { lat, lon } = entity as Node;
  const list = entity instanceof Way ? entity.nodes : entity instanceof Relation ? entity.members : [];
  return { entity, tags: { ...entity.tags }, version: entity.version, modified: entity.modified, deleted: entity.deleted, lat, lon, list: list.slice() };
}

/** Make an entity what it was. Its list stays the same array, which other actions on the undo stack change. */
export function restore({ entity, tags, version, modified, deleted, lat, lon, list }: State): void {
  Object.assign(entity, { tags: { ...tags }, version, modified, deleted });
  if (entity instanceof Node) {
    entity.lat = lat;
    entity.lon = lon;
  } else if (entity instanceof Way) {
    for (const n of entity.nodes) n.parents.delete(entity);
    entity.nodes.splice(0, entity.nodes.length, ...list as Node[]);
    for (const n of entity.nodes) n.parents.add(entity);
  } else {
    const relation = entity as Relation;
    for (const m of relation.members) relation.graph.entity(m.type, m.ref)?.parents.delete(relation);
    relation.members.splice(0, relation.members.length, ...list as Member[]);
    for (const m of relation.members) relation.graph.entity(m.type, m.ref)?.parents.add(relation);
  }
}
