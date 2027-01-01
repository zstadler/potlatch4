import { describe, expect, it, vi } from 'vitest';
import { EditController, NoSelection, SelectedMultiple, SelectedPOINode, SelectedWay, type EditorMap } from '../src/edit/controller';
import type { LayerObject } from '../src/layers/move';
import type { Layer } from '../src/layers/layers';
import { UndoStack } from '../src/osm/actions';
import { Graph, type Entity, type Node, type Way } from '../src/osm/model';
import type { Renderer } from '../src/render/renderer';

const done = (action: { doAction(): number }) => { action.doAction(); };
const ALT = { altKey: true };
const CTRL = { ctrlKey: true };

/** The objects of a graph that are not deleted, with their tags, places and members, as text. */
function snapshot(g: Graph): string {
  const live = (all: Iterable<Entity>) => [...all].filter(e => !e.deleted);
  return JSON.stringify([
    live(g.nodes.values()).map(n => [n.id, (n as Node).lat, (n as Node).lon, Object.entries(n.tags).sort(), n.modified, n.parents.size]),
    live(g.ways.values()).map(w => [w.id, (w as Way).nodes.map(n => n.id), Object.entries(w.tags).sort(), w.modified])
  ]);
}

/** A controller with an OSM way and a cafe, and a layer with two ways that share a node, and a waypoint. */
function setup() {
  const graph = new Graph();
  const osm = graph.createWay({ highway: 'track', name: 'Old' }, [graph.createNode({}, 5, 5, done), graph.createNode({}, 5, 6, done)], done);
  const cafe = graph.createNode({ amenity: 'cafe' }, 7, 7, done);
  const data = new Graph();
  const [a, b, c, d] = [[1, 1], [1, 2], [1, 3], [2, 3]].map(([lat, lon], i) => data.createNode(i === 0 ? { barrier: 'gate', name: 'A' } : {}, lat, lon, done));
  const first = data.createWay({ highway: 'path', name: 'New' }, [a, b, c], done);
  const second = data.createWay({}, [c, d], done);
  const point = data.createNode({ name: 'Spring' }, 3, 3, done);
  const renderer = { graph: data, selection: {} as Renderer['selection'], dragged: new Set<Entity>(), dragOffset: { x: 0, y: 0 }, waysAt: vi.fn(() => [] as Way[]) };
  const layer = { name: 'a.osm', renderer: renderer as unknown as Renderer } as Layer;
  const undo = new UndoStack();
  let under: LayerObject | null = null;
  const map: EditorMap = {
    toLatLon: (x, y) => ({ lat: y, lon: x }), toPoint: (lat, lon) => ({ x: lon, y: lat }), bounds: () => ({ west: 0, south: 0, east: 9, north: 9 }),
    isEditable: () => true, panTo: vi.fn(), redraw: vi.fn(), redrawDrag: vi.fn(), ignorePress: vi.fn(), layerObjectAt: vi.fn(() => under),
    layerOf: e => (data.entity(e.type, e.id) === e ? layer : null), redrawLayers: vi.fn()
  };
  const main = { selection: {} as Renderer['selection'], dragged: new Set<Entity>(), dragOffset: { x: 0, y: 0 }, waysAt: () => [] };
  const control = new EditController(graph, undo, main as unknown as Renderer, map);
  const alerts: string[] = [];
  control.onAlert = m => alerts.push(m);
  const mouse = (type: 'down' | 'up' | 'move', entity: Entity | null, keys: object) => control.mouseEvent({ type, x: 1, y: 1, lat: 1, lon: 1, shiftKey: false, ctrlKey: false, altKey: false, ...keys }, entity);
  /** Click an object of the layer, or an OSM object. */
  const click = (entity: Entity | null, keys = {}) => {
    under = entity && data.entity(entity.type, entity.id) === entity ? { entity: entity as Node | Way, layer } : null;
    const hit = under ? null : entity;
    mouse('down', hit, keys);
    mouse('move', hit, keys);
    mouse('up', hit, keys);
  };
  return { graph, osm, cafe, data, first, second, point, renderer, main, undo, map, control, alerts, mouse, click, selected: () => control.state.selection, a, c };
}

describe('Moving an object of a layer into the OSM data (Potlatch 3 MapPaint.pullThrough)', () => {
  it('makes a new way with its tags and nodes, selects it, and deletes it in the layer', () => {
    const { graph, first, second, click, selected, a, c, undo } = setup();
    click(first, ALT);
    const [copy] = selected() as Way[];
    expect([graph.ways.get(copy.id), copy.tags]).toEqual([copy, { highway: 'path', name: 'New' }]);
    expect(copy.nodes.map(n => [n.lat, n.lon, n.tags])).toEqual([[1, 1, { barrier: 'gate', name: 'A' }], [1, 2, {}], [1, 3, {}]]);
    expect([first.deleted, a.deleted, c.deleted, second.deleted]).toEqual([true, true, false, false]);
    expect([undo.lastAction!.affects(e => e === first), undo.lastAction!.affects(e => e === second)]).toEqual([true, false]);
  });

  it('connects ways that share a node in the layer', () => {
    const { first, second, click, selected, undo } = setup();
    click(first, ALT);
    const one = selected()[0] as Way;
    click(second, { ctrlKey: true, shiftKey: true });
    const two = selected()[0] as Way;
    expect(two.nodes[0]).toBe(one.nodes[2]);
    expect(undo.keeps()).toEqual([one.nodes[2]]);
  });

  it('uses only OSM nodes with the same place and tags that are not deleted', () => {
    const { graph, first, click, selected, a } = setup();
    const same = graph.createNode({ name: 'A', barrier: 'gate' }, 1, 1, done);
    graph.createNode({ ...a.tags }, 1, 1, done);
    graph.createNode({ barrier: 'bollard' }, 1, 2, done);
    graph.createNode({}, 1, 3, done).remove(done);
    click(first, ALT);
    const { nodes } = selected()[0] as Way;
    expect([nodes[0] === same, nodes[1].tags, nodes[2].deleted]).toEqual([true, {}, false]);
  });

  it('moves a point, and with Ctrl adds moved objects to the selection', () => {
    const { cafe, first, point, click, selected } = setup();
    click(cafe);
    click(point, { altKey: true, ctrlKey: true });
    click(first, { altKey: true, ctrlKey: true });
    expect(selected().map(e => e.tags.name ?? e.tags.amenity)).toEqual(['cafe', 'Spring', 'New']);
    expect(point.deleted).toBe(true);
  });

  it('is one undo step, and any order of undo and redo has no side effects in the OSM data and the layer', () => {
    const { graph, data, first, second, point, click, undo } = setup();
    const both = () => snapshot(graph) + snapshot(data);
    const steps = [both()];
    for (const e of [first, second, point]) {
      click(e, ALT);
      steps.push(both());
    }
    let at = 3;
    for (let i = 0; i < 200; i++) {
      const back = at === 3 || at > 0 && (i * 7919) % 5 < 2;
      if (back) undo.undo();
      else undo.redo();
      at += back ? -1 : 1;
      expect(both()).toBe(steps[at]);
    }
    while (undo.canUndo()) undo.undo();
    expect(both()).toBe(steps[0]);
  });

  it('moves the selected objects of the layer with the clicked one, each as an undo step, and with Ctrl keeps the OSM selection', () => {
    const { cafe, first, second, point, click, selected, undo } = setup();
    click(cafe);
    click(first, CTRL);
    click(point, CTRL);
    click(second, { altKey: true, ctrlKey: true });
    expect(selected().map(e => e.tags.name ?? e.tags.amenity ?? '')).toEqual(['cafe', 'New', 'Spring', '']);
    expect((selected()[3] as Way).nodes[0]).toBe((selected()[1] as Way).nodes[2]);
    expect([first, second, point].map(e => e.deleted)).toEqual([true, true, true]);
    undo.undo();
    expect([first, second, point].map(e => e.deleted)).toEqual([true, false, true]);
  });

  it('keeps a closed way closed', () => {
    const { data, click, selected } = setup();
    const n = [[1, 1], [2, 2], [1, 2]].map(([lat, lon]) => data.createNode({}, lat, lon, done));
    click(data.createWay({}, [...n, n[0]], done), ALT);
    const copy = selected()[0] as Way;
    expect([copy.nodes.length, copy.isArea()]).toEqual([4, true]);
  });
});

describe('Selecting objects of a layer (Potlatch 3 ControllerState.sharedMouseEvents)', () => {
  const key = (code: string, more = {}) => ({ code, keyCode: code.startsWith('Key') ? code.charCodeAt(3) : code === 'Digit0' ? 48 : 0, ...more }) as KeyboardEvent;

  it('selects them as OSM objects, but highlights them in the layer, and copies their tags for R', () => {
    const { first, point, osm, click, control, selected, renderer, main } = setup();
    click(first);
    expect([control.state instanceof SelectedWay, selected(), renderer.selection.selected, renderer.selection.way, main.selection.selected, main.selection.way]).toEqual([true, [first], first, first, null, first]);
    click(point);
    expect([control.state instanceof SelectedPOINode, renderer.selection.selected, control.clipboards]).toEqual([true, point, { way: first.tags }]);
    click(osm);
    expect([selected(), renderer.selection.selected, renderer.selection.way, main.selection.selected]).toEqual([[osm], null, null, osm]);
    control.keyEvent(key('KeyR'));
    expect(osm.tags).toEqual(first.tags);
    click(first);
    click(null);
    expect(control.state).toBeInstanceOf(NoSelection);
  });

  it('adds and takes out objects with Ctrl, also together with OSM objects', () => {
    const { first, second, point, osm, cafe, click, control, selected, renderer, main } = setup();
    click(osm);
    for (const e of [first, second, point, cafe]) click(e, CTRL);
    expect([control.state instanceof SelectedMultiple, selected()]).toEqual([true, [osm, first, second, point, cafe]]);
    expect([main.selection.selected, main.selection.multiple, renderer.selection.selected, renderer.selection.multiple]).toEqual([osm, [cafe], first, [second, point]]);
    for (const e of [first, osm, point, cafe]) click(e, CTRL);
    expect([control.state instanceof SelectedWay, selected()]).toEqual([true, [second]]);
  });

  it('drags them with the OSM objects of a selection, as one undo step', () => {
    const { graph, data, first, osm, click, mouse, selected, renderer, main, map, undo } = setup();
    const before = [snapshot(graph), snapshot(data)];
    click(osm);
    click(first, CTRL);
    vi.useFakeTimers();
    mouse('down', osm, {});
    vi.advanceTimersByTime(400);
    vi.mocked(map.redrawLayers).mockClear();
    mouse('move', osm, { x: 11, y: 21 });
    expect([renderer.dragged.has(first), renderer.dragged.has(first.nodes[0]), main.dragged.has(osm), main.dragged.has(first)]).toEqual([true, true, true, false]);
    expect([renderer.dragOffset, main.dragOffset]).toEqual([{ x: 10, y: 20 }, { x: 10, y: 20 }]);
    expect(map.redrawLayers).toHaveBeenCalled();
    mouse('up', osm, { x: 11, y: 21, lat: 21, lon: 11 });
    vi.useRealTimers();
    expect([first.nodes[0].lat, first.nodes[0].lon, osm.nodes[0].lat, osm.nodes[0].lon]).toEqual([21, 11, 25, 15]);
    expect([renderer.dragged.size, main.dragged.size, renderer.dragOffset, selected()]).toEqual([0, 0, { x: 0, y: 0 }, [osm, first]]);
    undo.undo();
    expect([snapshot(graph), snapshot(data)]).toEqual(before);
  });

  it('edits, reshapes, merges and deletes them in the layer, with undo', () => {
    const { graph, data, first, second, point, click, control, undo, selected } = setup();
    const before = [snapshot(graph), snapshot(data)];
    click(first);
    first.setTag('name', 'Better', undo.addAction);
    control.reverseSelection();
    expect(first.nodes[0].lon).toBe(3);
    control.keyEvent(key('Digit0'));
    expect(first.tags).toEqual({});
    click(second, CTRL);
    control.mergeWays();
    expect((selected()[0] as Way).nodes).toHaveLength(4);
    control.keyEvent(key('Delete', { shiftKey: true }));
    click(point);
    control.keyEvent(key('Delete'));
    expect([first, second, point].every(e => e.deleted)).toBe(true);
    expect(snapshot(graph)).toBe(before[0]);
    while (undo.canUndo()) undo.undo();
    expect([snapshot(graph), snapshot(data)]).toEqual(before);
  });

  it('makes new objects in the layer', () => {
    const { graph, data, click, control, selected } = setup();
    const size = [graph.nodes.size, graph.ways.size];
    const square = (at: number, to: number) => {
      const n = [[at, at], [at, to], [to, to], [to, at]].map(([lat, lon]) => data.createNode({}, lat, lon, done));
      return data.createWay({}, [...n, n[0]], done);
    };
    const outer = square(10, 20);
    const inner = square(14, 16);
    click(outer);
    click(inner, CTRL);
    control.mergeWays();
    expect([...data.relations.values()].map(r => r.members.map(m => m.role))).toEqual([['outer', 'inner']]);
    click(inner);
    const nodes = data.nodes.size;
    control.circulariseSelection();
    expect(data.nodes.size).toBeGreaterThan(nodes);
    control.parallelWay();
    control.mouseEvent({ type: 'up', x: 30, y: 30, lat: 30, lon: 30, shiftKey: false, ctrlKey: false, altKey: false }, null);
    expect(data.ways.get(selected()[0].id)).toBe(selected()[0]);
    expect([graph.nodes.size, graph.ways.size, graph.relations.size]).toEqual([...size, 0]);
  });

  it('makes no multipolygon of areas in different data, and adds no object to a relation in other data', () => {
    const { graph, data, osm, first, click, control, alerts } = setup();
    const area = (g: Graph, at: number, to: number) => {
      const n = [[at, at], [at, to], [to, to]].map(([lat, lon]) => g.createNode({}, lat, lon, done));
      return g.createWay({}, [...n, n[0]], done);
    };
    click(area(graph, 10, 20));
    click(area(data, 12, 13), CTRL);
    control.keyEvent(key('KeyH'));
    expect(alerts).toEqual(["Couldn't make the multipolygon"]);
    data.createRelation({ type: 'route' }, [{ type: 'way', ref: first.id, role: '' }], done);
    click(first);
    click(osm);
    control.keyEvent(key('KeyR', { shiftKey: true }));
    expect(osm.parentRelations).toEqual([]);
  });

  it('leaves out the keys and clicks that Potlatch 3 leaves out', () => {
    const { first, point, cafe, click, control, selected, mouse, undo, renderer, second } = setup();
    click(first);
    for (const code of ['KeyN', 'KeyP', 'KeyQ', 'KeyV', 'KeyY', 'Comma']) expect(control.keyEvent(key(code))).toBe(false);
    mouse('down', cafe, { shiftKey: true });
    expect([selected(), undo.canUndo(), first.nodes.length]).toEqual([[cafe], false, 3]);
    control.setState(new SelectedWay(first, { x: 1, y: 1 }));
    renderer.waysAt.mockReturnValue([second]);
    control.keyEvent(key('Slash'));
    expect(selected()).toEqual([second]);
    click(point);
    mouse('down', null, { shiftKey: true });
    expect(control.state).toBeInstanceOf(SelectedPOINode);
    control.keyEvent(key('KeyJ'));
    expect([point.deleted, selected()]).toEqual([true, [second.nodes[0]]]);
  });

  it('ignores layers while drawing, measuring and making a parallel way, and an object that is gone at the release', () => {
    const { first, osm, click, control, map, second, undo } = setup();
    const press = (code: string) => control.keyEvent(key(code));
    click(null);
    const drawing = control.state;
    click(first, { ...ALT, x: 50, lon: 2 });
    expect([control.state, drawing.selectedWay!.nodes.length, undo.canUndo()]).toEqual([drawing, 2, true]);
    control.setState(new NoSelection());
    click(first);
    expect(press('KeyE')).toBe(true);
    vi.mocked(map.layerObjectAt).mockClear();
    click(second);
    click(second);
    expect(map.layerObjectAt).not.toHaveBeenCalled();
    expect(control.state.selection).toEqual([first]);
    click(osm);
    press('KeyP');
    click(second);
    expect(map.layerObjectAt).not.toHaveBeenCalled();
    second.remove(done);
    const state = control.state;
    click(second);
    expect(control.state).toBe(state);
  });
});
