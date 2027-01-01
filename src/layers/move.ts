import { CompositeUndoableAction } from '../osm/actions';
import type { Entity, Graph, Node, Way } from '../osm/model';
import type { Layer } from './layers';

/** An object of a layer. */
export interface LayerObject {
  entity: Node | Way;
  layer: Layer;
}

/** A place and tags as text, to find nodes that are the same. */
function placeAndTags(n: Node): string {
  return JSON.stringify([n.lat, n.lon, Object.entries(n.tags).sort()]);
}

/**
 * Move an object of a layer into the OSM data, as a new object. A way uses the OSM nodes that have the same places and
 * tags as its nodes, such as those of a way moved before. Its nodes that nothing else in the layer uses go with it, where
 * Potlatch 3 leaves those with tags (Potlatch 3 MapPaint.pullThrough).
 */
export class MoveFromLayerAction extends CompositeUndoableAction {
  /** The new object. */
  moved!: Node | Way;
  private entity: Node | Way;
  private graph: Graph;
  private used: Node[] = [];

  /** Create the action that moves `entity` into `graph`. */
  constructor(entity: Node | Way, graph: Graph) {
    super(`Move ${entity.type} from layer`);
    this.entity = entity;
    this.graph = graph;
  }

  /** Create the new object, and delete the one in the layer. */
  protected override build(): void {
    const { entity } = this;
    if (entity.type === 'node') {
      const { tags, lat, lon } = entity as Node;
      this.moved = this.graph.createNode({ ...tags }, lat, lon, this.push);
    } else {
      this.moved = this.copyWay(entity as Way);
      for (const n of new Set((entity as Way).nodes)) if (n.parents.size === 1 && n.hasInterestingTags()) n.remove(this.push);
    }
    entity.remove(this.push);
  }

  /** Copy a way. */
  private copyWay(way: Way): Way {
    const wanted = new Set(way.nodes.map(placeAndTags));
    const lats = new Set(way.nodes.map(n => n.lat));
    const same = new Map<string, Node>();
    for (const n of this.graph.nodes.values()) {
      if (n.deleted || !lats.has(n.lat)) continue;
      const key = placeAndTags(n);
      if (wanted.has(key) && !same.has(key)) same.set(key, n);
    }
    this.used = [...same.values()];
    const copies = new Map<Node, Node>();
    for (const n of way.nodes) {
      if (!copies.has(n)) copies.set(n, same.get(placeAndTags(n)) ?? this.graph.createNode({ ...n.tags }, n.lat, n.lon, this.push));
    }
    return this.graph.createWay({ ...way.tags }, way.nodes.map(n => copies.get(n)!), this.push);
  }

  /** The OSM nodes that the new way uses. */
  override keeps(): Entity[] {
    return this.used;
  }
}
