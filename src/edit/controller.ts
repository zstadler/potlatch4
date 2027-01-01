import {
  BeginWayAction, CompositeUndoableAction, CreateEntityAction, CreatePOIAction, JoinNodeAction, MergeNodesAction, MergeWaysAction, MoveWayAction,
  ReplaceNodeWithNewAction, SplitWayAction, UndoStack, UnjoinNodeAction, type Perform
} from '../osm/actions';
import type { Layer } from '../layers/layers';
import { MoveFromLayerAction, type LayerObject } from '../layers/move';
import { Entity, Graph, isOlder, Node, Relation, Way, type JsonElement, type Tags } from '../osm/model';
import { multipolygonMembers, type MultipolygonMembers } from '../osm/multipolygon';
import { RevertAction } from '../osm/revert';
import { distance } from '../osm/save';
import type { Renderer } from '../render/renderer';
import { circularise, distanceFromWay, intersects, latp2lat, parallel, quadrilateralise, simplify, straighten } from './shapes';

/** A mouse event on the map, in map pixels and degrees (Potlatch 3 MouseEvent with localX/localY). */
export interface MapMouseEvent {
  type: 'down' | 'up' | 'move';
  x: number;
  y: number;
  lat: number;
  lon: number;
  shiftKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
}

/** What the controller needs from the map view. */
export interface EditorMap {
  /** Map pixels to lat/lon. */
  toLatLon(x: number, y: number): { lat: number; lon: number };
  /** Lat/lon to map pixels. */
  toPoint(lat: number, lon: number): { x: number; y: number };
  /** Visible bounds in degrees. */
  bounds(): { west: number; south: number; east: number; north: number };
  /** Whether the map is zoomed in enough to add a way or a point (Potlatch 3 Map.isEditable). */
  isEditable(): boolean;
  /** Centre the map on lat/lon. */
  panTo(lat: number, lon: number): void;
  /** Redraw the data. */
  redraw(): void;
  /** Redraw the drawing layer above the data, such as the line being drawn. */
  redrawDrag(): void;
  /** Do not pass on the release of a mouse button that is pressed now. */
  ignorePress(): void;
  /** The object of a layer at map pixels, in layers whose objects a click selects or in `all`. */
  layerObjectAt(x: number, y: number, all: boolean): LayerObject | null;
  /** The layer that an object is in, or null for the OSM data. */
  layerOf(entity: Entity): Layer | null;
  /** Redraw the layers. */
  redrawLayers(): void;
}

/** Pixels from the last node drawn within which a click counts as a click on it. */
const DOUBLE_CLICK_TOLERANCE = 3;

/** Ctrl+click on a Mac is a right click, so Cmd does there what Ctrl does elsewhere. */
function ctrl(e: { ctrlKey: boolean; metaKey?: boolean }): boolean {
  return e.ctrlKey || !!e.metaKey;
}

/** Whether a click moves an object of a layer into the OSM data: with Alt, or with Ctrl and Shift where Alt+click moves windows. */
function pulls(e: MapMouseEvent): boolean {
  return e.altKey || (ctrl(e) && e.shiftKey);
}

/** Potlatch 3's "focus" of a mouse event: a node's first way, else the node or the way itself (ControllerState.getTopLevelFocusEntity). */
function focusOf(entity: Entity | null): Entity | null {
  if (entity instanceof Node) return entity.parentWays[0] ?? entity;
  return entity instanceof Way ? entity : null;
}

/**
 * The editing controller: it passes mouse and key events to the current state, which acts on them and returns the
 * next state (Potlatch 3 EditController).
 */
export class EditController {
  state: ControllerState;
  graph: Graph;
  undo: UndoStack;
  renderer: Renderer;
  map: EditorMap;
  /** Called when the selection changes, with the selected entities. */
  onSelectionChange: (selection: Entity[]) => void = () => {};
  /** Called with a short message for the user, as Potlatch 3's alerts. */
  onAlert: (message: string) => void = () => {};
  /** Called with the objects to return to the server's version, after asking. */
  onRevert: (entities: Entity[]) => void = () => {};
  /** Called to show an object's history. */
  onHistory: (entity: Entity) => void = () => {};
  /** The source tag of the current background, for B, or null for none. */
  sourceTag: () => string | null = () => null;
  /** Tags copied from the last tagged node and way left, for R (Potlatch 3 EditController.clipboards). */
  clipboards: { node?: Tags; way?: Tags } = {};
  /** Relation memberships copied from the last node and way left, for Shift+R (Potlatch 3 relationClipboards). */
  relationClipboards: { node?: { relation: Relation; role: string }[]; way?: { relation: Relation; role: string }[] } = {};
  /** How far simplifying may move a line, in degrees (Potlatch 3 simplify_tolerance). */
  simplifyTolerance = 0.00005;
  /** The last mouse position, for keys that act at the mouse (Potlatch 3 layer.mouseX/mouseY). */
  mouse = { x: 0, y: 0 };
  /** The object of a layer that the mouse was pressed on, and the press. */
  private pressed: { object: LayerObject; event: MapMouseEvent } | null = null;
  /** The layers that show selected objects. */
  private shownLayers = new Set<Renderer>();
  /** What draws the objects being dragged. */
  dragRenderers = new Set<Renderer>();

  /** Create the controller with nothing selected. */
  constructor(graph: Graph, undo: UndoStack, renderer: Renderer, map: EditorMap) {
    this.graph = graph;
    this.undo = undo;
    this.renderer = renderer;
    this.map = map;
    this.state = new NoSelection();
    this.state.controller = this;
  }

  /** Make `newState` current, leaving the old one (Potlatch 3 EditController.setState). */
  setState(newState: ControllerState): void {
    if (newState === this.state) return;
    this.state.exitState(newState);
    newState.controller = this;
    this.state = newState;
    newState.enterState();
    this.showSelection();
  }

  /** The state for selecting `sel` (Potlatch 3 EditController.findStateForSelection). */
  findStateForSelection(sel: Entity[]): ControllerState {
    if (sel.length === 0) return new NoSelection();
    if (sel.length > 1) return new SelectedMultiple(sel);
    const e = sel[0];
    if (e instanceof Way) return new SelectedWay(e);
    if (e instanceof Node && e.hasParentWays) return new SelectedWayNode(e.parentWays[0], e.parentWays[0].nodes.indexOf(e));
    if (e instanceof Node) return new SelectedPOINode(e);
    return new SelectedRelation(e as Relation);
  }

  /** Select `sel`, as a click or the address does. */
  select(sel: Entity[]): void {
    this.setState(this.findStateForSelection(sel));
  }

  /** Create a POI with tags and select it (Potlatch 3 potlatch2.mxml dragDropHandler). */
  createPOI(tags: Tags, lat: number, lon: number): void {
    const action = new CreatePOIAction(p => this.createNode({ ...tags }, lat, lon, p));
    this.undo.addAction(action);
    this.setState(new SelectedPOINode(action.node!));
  }

  /** Pass a mouse event to the current state. Returns whether the mouse now draws, instead of moving the map. */
  mouseEvent(e: MapMouseEvent, entity: Entity | null): boolean {
    this.mouse = { x: e.x, y: e.y };
    if (e.type === 'down') {
      const object = entity || !this.usesLayers ? null : this.map.layerObjectAt(e.x, e.y, pulls(e));
      this.pressed = object && { object, event: e };
    }
    if (this.pressed && e.type !== 'move') {
      if (e.type === 'up' && this.usesLayers && !this.pressed.object.entity.deleted) this.setState(this.clickLayer(this.pressed.object, this.pressed.event));
      return false;
    }
    this.setState(this.state.processMouseEvent(e, entity));
    return this.state instanceof DrawRectangle || this.state instanceof SelectArea;
  }

  /** Whether a click can select or move an object of a layer. Drawing goes on over it, as in Potlatch 3. */
  get usesLayers(): boolean {
    return !(this.state instanceof DrawWay || this.state instanceof Measurement || this.state instanceof SelectedParallelWay);
  }

  /** The data that an object is in: the OSM data or a layer's. */
  graphOf(entity: Entity): Graph {
    return this.map.layerOf(entity)?.renderer.graph ?? this.graph;
  }

  /** What draws an object. */
  rendererOf(entity: Entity): Renderer {
    return this.map.layerOf(entity)?.renderer ?? this.renderer;
  }

  /**
   * The state after a click on an object of a layer: it is moved into the OSM data, or with Ctrl added to the
   * selection or taken out of it, or selected (Potlatch 3 ControllerState.sharedMouseEvents).
   */
  private clickLayer(object: LayerObject, event: MapMouseEvent): ControllerState {
    const { selection } = this.state;
    if (pulls(event)) return this.moveFromLayer(object, event.altKey && ctrl(event) ? selection.filter(e => !this.map.layerOf(e)) : []);
    if (!ctrl(event)) return this.findStateForSelection([object.entity]);
    return this.findStateForSelection(selection.includes(object.entity) ? selection.filter(e => e !== object.entity) : [...selection, object.entity]);
  }

  /**
   * Move an object of a layer, with the selected ones of the same layer, into the OSM data, and select the new ones with
   * `others`. Each is an undo step, as in Potlatch 3.
   */
  private moveFromLayer({ entity, layer }: LayerObject, others: Entity[]): ControllerState {
    const objects = this.state.selection.filter((e): e is Node | Way => this.map.layerOf(e) === layer && !(e instanceof Relation));
    const moved = [...new Set([...objects, entity])].map(e => {
      const action = new MoveFromLayerAction(e, this.graph);
      this.undo.addAction(action);
      return action.moved;
    });
    return this.findStateForSelection([...others, ...moved]);
  }

  /** Undo the last action, as the Z key does. */
  undoEdit(): void {
    this.setState(this.state.undoEdit());
  }

  /** Redo the last undone action, as Shift+Z does. */
  redoEdit(): void {
    this.setState(this.state.redoEdit());
  }

  /**
   * Delete the selected objects as one action (Potlatch 3 Toolbox.doDelete). A way just begun, with one node, is
   * undone as when drawing stops, so that undo cannot bring it back.
   */
  deleteSelection(): void {
    const s = this.state;
    if (s instanceof SelectedWayNode) {
      this.setState(s.deleteNode());
      return;
    }
    if (!(s instanceof DrawWay && s.selectedWay!.nodes.length === 1)) {
      const undo = new CompositeUndoableAction('Delete objects');
      for (const e of s.selection) e.remove(undo.push);
      this.undo.addAction(undo);
    }
    this.setState(new NoSelection());
  }

  /** Reverse the selected ways as one action (Potlatch 3 Toolbox.doReverseDirection). */
  reverseSelection(): void {
    const undo = new CompositeUndoableAction('Reverse direction of objects');
    for (const e of this.state.selection) if (e instanceof Way) e.reverseNodes(undo.push);
    this.undo.addAction(undo);
  }

  /** Straighten the selected ways as one action. Potlatch 3 skips the ways after one that is too bendy (Potlatch 3 Toolbox.doStraighten). */
  straightenSelection(): void {
    const undo = new CompositeUndoableAction('Straighten objects');
    const bendy = this.selectedWays.filter(w => !straighten(w, n => this.onScreen(n), undo.push));
    this.undo.addAction(undo);
    if (bendy.length > 0) this.onAlert('Too bendy to straighten');
  }

  /** Make the selected areas round as one action (Potlatch 3 Toolbox.doCircularise). */
  circulariseSelection(): void {
    const undo = new CompositeUndoableAction('Make objects circular');
    for (const w of this.selectedWays) circularise(w, (tags, lat, lon, p) => this.graphOf(w).createNode(tags, lat, lon, p), undo.push);
    this.undo.addAction(undo);
  }

  /** Make the selected areas, and those of the selected nodes, right-angled as one action (Potlatch 3 Toolbox.doQuadrilateralise). */
  quadrilateraliseSelection(): void {
    this.quadrilateralise(this.selectedAreas);
  }

  /** Make areas right-angled as one action, and say when one can't be, where Potlatch 3 says nothing. */
  quadrilateralise(ways: Way[]): void {
    const undo = new CompositeUndoableAction('Make objects right-angled');
    const failed = ways.filter(w => !quadrilateralise(w, undo.push));
    this.undo.addAction(undo);
    if (failed.length > 0) this.onAlert("Couldn't make right-angled");
  }

  /** The selected ways. */
  get selectedWays(): Way[] {
    return this.state.selection.filter((e): e is Way => e instanceof Way);
  }

  /** The selected areas, and the areas of the selected nodes. */
  get selectedAreas(): Way[] {
    return [...new Set(this.state.selection.flatMap(e => (e instanceof Node ? e.parentWays : e instanceof Way ? [e] : [])))].filter(w => w.isArea());
  }

  /** Start a way parallel to the selected one (Potlatch 3 Toolbox.doParallelise). */
  parallelWay(): void {
    this.setState(new SelectedParallelWay(this.state.selectedWay!));
  }

  /** Split the way at the selected node (Potlatch 3 Toolbox.doSplit). */
  splitWay(): void {
    this.setState((this.state as SelectedWayNode).splitWay());
  }

  /** Make a multipolygon of the selected areas, or merge the selected ways (Potlatch 3 Toolbox.doMerge). */
  mergeWays(): void {
    const s = this.state as SelectedMultiple;
    this.setState(s.multipolygonMembers() ? s.createMultipolygon() : s.mergeWays());
  }

  /**
   * Return objects to the server's version, with the nodes of ways, and select them. Drawing and dragging stop first
   * (Potlatch 3 ControllerState.revertHandler).
   */
  revert(entities: Entity[], elements: JsonElement[]): void {
    const way = this.state instanceof SelectedWayNode ? this.state.shownWay : null;
    this.setState(new NoSelection());
    this.undo.addAction(new RevertAction(this.graph, elements));
    const index = way ? way.nodes.indexOf(entities[0] as Node) : -1;
    if (way && index !== -1) this.setState(new SelectedWayNode(way, index));
    else this.select(entities.map(e => this.graph.entity(e.type, e.id)!));
  }

  /** Pass a key press to the current state; returns whether the state used it. */
  keyEvent(e: KeyboardEvent): boolean {
    const next = this.state.processKeyboardEvent(e);
    if (next) this.setState(next);
    return next !== null;
  }

  /** Show the current state's selection on the map, and report it. */
  showSelection(): void {
    const s = this.state;
    const before = this.shownLayers;
    this.shownLayers = new Set(s.selection.map(e => this.rendererOf(e)).filter(r => r !== this.renderer));
    for (const renderer of new Set([this.renderer, ...before, ...this.shownLayers])) {
      const sel = renderer.selection;
      const own = s.selection.filter(e => this.rendererOf(e) === renderer);
      sel.selected = own[0] ?? null;
      sel.multiple = own.slice(1);
      sel.way = own.length > 0 || renderer === this.renderer ? s.shownWay : null;
      sel.hoverWay = s.hoverWay;
    }
    if (before.size > 0 || this.shownLayers.size > 0) this.map.redrawLayers();
    this.map.redraw();
    this.map.redrawDrag();
    this.onSelectionChange(s.selection);
  }

  /**
   * Draw `entities`, with the nodes of their ways, on the drag layer until `endDrag`, so that each mouse move redraws
   * only them.
   */
  startDrag(entities: Entity[]): void {
    for (const e of entities) {
      const renderer = this.rendererOf(e);
      this.dragRenderers.add(renderer);
      renderer.dragged.add(e);
      if (e instanceof Way) for (const n of e.nodes) renderer.dragged.add(n);
    }
    this.redrawDragged();
  }

  /** Draw the dragged entities with the others again. */
  endDrag(): void {
    if (this.dragRenderers.size === 0) return;
    for (const renderer of this.dragRenderers) {
      renderer.dragged.clear();
      renderer.dragOffset = { x: 0, y: 0 };
    }
    this.redrawDragged();
    this.dragRenderers.clear();
    this.map.redrawDrag();
  }

  /** Redraw the data, and the layers if objects of theirs are dragged. */
  private redrawDragged(): void {
    this.map.redraw();
    if ([...this.dragRenderers].some(r => r !== this.renderer)) this.map.redrawLayers();
  }

  /** The lat/lon at the last mouse position. */
  mouseLatLon(): { lat: number; lon: number } {
    return this.map.toLatLon(this.mouse.x, this.mouse.y);
  }

  /** Create a node, for actions that make nodes. */
  createNode = (tags: Record<string, string>, lat: number, lon: number, performAction: Perform): Node => this.graph.createNode(tags, lat, lon, performAction);

  /** Pan the map to lat/lon if it is off screen (Potlatch 3 Map.scrollIfNeeded). */
  scrollIfNeeded(lat: number, lon: number): void {
    const b = this.map.bounds();
    if (lat > b.north || lat < b.south || lon < b.west || lon > b.east) this.map.panTo(lat, lon);
  }

  /** Whether a node is on screen (Potlatch 3 Node.within with the map edges). */
  onScreen(n: Node): boolean {
    const b = this.map.bounds();
    return !n.deleted && n.lon >= b.west && n.lon <= b.east && n.lat >= b.south && n.lat <= b.north;
  }

  /**
   * Insert a node into `way` at lat/lon, or move the way's node next to it when the point is close to it
   * (Potlatch 3 Way.insertNodeOrMoveExisting). A point before the first node moves that node, where Potlatch 3 fails.
   */
  insertNodeOrMoveExisting(way: Way, lat: number, lon: number, performAction: Perform): void {
    const q = { x: lon, y: latp(lat) };
    let dist = Infinity;
    let index = 1;
    let u = 0;
    for (let i = 1; i < way.nodes.length; i++) {
      const a = { x: way.nodes[i - 1].lon, y: way.nodes[i - 1].latp };
      const b = { x: way.nodes[i].lon, y: way.nodes[i].latp };
      const dab = { x: a.x - b.x, y: a.y - b.y };
      const daq = { x: a.x - q.x, y: a.y - q.y };
      const dbq = { x: b.x - q.x, y: b.y - q.y };
      const inv = 1 / (dab.x ** 2 + dab.y ** 2);
      const t = (dab.x * daq.x + dab.y * daq.y) * inv;
      if (t < 0) continue;
      const d = t <= 1 ? (dab.x * dbq.y - dab.y * dbq.x) ** 2 * inv : dbq.x ** 2 + dbq.y ** 2;
      if (d < dist) {
        dist = d;
        index = i;
        u = t;
      }
    }
    if (u < 0.15) way.nodes[index - 1].setLatLon(lat, lon, performAction);
    else if (u > 0.85) way.nodes[index].setLatLon(lat, lon, performAction);
    else way.insertNode(index, this.createNode({}, lat, lon, performAction), performAction);
  }
}

/** Latitude in Mercator projection. */
function latp(lat: number): number {
  return 180 / Math.PI * Math.log(Math.tan(Math.PI / 4 + lat * (Math.PI / 180) / 2));
}

/**
 * A state of the controller, such as "way selected" or "drawing a way". It handles mouse and key events and returns
 * the next state (Potlatch 3 ControllerState).
 */
export abstract class ControllerState {
  controller!: EditController;
  selection: Entity[] = [];

  /** Act on a mouse event over `entity` (or over nothing) and return the next state. */
  abstract processMouseEvent(event: MapMouseEvent, entity: Entity | null): ControllerState;

  /** Act on a key press and return the next state, or null for a key that this state does not use. */
  abstract processKeyboardEvent(event: KeyboardEvent): ControllerState | null;

  /** Called when the state becomes current. */
  enterState(): void {}

  /** Called when another state replaces this one. */
  exitState(_newState: ControllerState): void {}

  /** The first selected entity. */
  get firstSelected(): Entity | null {
    return this.selection[0] ?? null;
  }

  /** The way that is selected, or whose node is selected. */
  get selectedWay(): Way | null {
    return this.firstSelected instanceof Way ? this.firstSelected : null;
  }

  /** The way whose nodes are shown. */
  get shownWay(): Way | null {
    return this.selectedWay;
  }

  /** A way whose nodes are shown while hovering. */
  get hoverWay(): Way | null {
    return null;
  }

  /** Draw on the layer above the data, such as the line being drawn. */
  drawDrag(_ctx: CanvasRenderingContext2D): void {}

  /** The undo stack's perform function. */
  protected get addAction(): Perform {
    return this.controller.undo.addAction;
  }

  /** Undo the last action. */
  undoEdit(): ControllerState {
    this.controller.undo.undo();
    return this;
  }

  /** Redo the last undone action. One that brings back a way just begun continues drawing it, as before its undo. */
  redoEdit(): ControllerState {
    const undo = this.controller.undo;
    undo.redo();
    const last = undo.lastAction;
    const way = last instanceof BeginWayAction ? last.way : last instanceof CreateEntityAction && last.entity instanceof Way ? last.entity : null;
    if (!way || way.deleted || way.nodes.length !== 1 || (this instanceof DrawWay && this.selectedWay === way)) return this;
    return new DrawWay(way, true, false);
  }

  /**
   * Keys that work in most states (Potlatch 3 ControllerState.sharedKeyboardEvents): 0 removes the tags, B sets the
   * source tag, E measures a distance, H shows the history, Esc returns to the server's version, Z and Shift+Z undo
   * and redo.
   */
  protected sharedKeyboardEvents(event: KeyboardEvent): ControllerState | null {
    if (ctrl(event) || event.altKey) return null;
    if (event.keyCode === 48) {
      this.removeTags();
      return this;
    }
    if (event.keyCode === 66) {
      this.setSourceTag();
      return this;
    }
    if (event.keyCode === 69 && !(this instanceof DrawWay && this.selectedWay!.nodes.length === 1)) return new Measurement(this);
    if (event.keyCode === 72) {
      this.showHistory();
      return this;
    }
    if (event.code === 'Escape') {
      const saved = this.selection.filter(e => e.id > 0);
      if (saved.length > 0) this.controller.onRevert(saved);
      return this;
    }
    if (event.keyCode !== 90) return null;
    return event.shiftKey ? this.redoEdit() : this.undoEdit();
  }

  /** Show the history of the selected object, if it is in OSM (Potlatch 3 ControllerState.showHistory). */
  private showHistory(): void {
    const c = this.controller;
    const entity = this.firstSelected;
    if (!entity) c.onAlert("Can't show history, nothing selected");
    else if (entity.id < 0) c.onAlert("Can't show history of an unsaved object");
    else c.onHistory(entity);
  }

  /** Make a way right-angled if it is an area. */
  protected makeRightAngled(way: Way): void {
    if (way.isArea()) this.controller.quadrilateralise([way]);
  }

  /** Remove all tags from the selection as one action (Potlatch 3 ControllerState.removeTags). */
  protected removeTags(): void {
    if (this.selection.length === 0) return;
    const undo = new CompositeUndoableAction('Remove tags');
    for (const e of this.selection) for (const k of Object.keys(e.tags)) e.setTag(k, null, undo.push);
    this.controller.undo.addAction(undo);
  }

  /** Tag the one selected object with the current background as its source (Potlatch 3 ControllerState.setSourceTag). */
  protected setSourceTag(): void {
    const tag = this.controller.sourceTag();
    if (this.selection.length !== 1 || !tag) return;
    this.selection[0].setTag('source', tag, this.addAction);
  }

  /** Add the copied tags of `entity`'s type to it as one action (Potlatch 3 ControllerState.repeatTags). */
  protected repeatTags(entity: Entity): void {
    const tags = this.controller.clipboards[entity.type as 'node' | 'way'];
    if (!tags) return;
    const undo = new CompositeUndoableAction('Repeat tags');
    for (const [k, v] of Object.entries(tags)) entity.setTag(k, v, undo.push);
    this.controller.undo.addAction(undo);
  }

  /**
   * Add `entity` to the copied relations it is not in, with their roles, once per relation, where Potlatch 3 adds it
   * twice to a relation the copied object was in twice (Potlatch 3 ControllerState.repeatRelations).
   */
  protected repeatRelations(entity: Entity): void {
    const list = this.controller.relationClipboards[entity.type as 'node' | 'way'];
    if (!list) return;
    const undo = new CompositeUndoableAction('Repeat relations');
    const added = new Set<Relation>();
    for (const { relation, role } of list) {
      if (relation.deleted || added.has(relation) || relation.graph !== this.controller.graphOf(entity) || relation.findEntityMemberIndex(entity) !== -1) continue;
      relation.appendMember({ type: entity.type, ref: entity.id, role }, undo.push);
      added.add(relation);
    }
    this.controller.undo.addAction(undo);
    if (added.size > 0) this.controller.onAlert(`${added.size} relation(s) added to ${entity.type}.`);
  }

  /** Copy a tagged object's tags, and the relations of one in any, for R and Shift+R (Potlatch 3 exitState). */
  protected copyTagsAndRelations(entity: Entity): void {
    const type = entity.type as 'node' | 'way';
    if (Object.keys(entity.tags).length > 0) this.controller.clipboards[type] = { ...entity.tags };
    if (entity.parentRelations.length > 0) this.controller.relationClipboards[type] = entity.memberships.map(m => ({ relation: m.relation, role: m.role }));
  }

  /** Mouse behaviour common to most states (Potlatch 3 ControllerState.sharedMouseEvents). */
  protected sharedMouseEvents(event: MapMouseEvent, entity: Entity | null): ControllerState | null {
    const focus = focusOf(entity);
    if (event.type === 'down') {
      const way = this.selectedWay;
      if (entity instanceof Node && way && entity.parents.has(way)) return new DragWayNode(way, way.nodes.indexOf(entity), event, false);
      if (entity && this.selection.includes(entity)) return new DragSelection(this.selection, event);
      if (entity) return this.controller.findStateForSelection([entity]);
      if (ctrl(event) && !event.shiftKey) return new SelectArea(event, this);
    } else if (event.type === 'up' && focus === null && !ctrl(event)) {
      return this instanceof NoSelection ? null : new NoSelection();
    }
    return null;
  }
}

/** Go back to the state before a temporary one. A way node is selected anew, as undo can change its index. */
function resume(previous: ControllerState): ControllerState {
  const way = previous.shownWay!;
  return previous instanceof SelectedWayNode ? new SelectedWayNode(way, way.nodes.indexOf(previous.selection[0] as Node)) : previous;
}

/** Nothing selected: a click on empty map starts a way (Potlatch 3 NoSelection). */
export class NoSelection extends ControllerState {
  /** Start a new way with a click on empty map. */
  override processMouseEvent(event: MapMouseEvent, entity: Entity | null): ControllerState {
    const cs = this.sharedMouseEvents(event, entity);
    if (cs) return cs;
    if (event.type === 'up' && focusOf(entity) === null && this.controller.map.isEditable()) {
      const begin = new BeginWayAction();
      const startNode = this.controller.graph.createNode({}, event.lat, event.lon, begin.push);
      const way = this.controller.graph.createWay({}, [startNode], begin.push);
      begin.way = way;
      this.controller.undo.addAction(begin);
      return new DrawWay(way, true, false);
    }
    return this;
  }

  /** Shared keys only. */
  override processKeyboardEvent(event: KeyboardEvent): ControllerState | null {
    return this.sharedKeyboardEvents(event);
  }
}

/** A way is selected (Potlatch 3 SelectedWay). */
export class SelectedWay extends ControllerState {
  protected initWay: Way;
  private clicked: { x: number; y: number } | null;
  private wayList: Way[] | null;
  private initIndex: number;

  /** Select `way`; `point` and `ways` let "/" cycle through the ways at the clicked point. */
  constructor(way: Way, point: { x: number; y: number } | null = null, ways: Way[] | null = null, index = 0) {
    super();
    this.initWay = way;
    this.clicked = point;
    this.wayList = ways;
    this.initIndex = index;
  }

  /** Start a way from a node (Shift), insert a node (Shift), or add to the selection (Ctrl). */
  override processMouseEvent(event: MapMouseEvent, entity: Entity | null): ControllerState {
    if (event.type === 'move') return this;
    const way = this.initWay;
    const focus = focusOf(entity);
    if (event.type === 'down' && entity instanceof Node && entity.parents.has(way) && event.shiftKey) {
      return new DrawWay(this.controller.graph.createWay({}, [entity], this.addAction), true, false);
    } else if (event.type === 'down' && entity instanceof Way && focus === way && event.shiftKey) {
      return new DragWayNode(way, -1, event, true);
    } else if (event.type === 'down' && entity instanceof Node && focus !== way && event.shiftKey && !this.controller.map.layerOf(way)) {
      way.insertNodeAtClosestPosition(entity, false, this.addAction);
      return this;
    } else if (event.type === 'down' && ctrl(event) && !event.altKey && entity && entity !== way) {
      return new SelectedMultiple([way, entity]);
    } else if (event.type === 'up' && focus === way) {
      return this;
    }
    return this.sharedMouseEvents(event, entity) ?? this;
  }

  /** "/" cycles ways, Shift+Delete deletes, N goes to the other end, P draws a parallel way, Q makes right-angled, V reverses, Y simplifies, "," and "." select a node. In a layer, only "/", Shift+Delete and R work, as in Potlatch 3. */
  override processKeyboardEvent(event: KeyboardEvent): ControllerState | null {
    switch (event.code) {
      case 'Slash': return this.cycleWays();
      case 'Backspace':
      case 'Delete': if (event.shiftKey) return this.deleteWay(); break;
    }
    if (event.keyCode === 82) {
      if (event.shiftKey) this.repeatRelations(this.initWay);
      else this.repeatTags(this.initWay);
      return this;
    }
    if (this.controller.map.layerOf(this.initWay)) return this.sharedKeyboardEvents(event);
    if (event.code === 'Comma' || event.code === 'Period') return new SelectedWayNode(this.initWay, this.initIndex);
    switch (event.keyCode) {
      case 78: this.otherEnd(); return this;
      case 80: return new SelectedParallelWay(this.initWay);
      case 81: this.makeRightAngled(this.initWay); return this;
      case 86: this.initWay.reverseNodes(this.addAction); return this;
      case 89: this.simplify(); return this;
    }
    return this.sharedKeyboardEvents(event);
  }

  /** Select the next way at the clicked point. */
  private cycleWays(): ControllerState {
    if (!this.clicked || (this.wayList && this.wayList.length < 2)) return this;
    let list = this.wayList ?? [this.initWay, ...this.controller.rendererOf(this.initWay).waysAt(this.clicked.x, this.clicked.y, this.initWay)];
    list = [...list.slice(1), list[0]];
    const index = list[0].nodes.indexOf(this.initWay.nodes[this.initIndex]);
    return new SelectedWay(list[0], this.clicked, list, index);
  }

  /** Take out the nodes that make little difference to the way's shape. */
  simplify(): void {
    const c = this.controller;
    if (!simplify(this.initWay, n => c.onScreen(n), c.simplifyTolerance, this.addAction)) c.onAlert('Too small to simplify');
  }

  /** Delete the selected way. */
  deleteWay(): ControllerState {
    this.initWay.remove(this.addAction);
    return new NoSelection();
  }

  /** Show the end of the way that is off screen, else its first node. */
  otherEnd(): void {
    const way = this.initWay;
    const n = this.controller.onScreen(way.nodes[0]) ? way.nodes[way.nodes.length - 1] : way.nodes[0];
    this.controller.scrollIfNeeded(n.lat, n.lon);
  }

  /** Select the way. */
  override enterState(): void {
    this.selection = [this.initWay];
  }

  /** Copy the way's tags and relations for R and Shift+R. */
  override exitState(_newState: ControllerState): void {
    if (!this.initWay.deleted) this.copyTagsAndRelations(this.initWay);
  }
}

/** Joining a selected node to what is under it, for way nodes and POIs (Potlatch 3 SelectedNode). */
abstract class SelectedNode extends ControllerState {
  /** The selected node. */
  get selectedNode(): Node {
    return this.firstSelected as Node;
  }

  /**
   * Merge the node with all the nodes at its place, else with a POI within 10 pixels, else with a node of a way under
   * it within 10 pixels, else add it to the ways under it.
   */
  join(): ControllerState {
    const node = this.selectedNode;
    const c = this.controller;
    const p = c.map.toPoint(node.lat, node.lon);
    const graph = c.graphOf(node);
    const dupes = graph.nodesAtPosition(node.lat, node.lon).filter(n => n !== node);
    if (dupes.length > 0) return this.doMergeNodes(...dupes);
    for (const n of graph.nodes.values()) {
      if (n.deleted || n.hasParentWays || n === node || (this.selectedWay && n.parents.has(this.selectedWay))) continue;
      const q = c.map.toPoint(n.lat, n.lon);
      if (Math.abs(q.x - p.x) <= 10 && Math.abs(q.y - p.y) <= 10) return this.doMergeNodes(n);
    }
    const ways = c.rendererOf(node).waysAt(p.x, p.y, this.selectedWay);
    for (const w of ways) {
      for (const n of w.nodes) {
        const q = c.map.toPoint(n.lat, n.lon);
        if (n !== node && Math.abs(q.x - p.x) + Math.abs(q.y - p.y) < 10) return this.doMergeNodes(n);
      }
    }
    if (ways.length > 0) c.undo.addAction(new JoinNodeAction(node, ways));
    return this;
  }

  /** Merge the selected node and `others` into the oldest of them, where Potlatch 3 keeps the other one, then select the merged node. */
  private doMergeNodes(...others: Node[]): ControllerState {
    const nodes = [this.selectedNode, ...others];
    const keep = nodes.reduce((a, b) => (isOlder(b, a) ? b : a));
    const ways = nodes.flatMap(n => n.parentWays);
    const merges = nodes.filter(n => n !== keep).map(n => new MergeNodesAction(keep, n, ways));
    const action = new CompositeUndoableAction(`Merge nodes ${nodes.map(n => n.id).join(' ')}`);
    merges.forEach(action.push);
    this.controller.undo.addAction(action);
    this.controller.onAlert(merges.some(m => m.tagsMerged) ? 'Nodes merged: check conflicting tags' : 'Nodes merged');
    return this.controller.findStateForSelection([keep]);
  }
}

/** A node of a way is selected (Potlatch 3 SelectedWayNode). */
export class SelectedWayNode extends SelectedNode {
  private parentWay: Way;
  private initIndex: number;
  private selectedIndex: number;

  /** Select the node at `index` of `way`. */
  constructor(way: Way, index: number) {
    super();
    this.parentWay = way;
    this.initIndex = index;
    this.selectedIndex = index;
  }

  /** The way of the selected node. */
  override get selectedWay(): Way {
    return this.parentWay;
  }

  /** Start a way (Shift+click a node), select another node of the way, or insert a node (Shift). */
  override processMouseEvent(event: MapMouseEvent, entity: Entity | null): ControllerState {
    if (event.type === 'move') return this;
    const focus = focusOf(entity);
    if (event.type === 'up' && entity instanceof Node && event.shiftKey) {
      return new DrawWay(this.controller.graph.createWay({}, [entity], this.addAction), true, false);
    } else if (event.type === 'up' && entity instanceof Node && focus === this.parentWay) {
      return selectOrEdit(this.parentWay, this.parentWay.nodes.indexOf(entity));
    } else if (event.type === 'down' && entity instanceof Way && focus === this.parentWay && event.shiftKey) {
      return new DragWayNode(this.parentWay, -1, event, true);
    } else if (event.type === 'up' && !entity && event.shiftKey) {
      const undo = new CompositeUndoableAction('Insert node');
      this.controller.insertNodeOrMoveExisting(this.parentWay, event.lat, event.lon, undo.push);
      this.controller.undo.addAction(undo);
      return new SelectedWay(this.parentWay);
    }
    return this.sharedMouseEvents(event, entity) ?? this;
  }

  /** "-" removes, X splits, N, O, Q, W, "/", J, Shift+J, Delete, "," and "." as in Potlatch 3. */
  override processKeyboardEvent(event: KeyboardEvent): ControllerState | null {
    switch (event.code) {
      case 'Minus':
      case 'NumpadSubtract': return this.removeNode();
      case 'Slash': return this.cycleWays();
      case 'Backspace':
      case 'Delete': return this.deleteNode();
      case 'Comma': return this.stepNode(event.shiftKey ? -10 : -1);
      case 'Period': return this.stepNode(event.shiftKey ? +10 : +1);
    }
    switch (event.keyCode) {
      case 88: return this.splitWay();
      case 78: return this.otherEnd();
      case 79: return this.replaceNode();
      case 82: if (event.shiftKey) this.repeatRelations(this.selectedNode); else this.repeatTags(this.selectedNode); return this;
      case 81: this.makeRightAngled(this.parentWay); return this;
      case 87: return new SelectedWay(this.parentWay);
      case 74: return event.shiftKey ? this.unjoin() : this.join();
    }
    return this.sharedKeyboardEvents(event);
  }

  /** Select the next way through the node. */
  private cycleWays(): ControllerState {
    const node = this.selectedNode;
    const wayList = node.parentWays;
    if (wayList.length === 1) return this;
    wayList.splice(wayList.indexOf(this.parentWay), 1);
    const index = wayList[0].nodes.indexOf(this.parentWay.nodes[this.initIndex]);
    return new SelectedWay(wayList[0], this.controller.map.toPoint(node.lat, node.lon), [...wayList, this.parentWay], index);
  }

  /** Select the node. */
  override enterState(): void {
    this.selection = [this.parentWay.nodes[this.initIndex]];
    this.selectedIndex = this.initIndex;
  }

  /** Copy the node's tags and relations for R and Shift+R. */
  override exitState(_newState: ControllerState): void {
    if (!this.selectedNode.deleted) this.copyTagsAndRelations(this.selectedNode);
  }

  /** Replace the node with a new one at the mouse, and drag it (Potlatch 3 SelectedWayNode.replaceNode). */
  replaceNode(): ControllerState {
    const c = this.controller;
    const { lat, lon } = c.mouseLatLon();
    const action = new ReplaceNodeWithNewAction(this.selectedNode, p => c.createNode({}, lat, lon, p));
    c.undo.addAction(action);
    return new DragWayNode(this.parentWay, this.parentWay.nodes.indexOf(action.replacement!), { x: c.mouse.x, y: c.mouse.y }, true);
  }

  /** Split the way at the node; a P-shaped way splits where its loop joins the stem (Potlatch 3 SelectedWayNode.splitWay). */
  splitWay(): ControllerState {
    const n = this.selectedNode;
    const way = this.parentWay;
    let ni = way.nodes.indexOf(n);
    if (way.isPShape() && !way.hasOnceOnly(n)) {
      ni = way.getPJunctionNodeIndex();
    } else if (way.nodes[0] === n || way.nodes[way.nodes.length - 1] === n) {
      return this;
    }
    this.controller.undo.addAction(new SplitWayAction(way, ni, (t, nodes, p) => this.controller.graph.createWay(t, nodes, p)));
    return new SelectedWay(way);
  }

  /** Take the node out of this way, deleting it if it is in nothing else and has no tags. */
  removeNode(): ControllerState {
    const n = this.selectedNode;
    if (n.numParentWays === 1 && this.parentWay.hasOnceOnly(n) && !n.hasInterestingTags()) return this.deleteNode();
    this.parentWay.removeNodeByIndex(this.selectedIndex, this.addAction);
    return new SelectedWay(this.parentWay);
  }

  /** Delete the node. */
  deleteNode(): ControllerState {
    this.selectedNode.remove(this.addAction);
    return new SelectedWay(this.parentWay);
  }

  /** Give the other ways through the node their own node. */
  unjoin(): ControllerState {
    this.controller.undo.addAction(new UnjoinNodeAction(this.selectedNode, this.parentWay, this.controller.createNode));
    return this;
  }

  /** Select the node `delta` along the way: one step loops round, ten steps stop at the ends. */
  stepNode(delta: number): ControllerState {
    const len = this.parentWay.nodes.length;
    let ni: number;
    if (Math.abs(delta) === 1) ni = (this.selectedIndex + delta + len) % len;
    else if (delta < 0) ni = Math.max(this.selectedIndex + delta, 0);
    else ni = Math.min(this.selectedIndex + delta, len - 1);
    const n = this.parentWay.nodes[ni];
    this.controller.scrollIfNeeded(n.lat, n.lon);
    return new SelectedWayNode(this.parentWay, ni);
  }

  /** Show the end of the way that is off screen, else its first node, and select the way. */
  otherEnd(): ControllerState {
    const way = this.parentWay;
    const n = this.controller.onScreen(way.nodes[0]) ? way.nodes[way.nodes.length - 1] : way.nodes[0];
    this.controller.scrollIfNeeded(n.lat, n.lon);
    return new SelectedWay(way);
  }
}

/** Select a way's node, or continue drawing the way when the node is one of its ends (Potlatch 3 SelectedWayNode.selectOrEdit). */
function selectOrEdit(way: Way, index: number): ControllerState {
  const node = way.nodes[index];
  const isFirst = way.nodes[0] === node;
  const isLast = way.nodes[way.nodes.length - 1] === node;
  if (isFirst === isLast) return new SelectedWayNode(way, index);
  return new DrawWay(way, isLast, true);
}

/** A POI is selected (Potlatch 3 SelectedPOINode). */
export class SelectedPOINode extends SelectedNode {
  private initNode: Node;

  /** Select `node`. */
  constructor(node: Node) {
    super();
    this.initNode = node;
  }

  /** Ctrl+click adds to the selection, and Shift+click on empty map draws a rectangle. */
  override processMouseEvent(event: MapMouseEvent, entity: Entity | null): ControllerState {
    if (event.type === 'move') return this;
    if (event.type === 'down' && ctrl(event) && !event.altKey && entity && entity !== this.initNode) return new SelectedMultiple([this.initNode, entity]);
    if (event.type === 'down' && event.shiftKey && !entity && this.controller.map.isEditable() && !this.controller.map.layerOf(this.initNode)) return new DrawRectangle(this.initNode, event);
    if (event.type === 'up' && entity === this.initNode) return this;
    return this.sharedMouseEvents(event, entity) ?? this;
  }

  /** Delete deletes, J joins. */
  override processKeyboardEvent(event: KeyboardEvent): ControllerState | null {
    switch (event.code) {
      case 'Backspace':
      case 'Delete':
        this.initNode.remove(this.addAction);
        return new NoSelection();
    }
    if (event.keyCode === 74) {
      return this.join();
    }
    if (event.keyCode === 82) {
      if (event.shiftKey) this.repeatRelations(this.initNode);
      else this.repeatTags(this.initNode);
      return this;
    }
    return this.sharedKeyboardEvents(event);
  }

  /** Select the node. */
  override enterState(): void {
    this.selection = [this.initNode];
  }

  /** Copy the node's tags and relations for R and Shift+R. */
  override exitState(_newState: ControllerState): void {
    if (!this.initNode.deleted) this.copyTagsAndRelations(this.initNode);
  }
}

/** A relation is selected, as from the address. */
export class SelectedRelation extends ControllerState {
  private relation: Relation;

  /** Select `relation`. */
  constructor(relation: Relation) {
    super();
    this.relation = relation;
  }

  /** Shared mouse behaviour. */
  override processMouseEvent(event: MapMouseEvent, entity: Entity | null): ControllerState {
    if (event.type === 'move') return this;
    return this.sharedMouseEvents(event, entity) ?? this;
  }

  /** Shared keys. */
  override processKeyboardEvent(event: KeyboardEvent): ControllerState | null {
    return this.sharedKeyboardEvents(event);
  }

  /** Select the relation. */
  override enterState(): void {
    this.selection = [this.relation];
  }
}

/** Several entities are selected with Ctrl+click or Ctrl+drag (Potlatch 3 SelectedMultiple). */
export class SelectedMultiple extends ControllerState {
  /** Select `sel`. */
  constructor(sel: Entity[]) {
    super();
    this.selection = sel.slice();
  }

  /** Ctrl+click adds or removes an entity. */
  override processMouseEvent(event: MapMouseEvent, entity: Entity | null): ControllerState {
    if (event.type === 'move') return this;
    if (event.type === 'down' && entity && ctrl(event) && !event.altKey) {
      const i = this.selection.indexOf(entity);
      if (i === -1) this.selection.push(entity);
      else this.selection.splice(i, 1);
      if (this.selection.length > 1) {
        this.controller.showSelection();
        return this;
      }
      return this.controller.findStateForSelection(this.selection);
    }
    if (event.type === 'up' && this.selection.includes(focusOf(entity)!)) return this;
    return this.sharedMouseEvents(event, entity) ?? this;
  }

  /** No way shows its nodes, as in Potlatch 3. */
  override get shownWay(): Way | null {
    return null;
  }

  /** J merges the selected ways, and H makes a multipolygon of the selected areas. */
  override processKeyboardEvent(event: KeyboardEvent): ControllerState | null {
    if (event.keyCode === 74) {
      return this.mergeWays();
    }
    if (event.keyCode === 72) return this.createMultipolygon();
    return this.sharedKeyboardEvents(event);
  }

  /** Whether two of the selected ways, other than areas, share an end node (Potlatch 3 ControllerState.hasAdjoiningWays). */
  hasAdjoiningWays(): boolean {
    const ends = new Set<Node>();
    for (const e of this.selection) {
      if (!(e instanceof Way) || e.isArea()) continue;
      const first = e.nodes[0];
      const last = e.nodes[e.nodes.length - 1];
      if (ends.has(first) || ends.has(last)) return true;
      ends.add(first).add(last);
    }
    return false;
  }

  /** Merge the selected ways that share end nodes, one merge per undo step as in Potlatch 3. */
  mergeWays(): ControllerState {
    const waylist = this.selection.filter((e): e is Way => e instanceof Way);
    let tagConflict = false;
    let relationConflict = false;
    let mergers = 0;
    for (;;) {
      const merge = tryMerge(waylist);
      if (!merge) break;
      this.controller.undo.addAction(merge);
      mergers++;
      tagConflict ||= merge.tagsMerged;
      relationConflict ||= merge.relationsMerged;
    }
    if (mergers > 0) {
      let msg = `${1 + mergers} ways merged`;
      if (tagConflict && relationConflict) msg += ': check tags and relations';
      else if (tagConflict) msg += ': check conflicting tags';
      else if (relationConflict) msg += ': check relations';
      this.controller.onAlert(msg);
    }
    return this.controller.findStateForSelection(waylist);
  }

  /** What H makes a multipolygon of, or null when the selection is not only areas of the same data, one in another. */
  multipolygonMembers(): MultipolygonMembers | null {
    const areas = this.selection.filter((e): e is Way => e instanceof Way && e.isArea());
    const c = this.controller;
    return areas.length === this.selection.length && new Set(areas.map(w => c.graphOf(w))).size === 1 ? multipolygonMembers(areas) : null;
  }

  /**
   * Make a multipolygon that takes the tags of its outer way, or add holes to an existing one (Potlatch 3
   * SelectedMultiple.createMultipolygon).
   */
  createMultipolygon(): ControllerState {
    const multi = this.multipolygonMembers();
    if (!multi) {
      this.controller.onAlert("Couldn't make the multipolygon");
      return this;
    }
    const { outer, relation } = multi;
    const inners = multi.inners.map(w => ({ type: w.type, ref: w.id, role: 'inner' }));
    const undo = new CompositeUndoableAction(relation ? 'Add to multipolygon' : 'Create multipolygon');
    if (relation) {
      for (const m of inners) relation.appendMember(m, undo.push);
    } else {
      this.controller.graphOf(outer).createRelation({ ...outer.tags, type: 'multipolygon' }, [{ type: outer.type, ref: outer.id, role: 'outer' }, ...inners], undo.push);
      for (const k of Object.keys(outer.tags)) outer.setTag(k, null, undo.push);
    }
    this.controller.undo.addAction(undo);
    return new SelectedWay(outer);
  }
}

/**
 * Ctrl+drag draws a box. Ways that are at least partly in it, and POIs in it, are added to the selection, or taken out
 * of it if they were selected (Potlatch 3 SelectArea).
 */
export class SelectArea extends ControllerState {
  private down: MapMouseEvent;
  private previous: ControllerState;
  private dropped = false;

  /** Draw a box from the mouse event, in addition to what `previous` has selected. */
  constructor(event: MapMouseEvent, previous: ControllerState) {
    super();
    this.down = event;
    this.previous = previous;
    this.selection = previous.selection;
  }

  /** Draw the box on mouse moves, and select on mouse up. A click, or a box with nothing in it, changes nothing. */
  override processMouseEvent(event: MapMouseEvent, _entity: Entity | null): ControllerState {
    const c = this.controller;
    if (event.type !== 'up') {
      c.map.redrawDrag();
      return this;
    }
    if (this.dropped || (Math.abs(event.x - this.down.x) < DRAG_TOLERANCE && Math.abs(event.y - this.down.y) < DRAG_TOLERANCE)) return resume(this.previous);
    const west = Math.min(this.down.lon, event.lon);
    const east = Math.max(this.down.lon, event.lon);
    const south = Math.min(this.down.lat, event.lat);
    const north = Math.max(this.down.lat, event.lat);
    const inside: Entity[] = [...c.graph.ways.values()].filter(w => !w.deleted && intersects(w, west, latp(south), east, latp(north)));
    for (const n of c.graph.nodes.values()) {
      if (!n.deleted && n.parentWays.length === 0 && n.lon >= west && n.lon <= east && n.lat >= south && n.lat <= north) inside.push(n);
    }
    if (inside.length === 0) return resume(this.previous);
    const selected = new Set(this.selection);
    for (const e of inside) if (!selected.delete(e)) selected.add(e);
    return c.findStateForSelection([...selected]);
  }

  /** Esc drops the box; the selection comes back when the mouse is released, so that the release does not start a way. */
  override processKeyboardEvent(event: KeyboardEvent): ControllerState | null {
    if (event.code !== 'Escape') return null;
    this.dropped = true;
    this.controller.map.redrawDrag();
    return this;
  }

  /** The way whose nodes were shown before. */
  override get shownWay(): Way | null {
    return this.previous.shownWay;
  }

  /** Draw the box. */
  override drawDrag(ctx: CanvasRenderingContext2D): void {
    if (this.dropped) return;
    const c = this.controller;
    const { x, y } = c.map.toPoint(this.down.lat, this.down.lon);
    ctx.save();
    ctx.fillStyle = 'rgba(221, 221, 255, 0.5)';
    ctx.strokeStyle = '#ff0000';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.rect(x, y, c.mouse.x - x, c.mouse.y - y);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
}

/**
 * Find two ways in `waylist` that share an end node, take the one to be deleted out of the list, and return the merge.
 * The older way is kept, where Potlatch 3 can keep a new way and delete one already in OSM (Potlatch 3
 * SelectedMultiple.tryMerge).
 */
function tryMerge(waylist: Way[]): MergeWaysAction | null {
  for (let i = 0; i < waylist.length; i++) {
    for (let j = 0; j < waylist.length; j++) {
      if (i === j) continue;
      let way1: Way;
      let way2: Way;
      let del: number;
      if (isOlder(waylist[i], waylist[j])) {
        way1 = waylist[i];
        way2 = waylist[j];
        del = j;
      } else {
        way1 = waylist[j];
        way2 = waylist[i];
        del = i;
      }
      const first1 = way1.nodes[0];
      const last1 = way1.nodes[way1.nodes.length - 1];
      const first2 = way2.nodes[0];
      const last2 = way2.nodes[way2.nodes.length - 1];
      let action: MergeWaysAction | null = null;
      if (first1 === first2) action = new MergeWaysAction(way1, way2, 0, 0);
      else if (first1 === last2) action = new MergeWaysAction(way1, way2, 0, way2.nodes.length - 1);
      else if (last1 === first2) action = new MergeWaysAction(way1, way2, way1.nodes.length - 1, 0);
      else if (last1 === last2) action = new MergeWaysAction(way1, way2, way1.nodes.length - 1, way2.nodes.length - 1);
      if (action) {
        waylist.splice(del, 1);
        return action;
      }
    }
  }
  return null;
}

/** Drag states start moving once the mouse moves this many pixels. */
const DRAG_TOLERANCE = 3;

/** Dragging a node of a way, or a node just inserted into it (Potlatch 3 DragWayNode). */
export class DragWayNode extends ControllerState {
  private parentWay: Way;
  private draggingIndex: number;
  private draggingNode!: Node;
  private isNew: boolean;
  private down: { x: number; y: number };
  private originalLat = 0;
  private originalLon = 0;
  private dragstate: 'notMoved' | 'dragging';

  /** Drag the node at `index` of `way`; with `newNode` and an index of -1, insert a node at the mouse first. */
  constructor(way: Way, index: number, event: { x: number; y: number }, newNode: boolean) {
    super();
    this.parentWay = way;
    this.draggingIndex = index;
    this.isNew = newNode;
    this.down = { x: event.x, y: event.y };
    this.dragstate = 'notMoved';
  }

  /** The way being edited. */
  override get selectedWay(): Way {
    return this.parentWay;
  }

  /**
   * Drag on mouse moves; on mouse up, select the node, or start a way from it with Shift. The drag is one undo step,
   * where Potlatch 3 adds one for each second of dragging.
   */
  override processMouseEvent(event: MapMouseEvent, _entity: Entity | null): ControllerState {
    if (event.type === 'up') {
      if (this.dragstate === 'dragging') {
        const node = this.draggingNode;
        const lat = node.lat;
        const lon = node.lon;
        node.lat = this.originalLat;
        node.lon = this.originalLon;
        node.setLatLon(lat, lon, this.addAction);
        this.dragstate = 'notMoved';
        return new SelectedWayNode(this.parentWay, this.draggingIndex);
      }
      if (event.shiftKey && !this.isNew) return new DrawWay(this.controller.graph.createWay({}, [this.draggingNode], this.addAction), true, false);
      if (event.shiftKey && this.isNew) return new SelectedWayNode(this.parentWay, this.draggingIndex);
      return selectOrEdit(this.parentWay, this.draggingIndex);
    } else if (event.type === 'move') {
      if (this.dragstate === 'notMoved' && Math.abs(this.down.x - event.x) < DRAG_TOLERANCE && Math.abs(this.down.y - event.y) < DRAG_TOLERANCE) return this;
      if (this.dragstate === 'notMoved') this.controller.startDrag(this.draggingNode.parentWays);
      this.dragstate = 'dragging';
      this.draggingNode.lat = event.lat;
      this.draggingNode.lon = event.lon;
      this.controller.map.redrawDrag();
    }
    return this;
  }

  /** Esc puts the node back, leaving nothing to undo. */
  override processKeyboardEvent(event: KeyboardEvent): ControllerState | null {
    if (event.code === 'Escape') return new SelectedWayNode(this.parentWay, this.draggingIndex);
    return null;
  }

  /** Insert the new node if needed, and select the node being dragged. */
  override enterState(): void {
    if (this.isNew && this.draggingIndex === -1) this.draggingIndex = this.addNode();
    this.draggingNode = this.parentWay.nodes[this.draggingIndex];
    this.originalLat = this.draggingNode.lat;
    this.originalLon = this.draggingNode.lon;
    this.selection = [this.draggingNode];
  }

  /** Put the node back if the drag was not finished, as when a button is clicked, and draw the dragged ways with the others again. */
  override exitState(_newState: ControllerState): void {
    if (this.dragstate === 'dragging') {
      this.draggingNode.lat = this.originalLat;
      this.draggingNode.lon = this.originalLon;
    }
    this.controller.endDrag();
  }

  /** Insert a node at the mouse into the way and into the other ways there (Potlatch 3 DragWayNode.addNode). */
  private addNode(): number {
    const c = this.controller;
    const ways = c.renderer.waysAt(this.down.x, this.down.y, this.parentWay);
    const { lat, lon } = c.map.toLatLon(this.down.x, this.down.y);
    const undo = new CompositeUndoableAction('Insert node');
    const node = c.createNode({}, lat, lon, undo.push);
    const index = this.parentWay.insertNodeAtClosestPosition(node, true, undo.push);
    for (const w of ways) w.insertNodeAtClosestPosition(node, true, undo.push);
    c.undo.addAction(undo);
    return index;
  }
}

/** Moving the selection with the mouse; the data changes when the mouse is released (Potlatch 3 DragSelection). */
export class DragSelection extends ControllerState {
  private down: { x: number; y: number };
  private enterTime = Date.now();
  private dragstate: 'notMoved' | 'dragging' = 'notMoved';

  /** Drag `sel`, starting at the mouse event. */
  constructor(sel: Entity[], event: MapMouseEvent) {
    super();
    this.selection = sel.slice();
    this.down = { x: event.x, y: event.y };
  }

  /** Follow the mouse, ignoring short and quick moves; on mouse up, move the selection. */
  override processMouseEvent(event: MapMouseEvent, _entity: Entity | null): ControllerState {
    const c = this.controller;
    if (event.type === 'up') {
      if (this.dragstate === 'dragging') {
        const undo = new CompositeUndoableAction('Move items');
        const start = c.map.toLatLon(this.down.x, this.down.y);
        const lonDelta = start.lon - event.lon;
        const latDelta = start.lat - event.lat;
        const moved = new Set<Node>();
        for (const entity of this.selection) {
          if (entity instanceof Node) {
            entity.setLatLon(entity.lat - latDelta, entity.lon - lonDelta, undo.push);
            moved.add(entity);
          } else if (entity instanceof Way) {
            undo.push(new MoveWayAction(entity, latDelta, lonDelta, moved));
          }
        }
        this.dragstate = 'notMoved';
        c.undo.addAction(undo);
      }
      return c.findStateForSelection(this.selection);
    } else if (event.type === 'move') {
      if (this.dragstate === 'notMoved' && ((Math.abs(this.down.x - event.x) < DRAG_TOLERANCE && Math.abs(this.down.y - event.y) < DRAG_TOLERANCE) || Date.now() - this.enterTime < 300)) return this;
      if (this.dragstate === 'notMoved') c.startDrag(this.selection);
      this.dragstate = 'dragging';
      for (const renderer of c.dragRenderers) renderer.dragOffset = { x: event.x - this.down.x, y: event.y - this.down.y };
      c.map.redrawDrag();
    }
    return this;
  }

  /** Esc stops the drag without moving anything. */
  override processKeyboardEvent(event: KeyboardEvent): ControllerState | null {
    if (event.code === 'Escape') {
      this.dragstate = 'notMoved';
      return this.controller.findStateForSelection(this.selection);
    }
    return null;
  }

  /** Draw the selection in its place again. */
  override exitState(_newState: ControllerState): void {
    this.controller.endDrag();
  }
}

/** Measuring the distance between two clicks (Potlatch 3 Measurement). */
export class Measurement extends ControllerState {
  private previous: ControllerState;
  private start: { lat: number; lon: number } | null = null;

  /** Measure, and then go back to `previous`. */
  constructor(previous: ControllerState) {
    super();
    this.previous = previous;
    this.selection = previous.selection;
  }

  /** Start with a click, and show the distance with another. */
  override processMouseEvent(event: MapMouseEvent, _entity: Entity | null): ControllerState {
    if (event.type === 'move') this.controller.map.redrawDrag();
    if (event.type !== 'up') return this;
    if (!this.start) {
      this.start = { lat: event.lat, lon: event.lon };
      return this;
    }
    this.controller.onAlert(`Distance ${Math.round(distance(this.start.lat, this.start.lon, event.lat, event.lon) * 10) / 10}m`);
    return resume(this.previous);
  }

  /** Esc stops, which Potlatch 3 can't. A mouse button pressed then is not a click when released. */
  override processKeyboardEvent(event: KeyboardEvent): ControllerState | null {
    if (event.code !== 'Escape') return null;
    this.controller.map.ignorePress();
    return resume(this.previous);
  }

  /** Stop, and undo the last action. */
  override undoEdit(): ControllerState {
    this.controller.setState(resume(this.previous));
    return this.controller.state.undoEdit();
  }

  /** Stop, and redo the last undone action. */
  override redoEdit(): ControllerState {
    this.controller.setState(resume(this.previous));
    return this.controller.state.redoEdit();
  }

  /** The way whose nodes were shown before. */
  override get shownWay(): Way | null {
    return this.previous.shownWay;
  }

  /** Draw a dashed line from the start to the mouse. */
  override drawDrag(ctx: CanvasRenderingContext2D): void {
    if (!this.start) return;
    const c = this.controller;
    const { x, y } = c.map.toPoint(this.start.lat, this.start.lon);
    ctx.save();
    ctx.strokeStyle = '#ff0000';
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 2]);
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(c.mouse.x, c.mouse.y);
    ctx.stroke();
    ctx.restore();
  }
}

/**
 * A way parallel to another one follows the mouse, until a click creates it (Potlatch 3 SelectedParallelWay). It is
 * created only then, so that leaving this state, or undoing an earlier action, leaves nothing behind.
 */
export class SelectedParallelWay extends ControllerState {
  private originalWay: Way;
  private way!: Way;
  private placesAt: (offset: number) => { lat: number; lon: number }[];
  private action = new CompositeUndoableAction('Create parallel way');

  /** Draw a way parallel to `way`. */
  constructor(way: Way) {
    super();
    this.originalWay = way;
    this.placesAt = parallel(way);
  }

  /** The new way. */
  override get shownWay(): Way {
    return this.way;
  }

  /** Follow the mouse, and create the way with a click. */
  override processMouseEvent(event: MapMouseEvent, _entity: Entity | null): ControllerState {
    if (event.type === 'down') return this;
    this.follow(event.lat, event.lon);
    if (event.type === 'move') return this;
    this.addAction(this.action);
    return new SelectedWay(this.way);
  }

  /** Esc drops the way. */
  override processKeyboardEvent(event: KeyboardEvent): ControllerState | null {
    return event.code === 'Escape' ? new NoSelection() : null;
  }

  /** Undo drops the way. */
  override undoEdit(): ControllerState {
    return new NoSelection();
  }

  /** Redo drops the way too, since the way it is parallel to can change. */
  override redoEdit(): ControllerState {
    return new NoSelection();
  }

  /** Make the way at the mouse, without adding it to the data. */
  override enterState(): void {
    const c = this.controller;
    this.selection = [this.originalWay];
    const graph = c.graphOf(this.originalWay);
    const nodes = this.placesAt(0).map(p => graph.createNode({}, p.lat, p.lon, this.action.push));
    this.way = graph.createWay({}, this.originalWay.isArea() ? [...nodes, nodes[0]] : nodes, this.action.push);
    const { lat, lon } = c.mouseLatLon();
    this.follow(lat, lon);
    c.startDrag([this.way]);
  }

  /** Draw the way with the others, or no longer. */
  override exitState(_newState: ControllerState): void {
    this.controller.endDrag();
  }

  /** Put the way at lat/lon. */
  private follow(lat: number, lon: number): void {
    this.placesAt(distanceFromWay(this.originalWay, lon, latp(lat))).forEach((p, i) => Object.assign(this.way.nodes[i], p));
    this.controller.map.redrawDrag();
  }
}

/**
 * Drawing a rectangle, with a POI, whose tags it takes, and the mouse at opposite corners. Dragging up or down then
 * changes its shape, from the one it has, where Potlatch 3 starts from a square (Potlatch 3 DrawQuadrilateral).
 */
export class DrawRectangle extends ControllerState {
  private sourceNode: Node;
  private down: MapMouseEvent;
  private way!: Way;
  private action = new CompositeUndoableAction('Draw rectangle');
  private dragging = false;

  /** Draw a rectangle from `node` to the mouse event. */
  constructor(node: Node, event: MapMouseEvent) {
    super();
    this.sourceNode = node;
    this.down = event;
  }

  /** Turn the other two corners around the centre on mouse moves, a degree for each pixel; on mouse up, select the rectangle. */
  override processMouseEvent(event: MapMouseEvent, _entity: Entity | null): ControllerState {
    if (event.type === 'up') return new SelectedWay(this.way);
    if (Math.abs(event.y - this.down.y) >= DRAG_TOLERANCE) this.dragging = true;
    if (!this.dragging) return this;
    const from = this.sourceNode;
    const to = latp(this.down.lat);
    const centre = { x: (from.lon + this.down.lon) / 2, y: (from.latp + to) / 2 };
    const radius = Math.hypot(this.down.lon - from.lon, to - from.latp) / 2;
    const angle = Math.atan2(from.lon - centre.x, to - centre.y) + (event.y - this.down.y) * Math.PI / 180;
    [this.way.nodes[1], this.way.nodes[3]].forEach((n, i) => {
      const side = i === 0 ? radius : -radius;
      n.lat = latp2lat(centre.y + side * Math.cos(angle));
      n.lon = centre.x + side * Math.sin(angle);
    });
    this.controller.map.redrawDrag();
    return this;
  }

  /** Esc takes the rectangle away, where Potlatch 3 leaves it, and selects the POI again. */
  override processKeyboardEvent(event: KeyboardEvent): ControllerState | null {
    if (event.code !== 'Escape') return null;
    this.controller.undo.undoIfAction(CompositeUndoableAction, a => a === this.action);
    return new SelectedPOINode(this.sourceNode);
  }

  /** Create the rectangle. */
  override enterState(): void {
    const c = this.controller;
    const { lat, lon } = this.down;
    const from = this.sourceNode;
    const corners = [[lat, from.lon], [lat, lon], [from.lat, lon]].map(([la, lo]) => c.createNode({}, la, lo, this.action.push));
    this.way = c.graph.createWay({ ...from.tags }, [from, ...corners, from], this.action.push);
    for (const k of Object.keys(from.tags)) from.setTag(k, null, this.action.push);
    this.addAction(this.action);
    this.selection = [this.way];
    c.startDrag([this.way]);
  }

  /** Draw the rectangle with the others again. */
  override exitState(_newState: ControllerState): void {
    this.controller.endDrag();
  }
}

/** Drawing a way: clicks add nodes at either end (Potlatch 3 DrawWay). */
export class DrawWay extends SelectedWay {
  private editEnd: boolean;
  private leaveNodeSelected: boolean;
  private lastClick: Entity | null = null;
  private lastClickTime = 0;
  private hover: Way | null = null;

  /** Draw `way`, adding to its end (`editEnd`) or start; `leaveNodeSelected` selects the end node afterwards. */
  constructor(way: Way, editEnd: boolean, leaveNodeSelected: boolean) {
    super(way);
    this.editEnd = editEnd;
    this.leaveNodeSelected = leaveNodeSelected;
    if (way.nodes.length === 1) {
      this.lastClick = way.nodes[0];
      this.lastClickTime = Date.now();
    }
  }

  /** The way under the mouse, whose nodes are shown. */
  override get hoverWay(): Way | null {
    return this.hover;
  }

  /** The node being drawn from. */
  private get endNode(): Node {
    const way = this.initWay;
    return this.editEnd ? way.nodes[way.nodes.length - 1] : way.nodes[0];
  }

  /** Add nodes with clicks; a double click on the first node makes a POI instead, and on the end node stops. */
  override processMouseEvent(event: MapMouseEvent, entity: Entity | null): ControllerState {
    const c = this.controller;
    const way = this.initWay;
    if (way.deleted) return new NoSelection();
    const focus = focusOf(entity);
    if (event.type === 'up') {
      const last = this.lastClick;
      if (entity === null && last instanceof Node && Date.now() - this.lastClickTime < 1000) {
        // A second click can come before the node of the first is drawn, and so before it can be hit.
        const p = c.map.toPoint(last.lat, last.lon);
        if (Math.hypot(p.x - event.x, p.y - event.y) <= DOUBLE_CLICK_TOLERANCE) entity = last;
      }
      if (entity === null) {
        this.lastClick = this.createAndAddNode(event.lat, event.lon, this.addAction);
      } else if (entity instanceof Node) {
        if (entity === this.lastClick && Date.now() - this.lastClickTime < 1000) {
          if (way.nodes.length === 1 && way.nodes[0].parentWays.length === 1) {
            this.stopDrawing();
            c.undo.undo();
            const poi = new CreatePOIAction(p => c.createNode({}, event.lat, event.lon, p));
            c.undo.addAction(poi);
            return new SelectedPOINode(poi.node!);
          } else if (way.nodes.length === 1) {
            return this;
          }
          return this.stopDrawing();
        } else if (entity === this.lastClick) {
          return this;
        }
        this.appendNode(entity, this.addAction);
        this.lastClick = entity;
        if (way.nodes[0] === way.nodes[way.nodes.length - 1]) return new SelectedWay(way);
      } else {
        let node: Node;
        if (entity === way) {
          const undo = new CompositeUndoableAction('Insert node');
          node = c.createNode({}, event.lat, event.lon, undo.push);
          way.insertNodeAtClosestPosition(node, true, undo.push);
          this.appendNode(node, undo.push);
          c.undo.addAction(undo);
        } else {
          const jnct = new CompositeUndoableAction('Junction Node');
          const ways = c.renderer.waysAt(event.x, event.y, way);
          node = this.createAndAddNode(event.lat, event.lon, jnct.push);
          for (const w of ways) w.insertNodeAtClosestPosition(node, true, jnct.push);
          c.undo.addAction(jnct);
        }
        this.lastClick = node;
      }
      this.lastClickTime = Date.now();
    } else if (event.type === 'move') {
      const hover = focus instanceof Way && focus !== way ? focus : null;
      if (hover !== this.hover) {
        this.hover = hover;
        c.showSelection();
      }
      c.map.redrawDrag();
    }
    return this;
  }

  /** Enter and Esc stop, Delete and "-" take back the last node, O replaces it, F follows a way. */
  override processKeyboardEvent(event: KeyboardEvent): ControllerState | null {
    switch (event.code) {
      case 'Enter':
      case 'NumpadEnter':
      case 'Escape': return this.keyExitDrawing();
      case 'Delete':
      case 'Backspace':
      case 'Minus':
      case 'NumpadSubtract': return this.backspaceNode(this.addAction);
    }
    switch (event.keyCode) {
      case 79: return this.replaceNode();
      case 70: this.followWay(); return this;
      case 82: if (event.shiftKey) this.repeatRelations(this.initWay); else this.repeatTags(this.initWay); return this;
    }
    return this.sharedKeyboardEvents(event);
  }

  /** Replace the end node with a new one at the mouse, and drag it; not while the way has one node, which Potlatch 3 then deletes. */
  replaceNode(): ControllerState {
    if (this.initWay.nodes.length === 1) return this;
    const c = this.controller;
    const { lat, lon } = c.mouseLatLon();
    const action = new ReplaceNodeWithNewAction(this.endNode, p => c.createNode({}, lat, lon, p));
    c.undo.addAction(action);
    return new DragWayNode(this.initWay, this.initWay.nodes.indexOf(action.replacement!), { x: c.mouse.x, y: c.mouse.y }, true);
  }

  /** Stop drawing; a way left with one node goes. */
  protected keyExitDrawing(): ControllerState {
    const cs = this.stopDrawing();
    if (this.initWay.nodes.length === 1) return new NoSelection();
    return cs;
  }

  /** The state after drawing: the way, or its end node. */
  protected stopDrawing(): ControllerState {
    const way = this.initWay;
    if (this.leaveNodeSelected) return new SelectedWayNode(way, this.editEnd ? way.nodes.length - 1 : 0);
    return new SelectedWay(way);
  }

  /** Create a node at lat/lon and add it to the end being drawn (Potlatch 3 DrawWay.createAndAddNode). */
  createAndAddNode(lat: number, lon: number, performAction: Perform): Node {
    const undo = new CompositeUndoableAction('Add node');
    const node = this.controller.createNode({}, lat, lon, undo.push);
    this.appendNode(node, undo.push);
    performAction(undo);
    return node;
  }

  /** Add a node to the end being drawn. */
  protected appendNode(node: Node, performAction: Perform): void {
    if (this.editEnd) this.initWay.appendNode(node, performAction);
    else this.initWay.prependNode(node, performAction);
  }

  /** Take the end node out of the way, deleting it if it is in nothing else and has no tags (Potlatch 3 DrawWay.backspaceNode). */
  protected backspaceNode(performAction: Perform): ControllerState {
    const way = this.initWay;
    if (way.nodes.length === 1) return this.keyExitDrawing();
    const undo = new CompositeUndoableAction('Remove node');
    let node: Node;
    if (this.editEnd) {
      node = way.nodes[way.nodes.length - 1];
      way.removeNodeByIndex(way.nodes.length - 1, undo.push);
    } else {
      node = way.nodes[0];
      way.removeNodeByIndex(0, undo.push);
    }
    if (node.numParentWays === 1 && way.hasOnceOnly(node) && !node.hasInterestingTags()) node.remove(undo.push);
    performAction(undo);
    return this;
  }

  /** Add the next node of the way that the last two nodes drawn follow (Potlatch 3 DrawWay.followWay). */
  protected followWay(): void {
    const way = this.initWay;
    if (way.nodes.length < 2) return;
    const curnode = this.endNode;
    const prevnode = this.editEnd ? way.nodes[way.nodes.length - 2] : way.nodes[1];
    if (curnode.numParentWays < 2 || prevnode.numParentWays < 2) return;
    let followed: Way | null = null;
    for (const w of curnode.parentWays) if (w !== way && prevnode.parents.has(w)) followed = w;
    if (!followed) return;
    const next = (n: Node) => {
      const i = followed!.nodes.indexOf(n);
      return i < followed!.nodes.length - 1 ? followed!.nodes[i + 1] : null;
    };
    const prev = (n: Node) => {
      const i = followed!.nodes.indexOf(n);
      if (i > 0) return followed!.nodes[i - 1];
      return i === 0 && followed!.isArea() ? followed!.nodes[followed!.nodes.length - 2] : null;
    };
    let nextNode: Node | null;
    if (next(prevnode) === curnode) nextNode = next(curnode);
    else if (next(curnode) === prevnode) nextNode = prev(curnode);
    else if (followed.nodes.indexOf(curnode) > followed.nodes.indexOf(prevnode)) nextNode = next(curnode);
    else nextNode = prev(curnode);
    if (!nextNode) return;
    if (nextNode.parents.has(way) && !way.hasOnceOnly(curnode)) return;
    this.appendNode(nextNode, this.addAction);
    this.lastClick = nextNode;
    this.controller.scrollIfNeeded(nextNode.lat, nextNode.lon);
  }

  /**
   * Leaving with one node: undo the way's creation if that was the last action, or else delete the way and keep its
   * node, which Potlatch 3 deletes when it is untagged and in nothing else. Then copy the way's tags and relations.
   */
  override exitState(newState: ControllerState): void {
    const way = this.initWay;
    if (!way.deleted && way.nodes.length === 1) {
      const undo = this.controller.undo;
      if (!undo.undoIfAction(BeginWayAction, a => a.way === way) && !undo.undoIfAction(CreateEntityAction, a => a.entity === way)) way.removeCreated(this.addAction);
    }
    super.exitState(newState);
  }

  /** The line from the end node to the mouse (Potlatch 3 Elastic). */
  override drawDrag(ctx: CanvasRenderingContext2D): void {
    const way = this.initWay;
    if (way.deleted || way.nodes.length === 0) return;
    const c = this.controller;
    const start = c.map.toPoint(this.endNode.lat, this.endNode.lon);
    ctx.save();
    ctx.strokeStyle = '#ff0000';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(start.x, start.y);
    ctx.lineTo(c.mouse.x, c.mouse.y);
    ctx.stroke();
    ctx.restore();
  }
}
