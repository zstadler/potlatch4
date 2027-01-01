import { findSpare } from '../edit/shapes';
import type { RuleSet } from '../mapcss/ruleset';
import { Graph, Node, Way, type Entity } from '../osm/model';
import { Renderer } from '../render/renderer';
import type { LayerObject } from './move';
import { readVector, type VectorFile } from './formats';

/** Data from a file, shown below the OSM data (Potlatch 3 MapPaint and its Connection). */
export interface Layer {
  name: string;
  /** Where it was downloaded from, or empty for a file on this computer. */
  url: string;
  /** The stylesheet it is drawn with. */
  style: string;
  visible: boolean;
  /** Whether a click selects its objects. */
  selectable: boolean;
  renderer: Renderer;
}

/** Stylesheets that Potlatch 3 draws new layers with. */
const GPS_STYLE = 'stylesheets/gpx.css';
const DATA_STYLE = 'stylesheets/potlatch.css';

/** The layers below the OSM data, the highest one first. A new one goes below the others, as in Potlatch 3. */
export class Layers {
  list: Layer[] = [];
  private hovered: LayerObject | null = null;
  private loadRuleset: (url: string) => Promise<RuleSet>;
  private onChange: () => void;

  /** Create an empty list of layers that loads stylesheets with `loadRuleset`, and calls `onChange` when the layers should be redrawn. */
  constructor(loadRuleset: (url: string) => Promise<RuleSet>, onChange: () => void) {
    this.loadRuleset = loadRuleset;
    this.onChange = onChange;
  }

  /** Add a layer with the data in `files`, simplifying its ways if a tolerance in degrees is given, and return it. */
  async add(name: string, url: string, files: VectorFile[], tolerance: number | null): Promise<Layer> {
    const graph = new Graph();
    const { gps, deleted } = await readVector(files, graph);
    const style = gps ? GPS_STYLE : DATA_STYLE;
    if (tolerance !== null) simplifyAll(graph, tolerance);
    const renderer = new Renderer(graph);
    renderer.deleted = deleted;
    renderer.onImageLoad = this.onChange;
    renderer.setRuleset(await this.loadRuleset(style));
    const layer = { name: this.unusedName(name), url, style, visible: true, selectable: false, renderer };
    this.list.push(layer);
    this.onChange();
    return layer;
  }

  /** Draw a layer with another stylesheet. */
  async setStyle(layer: Layer, url: string): Promise<void> {
    layer.renderer.setRuleset(await this.loadRuleset(url));
    layer.style = url;
    this.onChange();
  }

  /** Show or hide a layer. */
  setVisible(layer: Layer, visible: boolean): void {
    layer.visible = visible;
    this.onChange();
  }

  /** Let clicks select the objects of a layer, or not. */
  setSelectable(layer: Layer, selectable: boolean): void {
    layer.selectable = selectable;
    this.onChange();
  }

  /** The layer that an object is in, or null for the OSM data. */
  layerOf(entity: Entity): Layer | null {
    return this.list.find(l => l.renderer.graph.entity(entity.type, entity.id) === entity) ?? null;
  }

  /** The object of the highest layer at map pixels, a way for its nodes, in layers whose objects a click selects or in `all`. */
  objectAt(x: number, y: number, all: boolean): LayerObject | null {
    for (const layer of this.list) {
      if (!layer.visible || !(all || layer.selectable)) continue;
      const hit = layer.renderer.hitTest(x, y);
      const entity = hit instanceof Node ? hit.parentWays[0] ?? hit : hit;
      if (entity instanceof Node || entity instanceof Way) return { entity, layer };
    }
    return null;
  }

  /** Highlight the object under the mouse, if any. */
  hover(object: LayerObject | null): void {
    if (object?.entity === this.hovered?.entity) return;
    if (this.hovered) this.hovered.layer.renderer.selection.hover = null;
    if (object) object.layer.renderer.selection.hover = object.entity;
    this.hovered = object;
    this.onChange();
  }

  /** Name a layer, unless the name is empty or used by another one, and return its name now. */
  rename(layer: Layer, name: string): string {
    if (name.trim() && !this.list.some(l => l.name === name.trim())) layer.name = name.trim();
    return layer.name;
  }

  /** Delete a layer. */
  remove(layer: Layer): void {
    this.list.splice(this.list.indexOf(layer), 1);
    this.onChange();
  }

  /** The name, with a number if another layer has it. */
  private unusedName(name: string): string {
    let unused = name;
    for (let i = 2; this.list.some(l => l.name === unused); i++) unused = `${name} (${i})`;
    return unused;
  }
}

/** The area that groups of nodes cover, in degrees. */
export function extent(groups: Iterable<Node>[]): { west: number; south: number; east: number; north: number } {
  const area = { west: Infinity, south: Infinity, east: -Infinity, north: -Infinity };
  for (const nodes of groups) {
    for (const { lat, lon } of nodes) {
      area.west = Math.min(area.west, lon);
      area.east = Math.max(area.east, lon);
      area.south = Math.min(area.south, lat);
      area.north = Math.max(area.north, lat);
    }
  }
  return area;
}

/** Take the spare nodes out of all ways, all at once since tracks can be long. */
function simplifyAll(graph: Graph, tolerance: number): void {
  for (const way of graph.ways.values()) {
    const spare = findSpare(way, () => true, tolerance);
    if (!spare) continue;
    way.nodes = way.nodes.filter(n => !spare.has(n));
    for (const n of spare) graph.nodes.delete(n.id);
  }
}
