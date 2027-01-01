import { afterEach, describe, expect, it, vi } from 'vitest';
import { DragSelection, DrawWay, EditController, SelectedMultiple, SelectedWay, SelectedWayNode, type EditorMap } from '../src/edit/controller';
import { UndoStack } from '../src/osm/actions';
import { Entity, Graph, type Node, type Way } from '../src/osm/model';
import type { Renderer } from '../src/render/renderer';

/** Degrees per map pixel; pixel 0/0 is at lat/lon 0/0. */
const PIXEL = 1e-5;

/** A controller on a map of 1000x800 pixels, with `under` as the ways that are under any point. */
function setup() {
  const graph = new Graph();
  const undo = new UndoStack();
  const under: Way[] = [];
  const renderer = {
    selection: {}, dragged: new Set<Entity>(), dragOffset: { x: 0, y: 0 },
    waysAt: (_x: number, _y: number, ignore: Way | null) => under.filter(w => w !== ignore)
  } as unknown as Renderer;
  const map: EditorMap = {
    toLatLon: (x, y) => ({ lat: -y * PIXEL, lon: x * PIXEL }), toPoint: (lat, lon) => ({ x: lon / PIXEL, y: -lat / PIXEL }),
    bounds: () => ({ west: 0, south: -800 * PIXEL, east: 1000 * PIXEL, north: 0 }), isEditable: () => true, panTo: vi.fn(), redraw: vi.fn(), redrawDrag: vi.fn(), ignorePress: vi.fn(),
    layerObjectAt: () => null, layerOf: () => null, redrawLayers: vi.fn()
  };
  const c = new EditController(graph, undo, renderer, map);
  const done = (action: { doAction(): number }) => { action.doAction(); };
  /** Create a node at map pixels, outside the undo stack. */
  const node = (x: number, y: number, tags = {}): Node => graph.createNode(tags, -y * PIXEL, x * PIXEL, done);
  /** Create a way through map pixels or existing nodes, outside the undo stack. */
  const way = (points: ([number, number] | Node)[], tags = {}): Way => graph.createWay(tags, points.map(p => (Array.isArray(p) ? node(...p) : p)), done);
  /** Send a mouse event at map pixels over `entity`. */
  const mouse = (type: 'down' | 'up' | 'move', x: number, y: number, entity: Entity | null = null, keys = {}) =>
    c.mouseEvent({ type, x, y, lat: -y * PIXEL, lon: x * PIXEL, shiftKey: false, ctrlKey: false, altKey: false, ...keys }, entity);
  /** Press a key given by its code; letters and digits also have their key code. */
  const key = (code: string, shiftKey = false) => c.keyEvent({ code, keyCode: /^(Key|Digit)/.test(code) ? code.charCodeAt(code.length - 1) : 0, shiftKey, ctrlKey: false, altKey: false } as KeyboardEvent);
  const state = () => c.state.constructor.name;
  const alerts: string[] = [];
  return { graph, undo, under, map, c, node, way, mouse, key, state, alerts, listen: () => { c.onAlert = m => alerts.push(m); } };
}

/** The ids of a way's nodes. */
const ids = (w: Way) => w.nodes.map(n => n.id);

afterEach(() => {
  vi.useRealTimers();
});

describe('Editing keys (Potlatch 3 ControllerState)', () => {
  it('has a selection and messages that nobody listens to, and no source tag, until they are set', () => {
    const { c, way, key } = setup();
    const w = way([[0, 0], [100, 0]]);
    const other = way([w.nodes[1], [200, 0]]);
    c.select([w]);
    key('KeyB');
    c.select([w, other]);
    key('KeyJ');
    expect([w.tags, ids(w).length]).toEqual([{}, 3]);
  });

  it('removes no tags with 0 while nothing is selected', () => {
    const { undo, key } = setup();
    expect([key('Digit0'), undo.canUndo()]).toEqual([true, false]);
  });

  it('repeats nothing with R and Shift+R before anything tagged or in a relation was selected', () => {
    const { c, undo, way, node, key } = setup();
    const w = way([[0, 0], [100, 0]]);
    for (const sel of [w, w.nodes[0], node(50, 50)]) {
      c.select([sel]);
      key('KeyR');
      key('KeyR', true);
    }
    expect(undo.canUndo()).toBe(false);
  });

  it('repeats tags and relations with R and Shift+R on a way node, a POI and a way being drawn', () => {
    const { graph, c, way, node, key } = setup();
    const w = way([[0, 0], [100, 0]], { highway: 'path' });
    const poi = node(50, 50, { amenity: 'bench' });
    const r = graph.createRelation({ type: 'site' }, [w, poi].map(e => ({ type: e.type, ref: e.id, role: 'x' })), a => a.doAction());
    c.select([w]);
    c.select([poi]);
    const other = way([[0, 100], [100, 100]]);
    c.select([other.nodes[0]]);
    key('KeyR');
    key('KeyR', true);
    c.setState(new DrawWay(other, true, false));
    key('KeyR');
    key('KeyR', true);
    expect([other.nodes[0].tags, other.tags]).toEqual([{ amenity: 'bench' }, { highway: 'path' }]);
    expect(r.members.map(m => m.ref)).toEqual([w.id, poi.id, other.nodes[0].id, other.id]);
  });

  it('adds nothing with Shift+R to deleted relations and to those that have the object, and then says nothing', () => {
    const { graph, undo, c, way, key, alerts, listen } = setup();
    listen();
    const w = way([[0, 0], [100, 0]]);
    const other = way([[0, 100], [100, 100]]);
    const member = (e: Entity) => ({ type: e.type, ref: e.id, role: '' });
    graph.createRelation({}, [member(w), member(other)], a => a.doAction());
    const gone = graph.createRelation({}, [member(w)], a => a.doAction());
    c.select([w]);
    c.select([]);
    gone.remove(a => a.doAction());
    c.select([other]);
    key('KeyR', true);
    expect([undo.canUndo(), alerts, gone.members.length]).toEqual([false, [], 1]);
  });

  it('continues no way when Shift+Z brings back a node, or a way being drawn', () => {
    const { undo, c, node, mouse, key, state } = setup();
    c.createNode({}, 0, 0, undo.addAction);
    key('KeyZ');
    key('KeyZ', true);
    expect(state()).toBe('NoSelection');
    const n = node(10, 10);
    c.setState(new SelectedWay(c.graph.createWay({}, [n, node(20, 20)], a => a.doAction())));
    mouse('down', 10, 10, n, { shiftKey: true });
    const drawing = c.state;
    expect(state()).toBe('DrawWay');
    key('KeyZ');
    key('KeyZ', true);
    expect(c.state).toBe(drawing);
  });
});

describe('A selected way or way node (Potlatch 3 SelectedWay and SelectedWayNode)', () => {
  it('leaves a way selected with Delete without Shift', () => {
    const { c, way, key } = setup();
    const w = way([[0, 0], [100, 0]]);
    c.select([w]);
    expect([key('Delete'), w.deleted]).toEqual([false, false]);
  });

  it('cycles with "/" through the ways at the clicked point only when there are others', () => {
    const { c, under, way, key } = setup();
    const w = way([[0, 0], [100, 0]]);
    const other = way([[0, 10], [100, 10]]);
    c.setState(new SelectedWay(w));
    key('Slash');
    expect(c.state.selection).toEqual([w]);
    c.setState(new SelectedWay(w, { x: 50, y: 0 }, [w]));
    key('Slash');
    expect(c.state.selection).toEqual([w]);
    under.push(w, other);
    c.setState(new SelectedWay(w, { x: 50, y: 0 }));
    key('Slash');
    expect(c.state.selection).toEqual([other]);
    key('Slash');
    expect(c.state.selection).toEqual([w]);
    c.select([w.nodes[0]]);
    const before = c.state;
    key('Slash');
    expect(c.state).toBe(before);
  });

  it('goes with N to the first node of a way when it is off screen, or else to the last', () => {
    const { c, map, way, key } = setup();
    const w = way([[-50, 10], [100, 10]]);
    c.select([w]);
    key('KeyN');
    expect(map.panTo).toHaveBeenLastCalledWith(w.nodes[0].lat, w.nodes[0].lon);
    const right = way([[100, 10], [1050, 10]]);
    c.select([right.nodes[0]]);
    key('KeyN');
    expect(map.panTo).toHaveBeenLastCalledWith(right.nodes[1].lat, right.nodes[1].lon);
    expect(c.state.selection).toEqual([right]);
  });

  it('steps ten nodes back with Shift+",", stopping at the first', () => {
    const { c, way, key } = setup();
    const w = way(Array.from({ length: 15 }, (_, i) => [i * 10, 0] as [number, number]));
    c.select([w.nodes[12]]);
    key('Comma', true);
    expect(c.state.selection).toEqual([w.nodes[2]]);
    key('Comma', true);
    expect(c.state.selection).toEqual([w.nodes[0]]);
  });

  it('moves the node nearest to a Shift+click on empty map at the end of a segment', () => {
    const { c, way, mouse } = setup();
    const w = way([[0, 0], [100, 0], [200, 0]]);
    c.select([w.nodes[0]]);
    mouse('up', 95, 20, null, { shiftKey: true });
    expect([w.nodes.length, w.nodes[1].lon / PIXEL, w.nodes[1].lat / PIXEL].map(Math.round)).toEqual([3, 95, -20]);
  });

  it('merges nodes with J, keeping the older one and its position, and tells of conflicting tags', () => {
    const { graph, c, under, way, node, key, alerts, listen } = setup();
    listen();
    const poi = node(108, 5, { name: 'A' });
    const w = way([[0, 0], [100, 0]]);
    w.nodes[1].tags.name = 'B';
    c.select([w.nodes[1]]);
    key('KeyJ');
    expect([ids(w)[1], poi.tags.name, alerts]).toEqual([poi.id, 'A; B', ['Nodes merged: check conflicting tags']]);
    const v = way([[0, 200], [100, 200]]);
    const x = way([[104, 203], [200, 200]]);
    under.push(x);
    c.select([v.nodes[1]]);
    key('KeyJ');
    expect([x.nodes[0], alerts[1]]).toEqual([v.nodes[1], 'Nodes merged']);
    expect([...graph.nodes.values()].filter(n => n.deleted)).toHaveLength(2);
  });

  it('merges all the nodes at one place with one J, keeping the oldest whichever is selected, and undoes it at once', () => {
    for (const pick of [0, 1, 2, 3]) {
      const { undo, c, way, node, key, alerts, listen } = setup();
      listen();
      const w = way([[0, 0], [50, 50], [100, 0], [50, 50]]);
      const v = way([[50, 50], [100, 100]]);
      const poi = node(50, 50, { name: 'B' });
      node(53, 50, { name: 'C' });
      const places = [w.nodes[1], w.nodes[3], v.nodes[0], poi];
      w.nodes[1].tags.name = 'A';
      c.select([places[pick]]);
      key('KeyJ');
      const oldest = places[0];
      expect([places.map(n => n.deleted), ids(w)[3], ids(v)[0], oldest.tags.name, c.state.selection]).toEqual([[false, true, true, true], oldest.id, oldest.id, 'A; B', [oldest]]);
      expect(alerts).toEqual(['Nodes merged: check conflicting tags']);
      undo.undo();
      expect([places.map(n => n.deleted), ids(w)[3], ids(v)[0], oldest.tags.name, undo.canUndo()]).toEqual([[false, false, false, false], places[1].id, places[2].id, 'A', false]);
    }
  });

  it('merges two nodes next to each other in a way into the older one, once', () => {
    for (const pick of [1, 2]) {
      const { c, way, key } = setup();
      const w = way([[0, 0], [50, 50], [50, 50], [100, 0]]);
      const before = ids(w);
      c.select([w.nodes[pick]]);
      key('KeyJ');
      expect(ids(w)).toEqual([before[0], before[1], before[3]]);
    }
  });

  it('does not merge with a POI near in one direction only', () => {
    const { undo, c, node, key } = setup();
    node(105, 50);
    c.select([node(100, 0)]);
    key('KeyJ');
    expect(undo.canUndo()).toBe(false);
  });
});

describe('Toolbox commands (Potlatch 3 Toolbox)', () => {
  it('deletes a POI, a way with a node of it, and a way node, each as one action, and undoes them', () => {
    const { c, undo, way, node, state } = setup();
    const w = way([[0, 0], [100, 0], [100, 100]], { highway: 'path' });
    const before = ids(w);
    const poi = node(50, 50, { amenity: 'bench' });
    c.select([poi]);
    c.deleteSelection();
    expect([poi.deleted, state()]).toEqual([true, 'NoSelection']);
    c.select([w, w.nodes[1]]);
    c.deleteSelection();
    expect([w.deleted, state()]).toEqual([true, 'NoSelection']);
    c.undoEdit();
    expect([w.deleted, ids(w)]).toEqual([false, before]);
    c.select([w.nodes[1]]);
    c.deleteSelection();
    expect([ids(w), state(), c.state.selection]).toEqual([[before[0], before[2]], 'SelectedWay', [w]]);
    c.undoEdit();
    c.undoEdit();
    expect([ids(w), poi.deleted, undo.canUndo()]).toEqual([before, false, false]);
  });

  it('deletes a way being drawn; one just begun leaves nothing to undo or redo', () => {
    const { c, undo, graph, mouse, node, state } = setup();
    const n = node(10, 10);
    c.setState(new SelectedWay(graph.createWay({}, [n, node(20, 20)], a => a.doAction())));
    mouse('down', 10, 10, n, { shiftKey: true });
    const drawn = c.state.selection[0] as Way;
    c.deleteSelection();
    expect([state(), drawn.deleted, n.deleted, undo.canUndo(), undo.canRedo()]).toEqual(['NoSelection', true, false, false, false]);
    c.select([n.parentWays[0]]);
    mouse('down', 10, 10, n, { shiftKey: true });
    mouse('up', 300, 300);
    const second = c.state.selection[0] as Way;
    c.deleteSelection();
    expect([state(), second.deleted]).toEqual(['NoSelection', true]);
    c.undoEdit();
    expect([second.deleted, second.nodes.length]).toEqual([false, 2]);
  });

  it('reverses all selected ways as one action, and leaves other objects', () => {
    const { c, undo, way, node } = setup();
    const a = way([[0, 0], [100, 0]]);
    const b = way([[0, 50], [100, 50]]);
    const [ia, ib] = [ids(a), ids(b)];
    c.select([a, node(5, 5), b]);
    c.reverseSelection();
    expect([ids(a), ids(b), undo.lastAction!.name]).toEqual([[...ia].reverse(), [...ib].reverse(), 'Reverse direction of objects']);
    c.undoEdit();
    expect([ids(a), ids(b), undo.nextRedo!.name]).toEqual([ia, ib, 'Reverse direction of objects']);
  });

  it('splits and merges', () => {
    const { graph, c, way } = setup();
    const w = way([[0, 0], [100, 0], [200, 0]]);
    c.select([w.nodes[1]]);
    c.splitWay();
    const other = [...graph.ways.values()].find(x => x !== w)!;
    expect([w.nodes.length, other.nodes.length]).toEqual([2, 2]);
    c.select([w, other]);
    expect((c.state as SelectedMultiple).hasAdjoiningWays()).toBe(true);
    c.mergeWays();
    expect([w.nodes.length, other.deleted, c.state.selection]).toEqual([3, true, [w]]);
  });

  it('straightens all selected ways that are not too bendy as one action, and says when one is', () => {
    const { c, undo, way, alerts, listen } = setup();
    listen();
    const bendy = way([[0, 0], [50, 90], [100, 0]]);
    const a = way([[0, 200], [50, 210], [100, 200]]);
    const b = way([[0, 300], [50, 310], [100, 300]], { highway: 'path' });
    c.select([bendy, a, b]);
    c.straightenSelection();
    expect([bendy, a, b].map(w => w.nodes.length)).toEqual([3, 2, 2]);
    expect(alerts).toEqual(['Too bendy to straighten']);
    c.undoEdit();
    expect([[a, b].map(w => w.nodes.length), undo.canUndo()]).toEqual([[3, 3], false]);
    c.select([a]);
    c.straightenSelection();
    expect([a.nodes.length, alerts.length]).toEqual([2, 1]);
  });

  it('makes the selected areas round, and those of selected nodes right-angled, as one action', () => {
    const { c, undo, way, alerts, listen } = setup();
    listen();
    const area = (x: number) => {
      const corner = way([[x, 0], [x + 1, 1]]).nodes[0];
      return way([corner, [x + 100, 10], [x + 100, 100], [x, 105], corner]);
    };
    const [a, b] = [area(0), area(300)];
    const line = way([[0, 300], [100, 310], [200, 300]]);
    c.select([a, line, b]);
    c.circulariseSelection();
    expect([a, line, b].map(w => w.nodes.length > 10)).toEqual([true, false, true]);
    c.undoEdit();
    expect([undo.canUndo(), a.nodes.length]).toEqual([false, 5]);
    c.select([a.nodes[0], a, line.nodes[1]]);
    expect(c.selectedAreas).toEqual([a]);
    c.quadrilateraliseSelection();
    expect([undo.lastAction!.name, alerts]).toEqual(['Make objects right-angled', []]);
    const [p, q, r] = a.nodes;
    expect((p.lon - q.lon) * (r.lon - q.lon) + (p.latp - q.latp) * (r.latp - q.latp)).toBeCloseTo(0, 12);
  });

  it('makes an area right-angled with Q on it or on its node, and says when it cannot', () => {
    const { c, undo, way, key, alerts, listen } = setup();
    listen();
    const start = way([[0, 0], [1, 1]]).nodes[0];
    const area = way([start, [100, 10], [100, 100], [0, 105], start]);
    c.select([area]);
    key('KeyQ');
    c.undoEdit();
    c.setState(new SelectedWayNode(area, 1));
    key('KeyQ');
    expect(undo.lastAction!.name).toBe('Make objects right-angled');
    c.undoEdit();
    c.select([way([[0, 300], [100, 310], [200, 300]])]);
    key('KeyQ');
    const apex = way([[600, 0], [601, 1]]).nodes[0];
    c.select([way([apex, [700, 173], [500, 173], apex])]);
    key('KeyQ');
    expect([undo.canUndo(), alerts]).toEqual([false, ["Couldn't make right-angled"]]);
  });

  it('simplifies a way with Y to the accuracy chosen, and says when an area is too small', () => {
    const { c, way, key, alerts, listen } = setup();
    listen();
    const w = way([[0, 0], [50, 3], [100, 0]]);
    c.select([w]);
    c.simplifyTolerance = 0.00001;
    key('KeyY');
    expect(w.nodes.length).toBe(3);
    c.simplifyTolerance = 0.00005;
    key('KeyY');
    expect(w.nodes.length).toBe(2);
    const corner = way([[300, 0], [301, 1]]).nodes[0];
    const shed = way([corner, [303, 0], [303, 3], [300, 3], corner]);
    c.select([shed]);
    key('KeyY');
    expect([shed.nodes.length, alerts]).toEqual([5, ['Too small to simplify']]);
  });

  it('draws a way parallel to the selected one at the mouse with P, created by a click as one action', () => {
    const { graph, c, undo, way, mouse, key, state } = setup();
    const w = way([[100, 100], [300, 100]], { highway: 'service' });
    c.select([w]);
    mouse('move', 200, 80);
    key('KeyP');
    const drawn = c.state.shownWay!;
    const y = () => drawn.nodes.map(n => Math.round(-n.lat / PIXEL));
    expect([y(), graph.ways.size, undo.canUndo(), c.renderer.dragged.has(drawn)]).toEqual([[80, 80], 1, false, true]);
    mouse('move', 200, 140);
    expect(y()).toEqual([140, 140]);
    mouse('down', 200, 150);
    expect(state()).toBe('SelectedParallelWay');
    mouse('up', 200, 150);
    expect([y(), state(), c.state.selection[0] === drawn, graph.ways.get(drawn.id), drawn.tags, c.renderer.dragged.size, undo.lastAction!.name]).toEqual([[150, 150], 'SelectedWay', true, drawn, {}, 0, 'Create parallel way']);
    key('KeyR');
    expect(drawn.tags).toEqual({ highway: 'service' });
    c.undoEdit();
    c.undoEdit();
    expect([drawn.deleted, undo.canUndo()]).toEqual([true, false]);
  });

  it('leaves nothing of a parallel way after Esc, undo, redo or another key', () => {
    const { graph, c, undo, way, node, key, state } = setup();
    const start = node(100, 100);
    const w = way([start, [300, 100], [300, 300], start]);
    c.select([w]);
    key('KeyV');
    const before = ids(w);
    for (const drop of [() => key('Escape'), () => c.undoEdit(), () => c.redoEdit()]) {
      c.select([w]);
      c.parallelWay();
      expect(key('KeyB')).toBe(false);
      expect([c.state.shownWay!.isArea(), c.state.shownWay!.nodes.length]).toEqual([true, 4]);
      drop();
      expect([state(), ids(w), graph.ways.size, graph.nodes.size, undo.canUndo(), c.renderer.dragged.size]).toEqual(['NoSelection', before, 1, 3, true, 0]);
    }
  });

  it('draws a rectangle from a POI with Shift, which takes its tags and turns with the mouse', () => {
    const { graph, c, undo, node, mouse, state } = setup();
    const poi = node(100, 100, { building: 'yes' });
    c.select([poi]);
    mouse('down', 200, 150, null, { shiftKey: true });
    const w = c.state.shownWay!;
    const places = () => w.nodes.map(n => [Math.round(n.lon / PIXEL), Math.round(-n.lat / PIXEL)]);
    const flat = [[100, 100], [100, 150], [200, 150], [200, 100], [100, 100]];
    expect([places(), state(), w.tags, poi.tags]).toEqual([flat, 'DrawRectangle', { building: 'yes' }, {}]);
    mouse('move', 201, 151);
    expect(places()).toEqual(flat);
    mouse('move', 200, 180);
    const [a, b, d, e] = w.nodes;
    expect([(a.lon - b.lon) * (d.lon - b.lon) + (a.latp - b.latp) * (d.latp - b.latp), (a.lon - e.lon) * (d.lon - e.lon) + (a.latp - e.latp) * (d.latp - e.latp)].map(v => Math.abs(v) < 1e-15)).toEqual([true, true]);
    expect([places()[0], places()[2], JSON.stringify(places()) === JSON.stringify(flat)]).toEqual([flat[0], flat[2], false]);
    mouse('up', 200, 180);
    expect([state(), c.state.selection[0] === w, c.renderer.dragged.size]).toEqual(['SelectedWay', true, 0]);
    const turned = places();
    c.undoEdit();
    expect([w.deleted, poi.tags, poi.deleted, undo.canUndo(), graph.ways.get(w.id)?.deleted ?? true]).toEqual([true, { building: 'yes' }, false, false, true]);
    c.redoEdit();
    expect([places(), w.tags, poi.tags]).toEqual([turned, { building: 'yes' }, {}]);
  });

  it('takes the rectangle away with Esc, and draws none where the map cannot be edited', () => {
    const { c, undo, map, node, mouse, key, state } = setup();
    const poi = node(100, 100, { building: 'yes' });
    c.select([poi]);
    mouse('down', 200, 150, null, { shiftKey: true });
    const w = c.state.shownWay!;
    expect([key('KeyB'), key('Escape')]).toEqual([false, true]);
    expect([w.deleted, poi.tags, undo.canUndo(), undo.canRedo(), state()]).toEqual([true, { building: 'yes' }, false, false, 'SelectedPOINode']);
    mouse('up', 200, 150);
    expect([state(), undo.canUndo()]).toEqual(['NoSelection', false]);
    map.isEditable = () => false;
    c.select([poi]);
    mouse('down', 200, 150, null, { shiftKey: true });
    expect(state()).toBe('SelectedPOINode');
  });

  it('selects the ways and POIs in a box drawn with Ctrl, in addition to the selection, and takes out those selected', () => {
    const { c, way, node, mouse, state } = setup();
    const partly = way([[150, 150], [500, 150]]);
    const through = way([[0, 120], [500, 130]]);
    const around = way([[50, 50], [400, 50], [400, 400]]);
    const [poi, outside, gone] = [node(180, 180), node(300, 300), node(170, 170)];
    gone.deleted = true;
    const box = (keys = { ctrlKey: true }) => {
      mouse('down', 200, 200, null, keys);
      expect(mouse('move', 150, 120, null, keys)).toBe(true);
      expect([state(), c.state.shownWay]).toEqual(['SelectArea', c.state.selection.length === 1 ? around : null]);
      mouse('up', 100, 100, partly, keys);
    };
    box();
    expect([state(), c.state.selection]).toEqual(['SelectedMultiple', [partly, through, poi]]);
    box();
    expect(state()).toBe('NoSelection');
    c.select([around, partly]);
    box({ metaKey: true } as never);
    expect(c.state.selection).toEqual([around, through, poi]);
    c.select([around]);
    box();
    expect(c.state.selection).toEqual([around, partly, through, poi]);
    expect(outside.deleted).toBe(false);
  });

  it('keeps the selection after Ctrl+click on empty map, an empty box, or Esc', () => {
    const { c, undo, way, node, mouse, key, state } = setup();
    const w = way([[0, 0], [100, 0]]);
    const other = way([w.nodes[1], [100, 300]]);
    const poi = node(300, 0);
    c.setState(new SelectedWayNode(other, 0));
    w.insertNode(1, node(50, 0), a => a.doAction());
    const click = (x: number, end: () => void) => {
      mouse('down', 500, 500, null, { ctrlKey: true });
      expect([state(), key('KeyB')]).toEqual(['SelectArea', false]);
      if (x !== 500) mouse('move', x, 600, null, { ctrlKey: true });
      end();
    };
    const same = (type: string, sel: Entity[]) => {
      for (const [x, end] of [[500, () => mouse('up', 501, 501, null, { ctrlKey: true })], [600, () => mouse('up', 600, 600, null, { ctrlKey: true })], [600, () => { key('Escape'); mouse('up', 600, 600, null, { ctrlKey: true }); }]] as [number, () => void][]) {
        click(x, end);
        expect([state(), c.state.selection]).toEqual([type, sel]);
      }
    };
    same('SelectedWayNode', [w.nodes[2]]);
    expect(c.state.shownWay).toBe(other);
    for (const sel of [[], [w], [poi]]) {
      c.select(sel);
      same(state(), sel);
    }
    c.select([w, poi]);
    mouse('down', 100, 200, other, { ctrlKey: true });
    same('SelectedMultiple', [w, poi, other]);
    expect(undo.canUndo()).toBe(false);
  });

  it('draws the box from where the mouse was pressed, also after the map moved', () => {
    const { c, map, mouse, key } = setup();
    const calls: unknown[] = [];
    const ctx = { rect: (...a: number[]) => calls.push(a.map(Math.round)) } as Record<string, unknown>;
    for (const f of ['save', 'restore', 'beginPath', 'fill', 'stroke']) ctx[f] = () => {};
    mouse('down', 100, 100, null, { ctrlKey: true });
    mouse('move', 150, 80, null, { ctrlKey: true });
    c.state.drawDrag(ctx as never);
    map.toPoint = () => ({ x: 120, y: 90 });
    c.state.drawDrag(ctx as never);
    key('Escape');
    c.state.drawDrag(ctx as never);
    expect(calls).toEqual([[100, 100, 50, -20], [120, 90, 30, -10]]);
  });

  it('makes a multipolygon with H that takes the tags of the outer way, and adds holes to it', () => {
    const { graph, c, undo, way, node, key, alerts, listen, state } = setup();
    listen();
    const square = (x: number, r: number, tags: Record<string, string>) => {
      const start = node(x - r, 200 - r);
      return way([start, [x + r, 200 - r], [x + r, 200 + r], [x - r, 200 + r], start], tags);
    };
    const [outer, a, b, line] = [square(200, 100, { landuse: 'grass', name: 'A' }), square(150, 20, { natural: 'water' }), square(250, 20, {}), way([[0, 0], [10, 10]])];
    c.select([a, outer]);
    key('KeyH');
    const r = [...graph.relations.values()][0];
    const list = () => r.members.map(m => `${m.role} ${m.ref}`);
    expect([r.tags, list(), outer.tags, a.tags, state(), c.state.selection]).toEqual([{ landuse: 'grass', name: 'A', type: 'multipolygon' }, [`outer ${outer.id}`, `inner ${a.id}`], {}, { natural: 'water' }, 'SelectedWay', [outer]]);
    c.select([a, b, outer]);
    c.mergeWays();
    expect([list(), graph.relations.size, undo.lastAction!.name]).toEqual([[`outer ${outer.id}`, `inner ${a.id}`, `inner ${b.id}`], 1, 'Add to multipolygon']);
    c.undoEdit();
    c.undoEdit();
    expect([r.deleted, outer.tags, undo.canUndo(), undo.nextRedo!.name]).toEqual([true, { landuse: 'grass', name: 'A' }, false, 'Create multipolygon']);
    for (const sel of [[a, b], [outer, a, line], [outer, a, a.nodes[0]]]) {
      c.select(sel);
      key('KeyH');
      expect([state(), undo.canUndo()]).toEqual(['SelectedMultiple', false]);
    }
    expect(alerts).toEqual(Array(3).fill("Couldn't make the multipolygon"));
  });

  it('finds adjoining ways only among ways that are not areas and share an end', () => {
    const { c, way, node } = setup();
    const line = way([[0, 0], [100, 0]]);
    const [a, b] = [node(200, 0), node(300, 0)];
    const area = way([line.nodes[1], a, b, line.nodes[1]]);
    const apart = way([[0, 50], [100, 50]]);
    const middle = way([[50, -50], line.nodes[0], [50, 50]]);
    const joins = way([[150, 150], line.nodes[1]]);
    const adjoining = (...sel: Entity[]) => {
      c.select(sel);
      return (c.state as SelectedMultiple).hasAdjoiningWays();
    };
    expect([adjoining(line, area), adjoining(line, apart), adjoining(line, middle), adjoining(line, a), adjoining(line, joins)]).toEqual([false, false, false, false, true]);
  });
});

describe('Merging selected ways (Potlatch 3 SelectedMultiple)', () => {
  /** Merge two ways with tags, the second in a relation or not; returns the message. */
  const message = (a: Record<string, string>, b: Record<string, string>, relation: boolean) => {
    const { graph, c, way, key, alerts, listen } = setup();
    listen();
    const w = way([[0, 0], [100, 0]], a);
    const v = way([[200, 0], w.nodes[1]], b);
    if (relation) graph.createRelation({}, [{ type: 'way', ref: v.id, role: '' }], x => x.doAction());
    c.select([w, v]);
    key('KeyJ');
    return alerts[0];
  };

  it('tells which of tags and relations to check', () => {
    expect(message({ name: 'A' }, { name: 'B' }, true)).toBe('2 ways merged: check tags and relations');
    expect(message({ name: 'A' }, { name: 'B' }, false)).toBe('2 ways merged: check conflicting tags');
    expect(message({ name: 'A' }, {}, true)).toBe('2 ways merged: check relations');
    expect(message({ name: 'A' }, {}, false)).toBe('2 ways merged');
  });

  it('merges nothing, and says nothing, when the ways share no end', () => {
    const { undo, c, way, key, alerts, listen } = setup();
    listen();
    c.select([way([[0, 0], [100, 0]]), way([[0, 50], [100, 50]])]);
    key('KeyJ');
    expect([undo.canUndo(), alerts, c.state.selection.length]).toEqual([false, [], 2]);
  });
});

describe('Dragging (Potlatch 3 DragWayNode and DragSelection)', () => {
  it('inserts a dragged new node also into the other ways there', () => {
    const { c, under, way, mouse } = setup();
    const w = way([[0, 0], [100, 0]]);
    const other = way([[50, -50], [50, 50]]);
    under.push(other);
    c.select([w]);
    mouse('down', 50, 0, w, { shiftKey: true });
    mouse('up', 50, 0, w, { shiftKey: true });
    expect([ids(w)[1], ids(w).length]).toEqual([ids(other)[1], 3]);
  });

  it('starts moving the selection once the mouse moved far enough in either direction and long enough', () => {
    vi.useFakeTimers();
    const { c, way, mouse, state } = setup();
    const w = way([[0, 0], [100, 0]]);
    c.select([w]);
    mouse('down', 50, 0, w);
    vi.advanceTimersByTime(500);
    mouse('move', 51, 1, w);
    mouse('move', 51, 1, w);
    expect(c.renderer.dragOffset).toEqual({ x: 0, y: 0 });
    mouse('down', 51, 1, w);
    mouse('move', 51, 20, w);
    expect(c.renderer.dragOffset).toEqual({ x: 1, y: 20 });
    mouse('up', 51, 20, w);
    expect([Math.round(w.nodes[0].lon / PIXEL), Math.round(w.nodes[0].lat / PIXEL), state()]).toEqual([1, -20, 'SelectedWay']);
  });

  it('ignores a quick move, however far', () => {
    const { c, way, mouse } = setup();
    const w = way([[0, 0], [100, 0]]);
    c.select([w]);
    mouse('down', 50, 0, w);
    mouse('move', 90, 90, w);
    mouse('up', 90, 90, w);
    expect(w.nodes[0].lon).toBe(0);
  });

  it('moves the nodes and ways of a selection that also has a relation', () => {
    vi.useFakeTimers();
    const { graph, undo, c, way, mouse } = setup();
    const w = way([[0, 0], [100, 0]]);
    const r = graph.createRelation({}, [], a => a.doAction());
    c.select([r, w]);
    mouse('down', 50, 0, w);
    expect(c.state).toBeInstanceOf(DragSelection);
    vi.advanceTimersByTime(500);
    mouse('move', 60, 0, w);
    mouse('up', 60, 0, w);
    expect([Math.round(w.nodes[0].lon / PIXEL), r.modified]).toEqual([10, true]);
    undo.undo();
    expect(w.nodes[0].lon).toBe(0);
  });
});

describe('Leaving an unfinished drag', () => {
  /** Replace a way's middle node with O, and move the mouse with the new node. */
  const dragging = () => {
    const s = setup();
    const w = s.way([[0, 0], [100, 0], [200, 0]]);
    s.c.select([w.nodes[1]]);
    s.mouse('move', 100, 10);
    s.key('KeyO');
    const n = w.nodes[1];
    s.mouse('move', 150, 150);
    expect([s.state(), Math.round(n.lon / PIXEL)]).toEqual(['DragWayNode', 150]);
    return { ...s, w, n, place: () => [n.lon, -n.lat].map(d => Math.round(d / PIXEL)) };
  };

  it('puts the node back when something else is selected', () => {
    const { c, place } = dragging();
    c.select([]);
    expect(place()).toEqual([100, 10]);
  });

  it('puts the node back when it is deleted, and undo restores it there', () => {
    const { c, w, n, place, state } = dragging();
    c.deleteSelection();
    expect([n.deleted, w.nodes.length, state()]).toEqual([true, 2, 'NoSelection']);
    c.undoEdit();
    expect([n.deleted, w.nodes.length, place()]).toEqual([false, 3, [100, 10]]);
  });

  it('keeps the node where the mouse is released', () => {
    const { c, mouse, place, state } = dragging();
    mouse('up', 150, 150);
    expect([place(), state()]).toEqual([[150, 150], 'SelectedWayNode']);
    c.undoEdit();
    expect(place()).toEqual([100, 10]);
  });
});

describe('A point from the point palette (Potlatch 3 dragDropHandler)', () => {
  it('is created with its tags and selected in one undo step, which leaves nothing behind in any undo and redo', () => {
    const { graph, undo, c, state } = setup();
    const tags = { amenity: 'pub' };
    c.createPOI(tags, 0.001, 0.002);
    const [n] = c.state.selection as Node[];
    n.setTag('name', 'A', undo.addAction);
    expect([n.lat, n.lon, state(), tags]).toEqual([0.001, 0.002, 'SelectedPOINode', { amenity: 'pub' }]);
    undo.undo();
    undo.undo();
    expect([n.deleted, n.modified, undo.canUndo(), graph.nodes.size]).toEqual([true, false, false, 1]);
    undo.redo();
    undo.undo();
    undo.redo();
    undo.redo();
    expect([n.deleted, n.tags, undo.canRedo(), graph.nodes.size]).toEqual([false, { amenity: 'pub', name: 'A' }, false, 1]);
  });
});

describe('A click on empty map with nothing selected (Potlatch 3 NoSelection)', () => {
  it('starts a way only where the map is zoomed in enough to edit', () => {
    const { graph, undo, map, mouse, state } = setup();
    map.isEditable = () => false;
    mouse('down', 5, 5);
    mouse('up', 5, 5);
    expect([state(), undo.canUndo(), graph.nodes.size, graph.ways.size]).toEqual(['NoSelection', false, 0, 0]);
    map.isEditable = () => true;
    mouse('down', 5, 5);
    mouse('up', 5, 5);
    expect([state(), undo.canUndo(), graph.nodes.size, graph.ways.size]).toEqual(['DrawWay', true, 1, 1]);
  });

  it('deselects at any zoom', () => {
    const { c, undo, map, way, mouse, state } = setup();
    c.select([way([[0, 0], [100, 0]])]);
    map.isEditable = () => false;
    mouse('up', 5, 50);
    expect([state(), undo.canUndo()]).toEqual(['NoSelection', false]);
  });
});

describe('Drawing a way (Potlatch 3 DrawWay)', () => {
  /** Draw at the end of `w`. */
  const draw = (c: EditController, w: Way, editEnd = true, leaveNode = false) => c.setState(new DrawWay(w, editEnd, leaveNode));

  it('stops when the way has gone', () => {
    const { c, way, mouse, state } = setup();
    const w = way([[0, 0], [100, 0]]);
    draw(c, w);
    w.remove(a => a.doAction());
    c.state.drawDrag({} as CanvasRenderingContext2D);
    mouse('move', 5, 5);
    expect(state()).toBe('NoSelection');
  });

  it('ends the way when a click closes it', () => {
    const { c, way, mouse } = setup();
    const w = way([[0, 0], [100, 0], [100, 100]]);
    draw(c, w);
    mouse('up', 0, 0, w.nodes[0]);
    expect([w.isArea(), c.state.constructor]).toEqual([true, SelectedWay]);
  });

  it('selects the end node it drew at when the drawing started from a selected node', () => {
    const { c, way, key } = setup();
    const w = way([[0, 0], [100, 0]]);
    for (const [editEnd, index] of [[true, 1], [false, 0]] as const) {
      draw(c, w, editEnd, true);
      key('Escape');
      expect(c.state.selection).toEqual([w.nodes[index]]);
    }
  });

  it('gives up a way of one node with Backspace, also when it was not the last action, and keeps the node', () => {
    const { undo, c, node, way, key, state } = setup();
    const n = node(0, 0);
    draw(c, way([n]));
    const w = c.state.selectedWay!;
    n.setTag('name', 'A', undo.addAction);
    key('Backspace');
    expect([state(), w.deleted, n.deleted]).toEqual(['NoSelection', true, false]);
  });

  it('takes a node of another way out of the way with Backspace, and keeps it', () => {
    const { c, way, key } = setup();
    const other = way([[100, 0], [200, 0]]);
    const w = way([[0, 0], other.nodes[0]]);
    draw(c, w);
    key('Backspace');
    expect([w.nodes.length, other.nodes[0].deleted]).toEqual([1, false]);
  });

  /** Draw through the nodes `at` of a way followed, with the drawn way's `extra` nodes before them, press F, and return the followed indices. */
  const follow = (at: number[], closed = false, editEnd = true) => {
    const { c, way, key } = setup();
    const f = way([[0, 0], [100, 0], [100, 100], [0, 100]]);
    if (closed) f.appendNode(f.nodes[0], a => a.doAction());
    const nodes = at.map(i => f.nodes[i]);
    const w = way(editEnd ? nodes : [...nodes].reverse());
    draw(c, w, editEnd);
    key('KeyF');
    const indices = w.nodes.map(n => f.nodes.indexOf(n));
    return editEnd ? indices : indices.reverse();
  };

  it('follows a way with F from either end of the way being drawn, up to the end of the way followed', () => {
    expect(follow([0, 1])).toEqual([0, 1, 2]);
    expect(follow([2, 1], false, false)).toEqual([2, 1, 0]);
    expect(follow([2, 3])).toEqual([2, 3]);
    expect(follow([1, 0])).toEqual([1, 0]);
  });

  it('follows nothing with one node, or when the last two nodes are not both in another way', () => {
    expect(follow([0])).toEqual([0]);
    const { c, way, key } = setup();
    const [a, b] = [way([[100, 0], [100, 50]]), way([[0, 0], [0, 50]])];
    const w = way([b.nodes[0], a.nodes[0]]);
    draw(c, w);
    key('KeyF');
    w.appendNode(way([[300, 300], [310, 310]]).nodes[0], x => x.doAction());
    w.insertNode(2, way([[1, 1]]).nodes[0], x => x.doAction());
    key('KeyF');
    const lone = way([[5, 5], [6, 6]]);
    draw(c, lone);
    key('KeyF');
    expect([w.nodes.length, lone.nodes.length]).toEqual([4, 2]);
  });

  it('stops following a closed way where the way being drawn has gone round', () => {
    expect(follow([0, 1, 2, 3, 0], true)).toEqual([0, 1, 2, 3, 0]);
  });
});

describe('Object commands (Potlatch 3 ControllerState)', () => {
  it('shows the history of the selected object with H if it is in OSM, and does nothing until someone listens', () => {
    const { graph, c, way, key, alerts, listen } = setup();
    listen();
    graph.loadJSON({ elements: [{ type: 'node', id: 7, lat: 0, lon: 0, version: 1 }] });
    key('KeyH');
    c.select([way([[0, 0], [100, 0]])]);
    key('KeyH');
    c.select([graph.nodes.get(7)!]);
    key('KeyH');
    const shown: Entity[] = [];
    c.onHistory = e => shown.push(e);
    key('KeyH');
    expect([alerts, shown]).toEqual([["Can't show history, nothing selected", "Can't show history of an unsaved object"], [graph.nodes.get(7)]]);
  });

  it('asks with Esc to revert the selected objects that are in OSM', () => {
    const { graph, c, node, key, state } = setup();
    graph.loadJSON({ elements: [{ type: 'node', id: 7, lat: 0, lon: 0, version: 1 }] });
    const old = graph.nodes.get(7)!;
    const fresh = node(5, 5);
    c.select([fresh, old]);
    expect(key('Escape')).toBe(true);
    const asked: Entity[][] = [];
    c.onRevert = e => asked.push(e);
    key('Escape');
    c.select([fresh]);
    key('Escape');
    expect([asked, state()]).toEqual([[[old]], 'SelectedPOINode']);
  });

  it('reverts in one undo step, and keeps the way of a selected node unless the node leaves it', () => {
    const { graph, undo, c, state } = setup();
    const server = [
      { type: 'node' as const, id: 1, lat: 0, lon: 0, version: 1 }, { type: 'node' as const, id: 2, lat: 0, lon: 1, version: 1 }, { type: 'node' as const, id: 3, lat: 0, lon: 2, version: 1 },
      { type: 'way' as const, id: 10, version: 1, nodes: [1, 2] }
    ];
    graph.loadJSON({ elements: server });
    const w = graph.ways.get(10)!;
    w.nodes[1].setLatLon(1, 1, undo.addAction);
    c.setState(new SelectedWayNode(w, 1));
    c.revert([w.nodes[1]], [server[1]]);
    expect([state(), c.state.shownWay, w.nodes[1].lat, undo.lastAction!.name]).toEqual(['SelectedWayNode', w, 0, 'Revert to server version']);
    c.undoEdit();
    expect(w.nodes[1].lat).toBe(1);
    w.appendNode(graph.nodes.get(3)!, undo.addAction);
    c.select([w]);
    c.revert([w], server);
    expect([state(), w.nodes.length]).toEqual(['SelectedWay', 2]);
  });

  it('measures the distance between two clicks with E and goes back to the state before', () => {
    const { c, map, way, mouse, key, state, alerts, listen, undo } = setup();
    listen();
    const w = way([[0, 0], [100, 0]]);
    c.setState(new SelectedWayNode(w, 1));
    key('KeyE');
    expect([state(), c.state.selection, c.state.shownWay, key('KeyD')]).toEqual(['Measurement', [w.nodes[1]], w, false]);
    const calls: string[] = [];
    const ctx = new Proxy({}, { get: (_t, name: string) => (...args: number[]) => { calls.push(`${name} ${args}`); }, set: () => true }) as CanvasRenderingContext2D;
    c.state.drawDrag(ctx);
    expect(calls).toEqual([]);
    mouse('down', 10, 10);
    mouse('up', 10, 10);
    mouse('move', 40, 50);
    c.state.drawDrag(ctx);
    expect(calls).toContain('moveTo 10,10');
    expect(calls).toContain('lineTo 40,50');
    mouse('up', 40, 50);
    expect([state(), c.state.shownWay, alerts.length]).toEqual(['SelectedWayNode', w, 1]);
    expect(Number(/^Distance (\d+(\.\d)?)m$/.exec(alerts[0])![1])).toBeCloseTo(50 * PIXEL * Math.PI / 180 * 3958.75 * 1609, 1);
    key('KeyE');
    key('Escape');
    expect([state(), alerts.length]).toEqual(['SelectedWayNode', 1]);
    key('KeyE');
    mouse('down', 20, 20);
    mouse('up', 20, 20);
    key('Escape');
    expect(map.ignorePress).toHaveBeenCalledTimes(2);
    expect([state(), alerts.length]).toEqual(['SelectedWayNode', 1]);
    w.setTag('highway', 'path', undo.addAction);
    key('KeyE');
    c.undoEdit();
    expect([state(), w.tags]).toEqual(['SelectedWayNode', {}]);
    key('KeyE');
    c.redoEdit();
    expect([state(), w.tags]).toEqual(['SelectedWayNode', { highway: 'path' }]);
  });

  it('measures while drawing, but not from a way with one node, which would go', () => {
    const { mouse, key, state } = setup();
    mouse('up', 100, 100);
    key('KeyE');
    expect(state()).toBe('DrawWay');
    mouse('up', 200, 100);
    key('KeyE');
    expect(state()).toBe('Measurement');
    key('Escape');
    expect(state()).toBe('DrawWay');
  });
});
