import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AddNodeToWayAction, BeginWayAction, CompositeUndoableAction, CreatePOIAction, JoinNodeAction, MergeNodesAction, MergeWaysAction, MoveWayAction,
  RemoveNodeByIndexAction, ReplaceNodeWithNewAction, SplitWayAction, UndoableAction, UndoStack, UnjoinNodeAction, type Perform
} from '../src/osm/actions';
import { EditController } from '../src/edit/controller';
import { circularise, quadrilateralise, simplify, straighten } from '../src/edit/shapes';
import { DIFFERENT, EntityCollection } from '../src/osm/collection';
import { Graph, Way, type Node, type Relation } from '../src/osm/model';
import { RevertAction } from '../src/osm/revert';
import type { Renderer } from '../src/render/renderer';

/** Read a recorded OSM API response from test/fixtures. */
function fixture(name: string): { elements: never[] } {
  return JSON.parse(readFileSync(new URL(`fixtures/${name}.json`, import.meta.url), 'utf8'));
}

/**
 * Everything about the graph that an action may change, for comparing before and after. New entities whose creation
 * was undone stay in the graph as deleted, with nothing to upload, so they are left out.
 */
function snapshot(g: Graph): string {
  const parents = (e: { parents: Set<{ type: string; id: number }> }) => [...e.parents].map(p => `${p.type}${p.id}`).sort();
  const live = <T extends { id: number; deleted: boolean }>(m: Map<number, T>) => [...m.values()].filter(e => e.id > 0 || !e.deleted);
  return JSON.stringify({
    nodes: live(g.nodes).map(n => [n.id, n.lat, n.lon, n.tags, n.version, n.modified, n.deleted, parents(n)]),
    ways: live(g.ways).map(w => [w.id, w.nodes.map(n => n.id), w.tags, w.version, w.modified, w.deleted, parents(w)]),
    relations: live(g.relations).map(r => [r.id, r.members, r.tags, r.version, r.modified, r.deleted, parents(r)])
  });
}

/** A graph with nodes 1-4, way 10 (1-2-3), way 11 (3-4), POI 5, and relation 20 with way 10 then node 5. */
function small(): Graph {
  const g = new Graph();
  g.loadJSON({ elements: [
    { type: 'node', id: 1, lat: 0, lon: 0, version: 1 },
    { type: 'node', id: 2, lat: 0, lon: 0.001, version: 1 },
    { type: 'node', id: 3, lat: 0, lon: 0.002, version: 1 },
    { type: 'node', id: 4, lat: 0.001, lon: 0.002, version: 1 },
    { type: 'node', id: 5, lat: 0.001, lon: 0, version: 2, tags: { amenity: 'cafe' } },
    { type: 'way', id: 10, version: 3, nodes: [1, 2, 3], tags: { highway: 'path' } },
    { type: 'way', id: 11, version: 1, nodes: [3, 4] },
    { type: 'relation', id: 20, version: 1, tags: { type: 'route' }, members: [{ type: 'way', ref: 10, role: '' }, { type: 'node', ref: 5, role: 'stop' }] }
  ] } as never);
  return g;
}

/** A controller for `g` and `undo`, on a map of a hundred-thousandth of a degree for each pixel, with lat/lon 0/0 at pixel 0/0. */
function controllerOf(g: Graph, undo: UndoStack): EditController {
  const renderer = { selection: {}, dragged: new Set(), dragOffset: { x: 0, y: 0 }, waysAt: () => [] } as unknown as Renderer;
  return new EditController(g, undo, renderer, {
    toLatLon: (x, y) => ({ lat: -y * 1e-5, lon: x * 1e-5 }), toPoint: (lat, lon) => ({ x: lon * 1e5, y: -lat * 1e5 }),
    bounds: () => ({ west: -1, south: -1, east: 1, north: 1 }), isEditable: () => true, panTo: () => {}, redraw: () => {}, redrawDrag: () => {}, ignorePress: () => {},
    layerObjectAt: () => null, layerOf: () => null, redrawLayers: () => {}
  });
}

/** Do `edit` on a fresh graph, then check that undo restores the graph exactly and redo repeats the edit. */
function roundTrip(edit: (g: Graph, undo: UndoStack) => void, graph: () => Graph = small): { g: Graph; undo: UndoStack } {
  const g = graph();
  const undo = new UndoStack();
  const before = snapshot(g);
  edit(g, undo);
  const after = snapshot(g);
  expect(after).not.toBe(before);
  while (undo.canUndo()) undo.undo();
  expect(snapshot(g)).toBe(before);
  while (undo.canRedo()) undo.redo();
  expect(snapshot(g)).toBe(after);
  return { g, undo };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('Undoable actions (Potlatch 3 halcyon/connection/actions)', () => {
  it('moves a node, and undo moves it back and marks it unmodified', () => {
    const { g } = roundTrip((g, undo) => g.nodes.get(2)!.setLatLon(0.0005, 0.001, undo.addAction));
    expect(g.nodes.get(2)!.modified).toBe(true);
  });

  it('undoes moves of one node within a second as one step, and later moves separately', () => {
    vi.useFakeTimers();
    const g = small();
    const undo = new UndoStack();
    const n = g.nodes.get(2)!;
    n.setLatLon(0.0001, 0.001, undo.addAction);
    vi.advanceTimersByTime(500);
    n.setLatLon(0.0002, 0.001, undo.addAction);
    vi.advanceTimersByTime(1500);
    n.setLatLon(0.0003, 0.001, undo.addAction);
    undo.undo();
    expect(n.lat).toBe(0.0002);
    undo.undo();
    expect([n.lat, n.modified, undo.canUndo()]).toEqual([0, false, false]);
  });

  it('keeps a node modified by an earlier action after undoing a later one', () => {
    const g = small();
    const undo = new UndoStack();
    const n = g.nodes.get(5)!;
    n.setTag('name', 'Cafe', undo.addAction);
    n.setLatLon(0.002, 0, undo.addAction);
    undo.undo();
    expect(n.modified).toBe(true);
    undo.undo();
    expect(n.modified).toBe(false);
  });

  it('sets, changes and deletes tags, merging changes to the same tag in a row', () => {
    roundTrip((g, undo) => g.ways.get(10)!.setTag('name', 'A', undo.addAction));
    roundTrip((g, undo) => g.ways.get(10)!.setTag('highway', null, undo.addAction));
    const g = small();
    const undo = new UndoStack();
    const w = g.ways.get(10)!;
    w.setTag('name', 'A', undo.addAction);
    w.setTag('name', 'AB', undo.addAction);
    undo.undo();
    expect([w.tags.name, undo.canUndo()]).toEqual([undefined, false]);
  });

  it('adds nothing to undo for a change that changes nothing', () => {
    const g = small();
    const undo = new UndoStack();
    g.ways.get(10)!.setTag('highway', 'path', undo.addAction);
    g.nodes.get(1)!.setLatLon(0, 0, undo.addAction);
    expect(undo.canUndo()).toBe(false);
  });

  it('inserts, appends and removes way nodes', () => {
    roundTrip((g, undo) => g.ways.get(10)!.insertNode(1, g.nodes.get(4)!, undo.addAction));
    roundTrip((g, undo) => g.ways.get(11)!.appendNode(g.nodes.get(1)!, undo.addAction));
    roundTrip((g, undo) => g.ways.get(10)!.removeNode(g.nodes.get(2)!, undo.addAction));
    roundTrip((g, undo) => g.ways.get(10)!.removeNodeByIndex(0, undo.addAction));
  });

  it('marks a way deleted when its last node is removed', () => {
    const { g } = roundTrip((g, undo) => {
      const w = g.ways.get(11)!;
      w.removeNode(g.nodes.get(3)!, undo.addAction);
      w.removeNode(g.nodes.get(4)!, undo.addAction);
    });
    expect(g.ways.get(11)!.deleted).toBe(true);
  });

  it('deletes a node from its ways, and undo puts it back in the same position', () => {
    const { g } = roundTrip((g, undo) => g.nodes.get(2)!.remove(undo.addAction));
    expect([g.nodes.get(2)!.deleted, g.ways.get(10)!.nodes.map(n => n.id)]).toEqual([true, [1, 3]]);
  });

  it('deletes a way with its untagged nodes that are in nothing else, and keeps the others', () => {
    const { g } = roundTrip((g, undo) => g.ways.get(10)!.remove(undo.addAction));
    const deleted = [1, 2, 3].map(id => g.nodes.get(id)!.deleted);
    expect([g.ways.get(10)!.deleted, ...deleted]).toEqual([true, true, true, false]);
    expect(g.relations.get(20)!.members).toEqual([{ type: 'node', ref: 5, role: 'stop' }]);
  });

  it('deletes a relation whose only member is removed', () => {
    const { g } = roundTrip((g, undo) => {
      g.relations.get(20)!.removeMember(g.nodes.get(5)!, undo.addAction);
      g.relations.get(20)!.removeMember(g.ways.get(10)!, undo.addAction);
    });
    expect([g.relations.get(20)!.deleted, g.ways.get(10)!.parents.size]).toEqual([true, 0]);
  });

  it('adds and removes relation members by index', () => {
    roundTrip((g, undo) => g.relations.get(20)!.insertMember(1, { type: 'way', ref: 11, role: '' }, undo.addAction));
    roundTrip((g, undo) => g.relations.get(20)!.appendMember({ type: 'way', ref: 999, role: '' }, undo.addAction));
    roundTrip((g, undo) => g.relations.get(20)!.removeMemberByIndex(0, undo.addAction));
  });

  it('deletes a relation whose only member is removed by index', () => {
    const { g } = roundTrip((g, undo) => {
      g.relations.get(20)!.removeMemberByIndex(1, undo.addAction);
      g.relations.get(20)!.removeMemberByIndex(0, undo.addAction);
    });
    expect([g.relations.get(20)!.deleted, g.ways.get(10)!.parents.size]).toEqual([true, 0]);
  });

  it('adds nothing to undo for removing a node or member that is not there', () => {
    const g = small();
    const undo = new UndoStack();
    g.ways.get(10)!.removeNode(g.nodes.get(4)!, undo.addAction);
    g.relations.get(20)!.removeMember(g.nodes.get(1)!, undo.addAction);
    expect([undo.canUndo(), g.ways.get(10)!.nodes.length, g.relations.get(20)!.members.length]).toEqual([false, 3, 2]);
  });

  it('removes the repeat left behind where a removed node was between two copies of one node', () => {
    const { g } = roundTrip((g, undo) => {
      const w = g.ways.get(11)!;
      w.appendNode(g.nodes.get(3)!, undo.addAction);
      w.removeNode(g.nodes.get(4)!, undo.addAction);
    });
    expect(g.ways.get(11)!.nodes.map(n => n.id)).toEqual([3]);
  });

  it('undoes the done part of a composite action when a later part fails, and redoes the undone part when an undo fails', () => {
    const g = small();
    const w = g.ways.get(10)!;
    const failing = new CompositeUndoableAction('Fails');
    w.setTag('name', 'A', failing.push);
    failing.push(new UndoableAction());
    expect(failing.doAction()).toBe(UndoableAction.FAIL);
    expect(new UndoableAction().undoAction()).toBe(UndoableAction.FAIL);
    expect([w.tags.name, w.modified]).toEqual([undefined, false]);

    const undo = new UndoStack();
    const way = g.createWay({}, [g.nodes.get(1)!], undo.addAction);
    const stuck = new CompositeUndoableAction('Stuck');
    stuck.push(new AddNodeToWayAction(way, g.nodes.get(4)!, way.nodes, -1));
    way.setTag('name', 'B', stuck.push);
    undo.addAction(stuck);
    g.relations.get(20)!.appendMember({ type: 'way', ref: way.id, role: '' }, a => a.doAction());
    undo.undo();
    expect([way.nodes.map(n => n.id), way.tags.name, undo.lastAction]).toEqual([[1, 4], 'B', stuck]);
  });

  it('creates entities with ids counting down from -1, unique across undo and redo', () => {
    const { g, undo } = roundTrip((g, undo) => {
      const action = new CompositeUndoableAction('Create way');
      const a = g.createNode({}, 0.002, 0, action.push);
      const b = g.createNode({}, 0.002, 0.001, action.push);
      g.createWay({ highway: 'path' }, [a, b], action.push);
      undo.addAction(action);
    });
    expect([...g.nodes.keys()].filter(id => id < 0)).toEqual([-1, -2]);
    expect([...g.ways.keys()].filter(id => id < 0)).toEqual([-3]);
    g.createNode({}, 0, 0, undo.addAction);
    expect(g.nodes.has(-4)).toBe(true);
  });

  it('marks a created way deleted when undone, and unmodified, so that it is not uploaded', () => {
    const g = small();
    const undo = new UndoStack();
    const w = g.createWay({}, [g.nodes.get(1)!, g.nodes.get(4)!], undo.addAction);
    undo.undo();
    expect([w.deleted, w.modified, g.nodes.get(1)!.parents.has(w)]).toEqual([true, false, false]);
  });
});

describe('Actions that have little or nothing to do', () => {
  it('does a composite action once until it is undone, and undoes it once', () => {
    const g = small();
    const action = new CompositeUndoableAction('Tag');
    expect(action.undoAction()).toBe(UndoableAction.FAIL);
    g.ways.get(10)!.setTag('name', 'A', action.push);
    expect([action.doAction(), action.doAction(), action.undoAction(), action.undoAction()])
      .toEqual([UndoableAction.SUCCESS, UndoableAction.FAIL, UndoableAction.SUCCESS, UndoableAction.FAIL]);
  });

  it('refuses to add an action that fails', () => {
    const undo = new UndoStack();
    expect(() => undo.addAction(new UndoableAction())).toThrow('Failure performing');
    expect(undo.canUndo()).toBe(false);
  });

  it('undoes the last action of a type without a further test', () => {
    const g = small();
    const undo = new UndoStack();
    undo.addAction(new RemoveNodeByIndexAction(g.ways.get(10)!, g.ways.get(10)!.nodes, 1));
    expect([undo.undoIfAction(AddNodeToWayAction), undo.undoIfAction(RemoveNodeByIndexAction)]).toEqual([false, true]);
    expect(g.ways.get(10)!.nodes.map(n => n.id)).toEqual([1, 2, 3]);
  });

  it('deletes a relation once, and brings a new one back as modified', () => {
    const g = small();
    const undo = new UndoStack();
    const r = g.createRelation({}, [], undo.addAction);
    r.remove(undo.addAction);
    const after = undo.lastAction;
    r.remove(undo.addAction);
    expect([r.deleted, undo.lastAction]).toEqual([true, after]);
    undo.undo();
    expect([r.deleted, r.modified]).toEqual([false, true]);
  });

  it('moves a node shared by two moved ways once', () => {
    const { g } = roundTrip((g, undo) => {
      const moved = new Set<Node>();
      const both = new CompositeUndoableAction('Move');
      for (const id of [10, 11]) both.push(new MoveWayAction(g.ways.get(id)!, -0.001, 0, moved));
      undo.addAction(both);
    });
    expect([3, 4].map(id => g.nodes.get(id)!.lat)).toEqual([0.001, 0.002]);
  });

  it('changes nothing when unjoining a node of one way', () => {
    const g = small();
    const undo = new UndoStack();
    undo.addAction(new UnjoinNodeAction(g.nodes.get(1)!, g.ways.get(10)!, (t, la, lo, p) => g.createNode(t, la, lo, p)));
    expect(undo.canUndo()).toBe(false);
  });

  it('removes nodes that a way repeated already when merging nodes of it', () => {
    const repeated = () => {
      const g = small();
      g.loadJSON({ elements: [{ type: 'way', id: 12, version: 1, nodes: [4, 4, 1] }] } as never);
      return g;
    };
    const { g } = roundTrip((g, undo) => undo.addAction(new MergeNodesAction(g.nodes.get(1)!, g.nodes.get(5)!, [g.ways.get(12)!])), repeated);
    expect(g.ways.get(12)!.nodes.map(n => n.id)).toEqual([4, 1]);
  });

  it('does not repeat a node next to itself in a way', () => {
    const g = small();
    const undo = new UndoStack();
    const w = g.ways.get(10)!;
    w.insertNode(1, g.nodes.get(2)!, undo.addAction);
    w.insertNode(1, g.nodes.get(1)!, undo.addAction);
    w.appendNode(g.nodes.get(3)!, undo.addAction);
    w.prependNode(g.nodes.get(1)!, undo.addAction);
    expect([w.nodes.map(n => n.id), undo.canUndo()]).toEqual([[1, 2, 3], false]);
  });

  it('deletes a way whose only node goes', () => {
    const g = small();
    const undo = new UndoStack();
    const w = g.createWay({}, [g.nodes.get(5)!], undo.addAction);
    g.nodes.get(5)!.removeFromParents(undo.addAction);
    expect([w.deleted, w.nodes]).toEqual([true, []]);
  });
});

describe('Merging and splitting ways in relations', () => {
  it('merges ways of one relation without adding the merged way to it again', () => {
    const g = small();
    g.loadJSON({ elements: [{ type: 'relation', id: 21, version: 1, tags: { type: 'route' }, members: [10, 11].map(ref => ({ type: 'way', ref, role: '' })) }] } as never);
    const undo = new UndoStack();
    const merge = new MergeWaysAction(g.ways.get(10)!, g.ways.get(11)!, 1, 0);
    undo.addAction(merge);
    expect([g.relations.get(21)!.members.map(m => m.ref), merge.relationsMerged]).toEqual([[10], false]);
  });

  /** Way 10 split at node 2 in a relation with these members; returns its members after it. */
  const splitIn = (tags: Record<string, string>, members: [string, number, string][]) => {
    const g = small();
    g.loadJSON({ elements: [
      { type: 'node', id: 6, lat: 0, lon: -0.001, version: 1 },
      { type: 'way', id: 12, version: 1, nodes: [6, 1] },
      { type: 'way', id: 13, version: 1, nodes: [3, 4, 1] },
      { type: 'relation', id: 21, version: 1, tags, members: members.map(([type, ref, role]) => ({ type, ref, role })) }
    ] } as never);
    new UndoStack().addAction(new SplitWayAction(g.ways.get(10)!, 1, (t, n, p) => g.createWay(t, n, p)));
    return g.relations.get(21)!.members.map(m => m.ref);
  };

  it('keeps both parts in a turn restriction whose via is a way', () => {
    expect(splitIn({ type: 'restriction' }, [['way', 10, 'from'], ['way', 11, 'via'], ['way', 12, 'to']])).toEqual([10, -1, 11, 12]);
  });

  it('puts the new way after the old one when the way before it is at its start, or the one after it is at both ends', () => {
    expect(splitIn({ type: 'route' }, [['way', 12, ''], ['way', 10, '']])).toEqual([12, 10, -1]);
    expect(splitIn({ type: 'route' }, [['way', 10, ''], ['way', 13, '']])).toEqual([10, -1, 13]);
    expect(splitIn({ type: 'route' }, [['way', 10, ''], ['way', 12, '']])).toEqual([-1, 10, 12]);
  });
});

describe('Edits and downloads', () => {
  it('loads objects without tags, versions, nodes or members, and leaves out nodes that did not come', () => {
    const g = new Graph();
    g.loadJSON({ elements: [{ type: 'node', id: 1, lat: 0, lon: 0 }, { type: 'way', id: 10 }, { type: 'way', id: 11, nodes: [1, 9] }, { type: 'relation', id: 20 }] } as never);
    expect([g.nodes.get(1)!.tags, g.ways.get(10)!.nodes, g.ways.get(11)!.nodes.length, g.relations.get(20)!.tags, g.relations.get(20)!.members]).toEqual([{}, [], 1, {}, []]);
    expect([1, 10, 20].map((id, i) => g.entity((['node', 'way', 'relation'] as const)[i], id)!.version)).toEqual([0, 0, 0]);
  });

  it('replaces objects with server versions without tags, nodes or members, and changes nothing without one', () => {
    const g = small();
    const [w, r] = [g.ways.get(10)!, g.relations.get(20)!];
    g.revertJSON(w, { elements: [] });
    expect([w.nodes.length, w.version]).toEqual([3, 3]);
    g.revertJSON(w, { elements: [{ type: 'way', id: 10, nodes: [1, 99] }] } as never);
    expect([w.nodes.map(n => n.id), w.tags, w.version]).toEqual([[1], {}, 0]);
    g.revertJSON(w, { elements: [{ type: 'way', id: 10 }] } as never);
    g.revertJSON(r, { elements: [{ type: 'relation', id: 20 }] } as never);
    expect([w.nodes, r.members, r.tags]).toEqual([[], [], {}]);
  });

  it('keeps an edited POI, and a way with a moved node, when purging outside the view', () => {
    const g = small();
    const undo = new UndoStack();
    g.nodes.get(5)!.setTag('name', 'edited', undo.addAction);
    g.nodes.get(4)!.setLatLon(0.0011, 0.002, undo.addAction);
    g.purgeOutside([{ west: 10, south: 10, east: 11, north: 11 }]);
    expect([g.nodes.has(5), g.ways.has(11), g.ways.has(10)]).toEqual([true, true, false]);
  });

  it('keeps a deleted way deleted after the next download of the same area', () => {
    const g = small();
    const undo = new UndoStack();
    g.ways.get(11)!.remove(undo.addAction);
    g.loadJSON({ elements: [{ type: 'way', id: 11, version: 1, nodes: [3, 4] }] } as never);
    expect(g.ways.get(11)!.deleted).toBe(true);
    expect(g.nodes.get(3)!.parents.has(g.ways.get(11)!)).toBe(false);
  });

  it('does not link members back to a deleted relation on the next download', () => {
    const g = small();
    const undo = new UndoStack();
    g.relations.get(20)!.remove(undo.addAction);
    g.loadJSON({ elements: [{ type: 'node', id: 6, lat: 0, lon: 0, version: 1 }] } as never);
    expect([g.ways.get(10)!.parents.size, g.nodes.get(5)!.parents.size]).toEqual([0, 0]);
  });
});

describe('Relations in the Jerusalem recorded data', () => {
  /** The 17 relations that list way 1455273971, with the member positions. */
  const memberships = (g: Graph, way: Way) => [...g.relations.values()].flatMap(r => r.members.flatMap((m, i) => (m.type === 'way' && m.ref === way.id ? [`${r.id}:${i}`] : [])));

  it('deletes a way from all 17 of its relations, and undo puts it back in the same positions', () => {
    const jerusalem = () => {
      const g = new Graph();
      g.loadJSON(fixture('jerusalem'));
      return g;
    };
    const g0 = jerusalem();
    const before = memberships(g0, g0.ways.get(1455273971)!);
    expect(before).toHaveLength(17);
    const { g, undo } = roundTrip((g, undo) => g.ways.get(1455273971)!.remove(undo.addAction), jerusalem);
    expect(memberships(g, g.ways.get(1455273971)!)).toEqual([]);
    undo.undo();
    expect(memberships(g, g.ways.get(1455273971)!)).toEqual(before);
  });

  it('keeps the members that were never downloaded in an edited incomplete route', () => {
    const g = new Graph();
    g.loadJSON(fixture('jerusalem'));
    const undo = new UndoStack();
    const route = g.relations.get(12458892)!;
    const before = route.members.slice();
    const loaded = route.members.find(m => m.type === 'way' && g.ways.has(m.ref))!;
    route.removeMember(g.ways.get(loaded.ref)!, undo.addAction);
    expect(route.members).toEqual(before.filter(m => m !== loaded));
    expect(route.members.filter(m => g.entity(m.type, m.ref) === undefined).length).toBe(136);
  });
});

describe('Step 2 actions (Potlatch 3 halcyon/connection/actions)', () => {
  /** Split way `id` of `g` at `index`, through the undo stack. */
  const split = (g: Graph, undo: UndoStack, id: number, index: number) => {
    const action = new SplitWayAction(g.ways.get(id)!, index, (t, n, p) => g.createWay(t, n, p));
    undo.addAction(action);
    return action.newWay!;
  };

  it('splits a way, adding the new way to its relations next to the old one', () => {
    const { g } = roundTrip((g, undo) => split(g, undo, 10, 1));
    expect([g.ways.get(10)!.nodes.map(n => n.id), g.ways.get(-1)!.nodes.map(n => n.id), g.ways.get(-1)!.tags]).toEqual([[1, 2], [2, 3], { highway: 'path' }]);
    expect(g.relations.get(20)!.members.map(m => `${m.type}${m.ref}`)).toEqual(['way10', 'way-1', 'node5']);
  });

  it('orders the new way by the nearest way members, also in a route that comes back the same way, unlike Potlatch 3', () => {
    const g = small();
    g.loadJSON({ elements: [
      { type: 'relation', id: 21, version: 1, tags: { type: 'route' }, members: [10, 11, 11, 10].map(ref => ({ type: 'way', ref, role: '' })) }
    ] } as never);
    const undo = new UndoStack();
    const before = snapshot(g);
    split(g, undo, 10, 1);
    expect(g.relations.get(21)!.members.map(m => m.ref)).toEqual([10, -1, 11, 11, -1, 10]);
    undo.undo();
    expect(snapshot(g)).toBe(before);
  });

  it('orders the new way in both directions of a route that goes out and back on the same way, unlike Potlatch 3', () => {
    const g = small();
    g.loadJSON({ elements: [
      { type: 'relation', id: 21, version: 1, tags: { type: 'route' }, members: [10, 10].map(ref => ({ type: 'way', ref, role: '' })) },
      { type: 'relation', id: 22, version: 1, tags: { type: 'route' }, members: [11, 10, 10, 11].map(ref => ({ type: 'way', ref, role: '' })) }
    ] } as never);
    split(g, new UndoStack(), 10, 1);
    expect([21, 22].map(r => g.relations.get(r)!.members.map(m => m.ref))).toEqual([[10, -1, -1, 10], [11, -1, 10, 10, -1, 11]]);
  });

  it('keeps each part of a split way in the turn restrictions whose via node it has', () => {
    const g = small();
    g.loadJSON({ elements: [
      { type: 'relation', id: 30, version: 1, tags: { type: 'restriction' }, members: [{ type: 'way', ref: 10, role: 'from' }, { type: 'node', ref: 1, role: 'via' }, { type: 'way', ref: 11, role: 'to' }] },
      { type: 'relation', id: 31, version: 1, tags: { type: 'restriction' }, members: [{ type: 'way', ref: 10, role: 'from' }, { type: 'node', ref: 3, role: 'via' }, { type: 'way', ref: 11, role: 'to' }] }
    ] } as never);
    const undo = new UndoStack();
    const before = snapshot(g);
    split(g, undo, 10, 1);
    const ids = (r: number) => g.relations.get(r)!.members.filter(m => m.type === 'way').map(m => m.ref);
    expect([ids(30), ids(31)]).toEqual([[10, 11], [-1, 11]]);
    undo.undo();
    expect(snapshot(g)).toBe(before);
  });

  it('keeps both parts of a split Dead Sea outer way in the multipolygon, and puts all nodes back on undo', () => {
    const deadsea = () => {
      const g = new Graph();
      g.loadJSON(fixture('deadsea-relation-9351124'));
      return g;
    };
    const g0 = deadsea();
    const rel = g0.relations.get(9351124)!;
    const outer = rel.findMembersByRole('outer')[0];
    const { g } = roundTrip((g, undo) => split(g, undo, outer.id, 100), deadsea);
    const roles = g.relations.get(9351124)!.members.filter(m => m.ref === outer.id || m.ref === -1).map(m => `${m.ref}:${m.role}`);
    expect(roles.sort()).toEqual([`${outer.id}:outer`, '-1:outer'].sort());
  });

  it('merges two ways end to end, with their tags and relations, and deletes the second', () => {
    const { g } = roundTrip((g, undo) => {
      g.ways.get(11)!.setTag('highway', 'track', undo.addAction);
      undo.addAction(new MergeWaysAction(g.ways.get(10)!, g.ways.get(11)!, 1, 0));
    });
    expect([g.ways.get(10)!.nodes.map(n => n.id), g.ways.get(10)!.tags.highway, g.ways.get(11)!.deleted]).toEqual([[1, 2, 3, 4], 'path; track', true]);
  });

  it('moves a way and reverses it', () => {
    const { g } = roundTrip((g, undo) => {
      undo.addAction(new MoveWayAction(g.ways.get(10)!, -0.001, 0, new Set()));
      g.ways.get(10)!.reverseNodes(undo.addAction);
    });
    expect(g.ways.get(10)!.nodes.map(n => [n.id, n.lat])).toEqual([[3, 0.001], [2, 0.001], [1, 0.001]]);
  });

  it('joins a node into ways that do not have it', () => {
    const { g } = roundTrip((g, undo) => undo.addAction(new JoinNodeAction(g.nodes.get(4)!, [g.ways.get(10)!, g.ways.get(11)!])));
    expect([g.ways.get(10)!.nodes.map(n => n.id), g.ways.get(11)!.nodes.map(n => n.id)]).toEqual([[1, 2, 4, 3], [3, 4]]);
  });

  it('merges nodes that a way goes through twice without losing its other nodes, unlike Potlatch 3', () => {
    for (const [nodes, merged] of [[[1, 2, 1, 4, 2], [1, 4, 1]], [[2, 5, 2, 5], [1, 5, 1, 5]], [[2, 1, 4, 2], [1, 4, 1]], [[3, 1, 2, 4], [3, 1, 4]]]) {
      const looped = () => {
        const g = small();
        g.loadJSON({ elements: [{ type: 'way', id: 12, version: 1, nodes }] } as never);
        return g;
      };
      const { g } = roundTrip((g, undo) => undo.addAction(new MergeNodesAction(g.nodes.get(1)!, g.nodes.get(2)!, [g.ways.get(12)!])), looped);
      expect(g.ways.get(12)!.nodes.map(n => n.id)).toEqual(merged);
    }
  });

  it('joins a node into a way, unjoins a junction, replaces a node and merges nodes, and redoes each the same way', () => {
    roundTrip((g, undo) => undo.addAction(new JoinNodeAction(g.nodes.get(4)!, [g.ways.get(10)!])));
    roundTrip((g, undo) => undo.addAction(new UnjoinNodeAction(g.nodes.get(3)!, g.ways.get(10)!, (t, la, lo, p) => g.createNode(t, la, lo, p))));
    roundTrip((g, undo) => undo.addAction(new ReplaceNodeWithNewAction(g.nodes.get(2)!, p => g.createNode({}, 0.0005, 0.001, p))));
    const { g } = roundTrip((g, undo) => undo.addAction(new MergeNodesAction(g.nodes.get(2)!, g.nodes.get(3)!, [g.ways.get(10)!, g.ways.get(11)!])));
    expect([g.ways.get(10)!.nodes.map(n => n.id), g.ways.get(11)!.nodes.map(n => n.id), g.nodes.get(3)!.deleted]).toEqual([[1, 2], [2, 4], true]);
  });

  it('leaves no stray new node after redoing an unjoin or a node replacement, unlike Potlatch 3', () => {
    for (const make of [
      (g: Graph) => new UnjoinNodeAction(g.nodes.get(3)!, g.ways.get(10)!, (t, la, lo, p) => g.createNode(t, la, lo, p)),
      (g: Graph) => new ReplaceNodeWithNewAction(g.nodes.get(2)!, p => g.createNode({}, 0.0005, 0.001, p))
    ]) {
      const g = small();
      const undo = new UndoStack();
      undo.addAction(make(g));
      undo.undo();
      undo.redo();
      expect([...g.nodes.values()].filter(n => n.id < 0 && !n.deleted).map(n => [n.id, n.hasParentWays])).toEqual([[-1, true]]);
    }
  });

  it('keeps a relation whose only member node is replaced', () => {
    const g = small();
    g.loadJSON({ elements: [{ type: 'relation', id: 32, version: 1, tags: { type: 'site' }, members: [{ type: 'node', ref: 5, role: '' }] }] } as never);
    const undo = new UndoStack();
    undo.addAction(new ReplaceNodeWithNewAction(g.nodes.get(5)!, p => g.createNode({}, 0.001, 0, p)));
    expect([g.relations.get(32)!.deleted, g.relations.get(32)!.members]).toEqual([false, [{ type: 'node', ref: -1, role: '' }]]);
  });

  it('finds where the loop of a P-shaped way joins its stem', () => {
    const g = small();
    const stemFirst = g.createWay({}, [1, 2, 3, 4, 2].map(id => g.nodes.get(id)!), a => a.doAction());
    const loopFirst = g.createWay({}, [2, 3, 4, 2, 1].map(id => g.nodes.get(id)!), a => a.doAction());
    expect([stemFirst.isPShape(), stemFirst.getPJunctionNodeIndex()]).toEqual([true, 1]);
    expect([loopFirst.isPShape(), loopFirst.getPJunctionNodeIndex()]).toEqual([true, 3]);
  });

  it('creates a POI', () => {
    const { g } = roundTrip((g, undo) => undo.addAction(new CreatePOIAction(p => g.createNode({}, 0.002, 0.002, p))));
    expect(g.nodes.get(-1)!.hasParentWays).toBe(false);
  });
});

describe('Drawing and undo (Potlatch 3 DrawWay and AddNodeToWayAction)', () => {
  /** Add a new node to the end of `way`, as a click on empty map does while drawing (Potlatch 3 DrawWay.createAndAddNode). */
  const addNode = (g: Graph, undo: UndoStack, way: Way, lat: number, lon: number) => {
    const action = new CompositeUndoableAction('Add node');
    way.appendNode(g.createNode({}, lat, lon, action.push), action.push);
    undo.addAction(action);
  };

  it('keeps a way and its node linked after undoing and redoing a way started from that node, unlike Potlatch 3', () => {
    const g = small();
    const undo = new UndoStack();
    const e = g.nodes.get(2)!;
    const w = g.createWay({}, [e], undo.addAction);
    addNode(g, undo, w, 0.0005, 0.001);
    undo.undo();
    expect([w.deleted, e.parents.has(w), undo.canUndo()]).toEqual([true, false, false]);
    undo.redo();
    expect([w.deleted, w.nodes.map(n => n.id), e.parents.has(w)]).toEqual([false, [2, -2], true]);
    g.ways.get(10)!.remove(undo.addAction);
    expect([e.deleted, w.nodes.includes(e)]).toEqual([false, true]);
  });

  it('leaves nothing to upload after undoing a two-node way drawn from empty map, and redo brings back both nodes', () => {
    const g = small();
    const undo = new UndoStack();
    const before = snapshot(g);
    const begin = new BeginWayAction();
    const first = g.createNode({}, 0.002, 0, begin.push);
    begin.way = g.createWay({}, [first], begin.push);
    undo.addAction(begin);
    addNode(g, undo, begin.way, 0.002, 0.001);
    undo.undo();
    expect([snapshot(g), undo.canUndo()]).toEqual([before, false]);
    undo.redo();
    expect([begin.way.deleted, begin.way.nodes.map(n => n.id), first.parents.has(begin.way), undo.canRedo()]).toEqual([false, [-1, -3], true, false]);
  });

  it('keeps an untagged node in no way when the way started from it is undone or deleted, unlike Potlatch 3', () => {
    const orphan = () => {
      const g = small();
      g.loadJSON({ elements: [{ type: 'node', id: 6, lat: 0.002, lon: 0.002, version: 1 }] } as never);
      return g;
    };
    let g = orphan();
    let undo = new UndoStack();
    const before = snapshot(g);
    let w = g.createWay({}, [g.nodes.get(6)!], undo.addAction);
    undo.undo();
    expect([w.deleted, snapshot(g)]).toEqual([true, before]);
    g = orphan();
    undo = new UndoStack();
    w = g.createWay({}, [g.nodes.get(6)!], undo.addAction);
    g.nodes.get(5)!.setLatLon(0.001, 0.0001, undo.addAction);
    w.removeCreated(undo.addAction);
    const n = g.nodes.get(6)!;
    expect([w.deleted, n.deleted, n.modified, n.parents.size]).toEqual([true, false, false, 0]);
    undo.undo();
    expect([w.deleted, w.nodes.map(x => x.id), n.parents.has(w)]).toEqual([false, [6], true]);
  });

  it('keeps an action that cannot be undone on the undo stack', () => {
    const g = small();
    const undo = new UndoStack();
    const w = g.createWay({}, [g.nodes.get(1)!], undo.addAction);
    undo.addAction(new AddNodeToWayAction(w, g.nodes.get(4)!, w.nodes, -1));
    g.relations.get(20)!.appendMember({ type: 'way', ref: w.id, role: '' }, a => a.doAction());
    undo.undo();
    expect([w.nodes.map(n => n.id), undo.canRedo()]).toEqual([[1, 4], false]);
  });
});

describe('Step 3 tag actions', () => {
  it('renames a tag key, keeping its value', () => {
    const { g } = roundTrip((g, undo) => g.ways.get(10)!.renameTag('highway', 'railway', undo.addAction));
    expect(g.ways.get(10)!.tags).toEqual({ railway: 'path' });
  });

  it('brings back a tag that a rename replaced, unlike Potlatch 3', () => {
    const { g } = roundTrip((g, undo) => {
      g.ways.get(10)!.setTag('name', 'A', undo.addAction);
      g.ways.get(10)!.renameTag('highway', 'name', undo.addAction);
    });
    expect(g.ways.get(10)!.tags).toEqual({ name: 'path' });
  });

  it('deletes a tag renamed to an empty key, and changes nothing for a missing key', () => {
    const { g } = roundTrip((g, undo) => g.ways.get(10)!.renameTag('highway', '', undo.addAction));
    expect(g.ways.get(10)!.tags).toEqual({});
    const undo = new UndoStack();
    g.ways.get(11)!.renameTag('highway', 'railway', undo.addAction);
    expect(undo.canUndo()).toBe(false);
  });

  it('shows the tags of several objects, a differing or missing value as <different>', () => {
    const g = small();
    g.ways.get(11)!.tags.highway = 'track';
    g.ways.get(11)!.tags.name = 'B';
    g.ways.get(10)!.tags.name = 'B';
    expect(new EntityCollection([g.ways.get(10)!, g.ways.get(11)!]).tags).toEqual({ highway: DIFFERENT, name: 'B' });
    g.ways.get(11)!.tags.highway = 'path';
    delete g.ways.get(11)!.tags.name;
    expect(new EntityCollection([g.ways.get(10)!, g.ways.get(11)!]).tags).toEqual({ highway: 'path', name: DIFFERENT });
  });

  it('sets and renames a tag on several objects as one undo step, and ignores <different>', () => {
    const { g, undo } = roundTrip((g, undo) => {
      const c = new EntityCollection([g.ways.get(10)!, g.ways.get(11)!]);
      c.setTag('name', 'A', undo.addAction);
      c.renameTag('highway', 'railway', undo.addAction);
      c.setTag('name', DIFFERENT, undo.addAction);
    });
    expect([g.ways.get(10)!.tags, g.ways.get(11)!.tags]).toEqual([{ name: 'A', railway: 'path' }, { name: 'A' }]);
    expect((undo as unknown as { undoActions: unknown[] }).undoActions.length).toBe(2);
  });
});

describe('Step 3 relation actions', () => {
  it('describes a relation as Potlatch 3 does, a route without ref or name by its end members', () => {
    const g = small();
    const r = g.relations.get(20)!;
    g.nodes.get(1)!.tags.name = 'Start';
    g.nodes.get(5)!.tags.local_ref = '7';
    expect(r.getDescription()).toBe('route Start-7');
    Object.assign(r.tags, { route: 'bicycle', network: 'ncn', ref: '54' });
    expect(r.getDescription()).toBe('route bicycle ncn 54');
    expect(r.getRelationType()).toBe('route');
  });

  it('describes a route by nothing where its end members have no nodes or are relations', () => {
    const g = small();
    g.loadJSON({ elements: [{ type: 'way', id: 12 }, { type: 'relation', id: 21, members: [{ type: 'way', ref: 12, role: '' }, { type: 'relation', ref: 20, role: '' }] }] } as never);
    const r = g.relations.get(21)!;
    expect(r.getRelationType()).toBe('relation');
    r.tags.type = 'route';
    expect(r.getDescription()).toBe('route');
  });

  it('replaces a member with a new role', () => {
    const { g } = roundTrip((g, undo) => g.relations.get(20)!.setMember(1, { type: 'node', ref: 5, role: 'platform' }, undo.addAction));
    expect(g.relations.get(20)!.members.map(m => m.role)).toEqual(['', 'platform']);
  });

  it('lists the relations of several objects once, with <different> roles and whether all are in each', () => {
    const g = small();
    g.ways.get(10)!.tags = {};
    const c = new EntityCollection([g.ways.get(10)!, g.nodes.get(5)!]);
    expect(c.relationMemberships).toEqual([{ relation: g.relations.get(20), role: DIFFERENT, universal: true }]);
    const d = new EntityCollection([g.ways.get(10)!, g.ways.get(11)!]);
    expect(d.relationMemberships).toEqual([{ relation: g.relations.get(20), role: '', universal: false }]);
  });

  it('sets a role, adds and removes several objects as one undo step each', () => {
    const { g, undo } = roundTrip((g, undo) => {
      const r = g.relations.get(20)!;
      const c = new EntityCollection([g.ways.get(10)!, g.ways.get(11)!]);
      c.addToRelation(r, undo.addAction);
      c.setRole(r, 'main', undo.addAction);
      c.setRole(r, DIFFERENT, undo.addAction);
      new EntityCollection([g.ways.get(10)!, g.nodes.get(5)!]).removeFromRelation(r, undo.addAction);
    });
    expect(g.relations.get(20)!.members).toEqual([{ type: 'way', ref: 11, role: 'main' }]);
    expect((undo as unknown as { undoActions: unknown[] }).undoActions.length).toBe(3);
  });

  it('leaves objects that have the role already, or are not in the relation, as they are', () => {
    const g = small();
    const undo = new UndoStack();
    const r = g.relations.get(20)!;
    new EntityCollection([g.nodes.get(5)!]).setRole(r, 'stop', undo.addAction);
    expect(undo.canUndo()).toBe(false);
    new EntityCollection([g.nodes.get(5)!, g.ways.get(11)!]).removeFromRelation(r, undo.addAction);
    expect(r.members.map(m => m.ref)).toEqual([10]);
  });

  it('deletes a relation when the objects removed from it are all its members', () => {
    const { g } = roundTrip((g, undo) => new EntityCollection([g.ways.get(10)!, g.nodes.get(5)!, g.ways.get(11)!]).removeFromRelation(g.relations.get(20)!, undo.addAction));
    expect(g.relations.get(20)!.deleted).toBe(true);
  });
});

describe('Turn restriction members (Potlatch 3 TurnRestrictionIcon.setMember)', () => {
  it('replaces the members with a role by one, in place and in one undo step, and leaves the same way in another role, unlike Potlatch 3', () => {
    const g = new Graph();
    const undo = new UndoStack();
    const way = (tags = {}) => g.createWay(tags, [g.createNode({}, 0, 0, a => a.doAction()), g.createNode({}, 0, 1, a => a.doAction())], a => a.doAction());
    const [a, b] = [way(), way()];
    const via = a.nodes[1];
    const relation = (...members: [Way | Node, string][]) =>
      g.createRelation({ type: 'restriction' }, members.map(([e, role]) => ({ type: e.type, ref: e.id, role })), action => action.doAction());
    const list = (r: Relation) => r.members.map(m => `${m.role} ${m.ref}`);
    const uTurn = relation([a, 'from'], [via, 'via'], [a, 'to']);
    const before = list(uTurn);
    uTurn.setRoleMember({ type: 'way', ref: b.id, role: 'to' }, undo.addAction);
    expect(list(uTurn)).toEqual([`from ${a.id}`, `via ${via.id}`, `to ${b.id}`]);
    expect([a.parents.has(uTurn), b.parents.has(uTurn)]).toEqual([true, true]);
    undo.undo();
    expect([list(uTurn), b.parents.has(uTurn), undo.canUndo()]).toEqual([before, false, false]);
    undo.redo();
    undo.undo();
    undo.redo();
    expect(list(uTurn)).toEqual([`from ${a.id}`, `via ${via.id}`, `to ${b.id}`]);

    const several = relation([a, 'from'], [b, 'from'], [via, 'via']);
    several.setRoleMember({ type: 'way', ref: b.id, role: 'from' }, undo.addAction);
    several.setRoleMember({ type: 'way', ref: a.id, role: 'to' }, undo.addAction);
    expect(list(several)).toEqual([`from ${b.id}`, `via ${via.id}`, `to ${a.id}`]);
    undo.undo();
    undo.undo();
    expect(list(several)).toEqual([`from ${a.id}`, `from ${b.id}`, `via ${via.id}`]);
  });

  it('describes a way by its ref, name and id', () => {
    const tags: Record<string, string>[] = [{}, { ref: '60' }, { name: 'Begin' }, { ref: '60', name: 'Begin' }];
    expect(tags.map(t => new Way(5, t).getDescription()))
      .toEqual(['way 5', '60 (way 5)', 'Begin (way 5)', '60 Begin (way 5)']);
  });
});

describe('The names of actions, shown by the Undo and Redo buttons', () => {
  it('say what was done, and to what', () => {
    const { g, undo } = { g: small(), undo: new UndoStack() };
    const names: string[] = [];
    const add: Perform = action => {
      undo.addAction(action);
      names.push(undo.lastAction!.name);
    };
    const [n1, n2, w, r] = [g.nodes.get(1)!, g.nodes.get(2)!, g.ways.get(10)!, g.relations.get(20)!];
    n1.setLatLon(0.001, 0.0005, add);
    w.setTag('surface', 'gravel', add);
    w.setTag('highway', null, add);
    w.reverseNodes(add);
    w.appendNode(g.nodes.get(4)!, add);
    w.removeNode(n2, add);
    w.removeNodeByIndex(0, add);
    add(new ReplaceNodeWithNewAction(n1, p => g.createNode({}, 0, 0, p)));
    r.removeMember(w, add);
    r.appendMember({ type: 'way', ref: 11, role: '' }, add);
    r.removeMemberByIndex(0, add);
    g.createNode({}, 0, 0, add);
    g.nodes.get(5)!.remove(add);
    w.remove(add);
    r.remove(add);
    expect(names).toEqual(['Move node 1', 'Set tag surface=gravel', 'Remove tag highway', 'Reverse way 10', 'Add node 4 to way 10', 'Remove node 2 from way 10', 'Remove node 3 from way 10',
      'Replace node 1', 'Remove way 10 from relation 20', 'Add way 11 to relation 20', 'Remove member from relation 20', 'Create node', 'Delete node 5', 'Delete way 10', 'Delete relation 20']);
  });
});

describe('The direction of a way (Potlatch 3 Way.angle and Way.clockwise)', () => {
  /** A way through lat/lon points; the first node is used again when the last point is the first. */
  const way = (...points: [number, number][]) => {
    const g = new Graph();
    const done: Perform = a => { a.doAction(); };
    const nodes = points.map(([lat, lon]) => g.createNode({}, lat, lon, done));
    if (points.length > 2 && points[0].join() === points[points.length - 1].join()) nodes[nodes.length - 1] = nodes[0];
    return g.createWay({}, nodes, done);
  };

  it('gives the angle from the first node to the last, clockwise from north', () => {
    const angles = [way([0, 0], [1, 0]), way([0, 0], [0, 1]), way([0, 0], [-1, 0]), way([0, 0], [0, -1]), way([0, 0], [0, 1], [1, 1], [0, 0])].map(w => Math.round(w.angle));
    expect(angles).toEqual([0, 90, 180, -90, 0]);
  });

  it('knows clockwise areas, at any place and with a corner that turns the other way', () => {
    const clockwise = way([60, 30], [61, 30], [61, 31], [60, 31], [60, 30]);
    expect([clockwise.clockwise, way([60, 30], [60, 31], [61, 31], [61, 30], [60, 30]).clockwise]).toEqual([true, false]);
    expect(way([-1, -1], [1, -1], [0, 0], [1, 1], [-1, 1], [-1, -1]).clockwise).toBe(true);
    clockwise.reverseNodes(a => a.doAction());
    expect(clockwise.clockwise).toBe(false);
  });
});

describe('Undo and redo in any balanced order change nothing', () => {
  /** Every order of `n` undos and `n` redos, for n = 1 to 3. */
  const sequences = (() => {
    const out: string[] = [];
    const add = (s: string, u: number, r: number) => {
      if (u === 0 && r === 0) out.push(s);
      if (u > 0) add(`${s}u`, u - 1, r);
      if (r > 0) add(`${s}r`, u, r - 1);
    };
    for (let n = 1; n <= 3; n++) add('', n, n);
    return out;
  })();
  /** The undo stack's depths. */
  const depths = (undo: UndoStack) => {
    const stacks = undo as unknown as { undoActions: unknown[]; redoActions: unknown[] };
    return [stacks.undoActions.length, stacks.redoActions.length];
  };
  /** Everything about the graph, new entities whose creation was undone included, and the undo stack's depths. */
  const state = (g: Graph, undo: UndoStack) => {
    const parents = (e: { parents: Set<{ type: string; id: number }> }) => [...e.parents].map(p => `${p.type}${p.id}`).sort();
    const tags = (t: Record<string, string>) => Object.entries(t).sort();
    return JSON.stringify({
      nodes: [...g.nodes.values()].map(n => [n.id, n.lat, n.lon, tags(n.tags), n.modified, n.deleted, parents(n)]),
      ways: [...g.ways.values()].map(w => [w.id, w.nodes.map(n => n.id), tags(w.tags), w.modified, w.deleted, parents(w)]),
      relations: [...g.relations.values()].map(r => [r.id, r.members, tags(r.tags), r.modified, r.deleted, parents(r)]),
      depths: depths(undo)
    });
  };
  /** Do `edit`, then undo `steps` times; returns whether each undo undid something. */
  const at = (edit: (g: Graph, undo: UndoStack) => void, graph: () => Graph, steps: number) => {
    const g = graph();
    const undo = new UndoStack();
    edit(g, undo);
    let ok = true;
    for (let i = 0; i < steps && ok; i++) {
      const d = depths(undo)[0];
      undo.undo();
      ok = depths(undo)[0] < d;
    }
    return { g, undo, ok };
  };
  /**
   * After `edit`, and after each undo back to the start, check that every order of up to three undos and as many
   * redos leaves the graph and the undo stack as they were. An undo or redo that changes nothing skips that order.
   */
  const check = (edit: (g: Graph, undo: UndoStack) => void, graph: () => Graph = small) => {
    let tested = 0;
    for (let steps = 0; ; steps++) {
      const ref = at(edit, graph, steps);
      if (!ref.ok) break;
      const expected = state(ref.g, ref.undo);
      for (const seq of sequences) {
        const { g, undo } = at(edit, graph, steps);
        let applicable = true;
        for (const step of seq) {
          const [u, r] = depths(undo);
          if (step === 'u') undo.undo();
          else undo.redo();
          const [u2, r2] = depths(undo);
          if (u2 === u && r2 === r) {
            applicable = false;
            break;
          }
        }
        if (!applicable) continue;
        expect(`${steps}:${seq} ${state(g, undo)}`).toBe(`${steps}:${seq} ${expected}`);
        tested++;
      }
      if (!ref.undo.canUndo()) break;
    }
    expect(tested).toBeGreaterThan(0);
  };
  /** Add a new node to the end of `way`, as a click on empty map does while drawing. */
  const addNode = (g: Graph, undo: UndoStack, way: Way, lat: number, lon: number) => {
    const action = new CompositeUndoableAction('Add node');
    way.appendNode(g.createNode({}, lat, lon, action.push), action.push);
    undo.addAction(action);
  };
  /** Begin a way on empty map, as the first click does. */
  const beginWay = (g: Graph, undo: UndoStack, lat: number, lon: number) => {
    const begin = new BeginWayAction();
    begin.way = g.createWay({}, [g.createNode({}, lat, lon, begin.push)], begin.push);
    undo.addAction(begin);
    return begin.way;
  };
  const createNode = (g: Graph) => (t: Record<string, string>, la: number, lo: number, p: Perform) => g.createNode(t, la, lo, p);
  const createWay = (g: Graph) => (t: Record<string, string>, n: Node[], p: Perform) => g.createWay(t, n, p);

  it('for moves, tags and way nodes', () => {
    check((g, undo) => {
      g.nodes.get(2)!.setLatLon(0.0005, 0.001, undo.addAction);
      g.nodes.get(2)!.setLatLon(0.0006, 0.001, undo.addAction);
      g.ways.get(10)!.setTag('name', 'A', undo.addAction);
      g.ways.get(10)!.setTag('highway', null, undo.addAction);
      g.ways.get(10)!.insertNode(1, g.nodes.get(4)!, undo.addAction);
      g.ways.get(11)!.appendNode(g.nodes.get(1)!, undo.addAction);
      g.ways.get(10)!.removeNodeByIndex(0, undo.addAction);
    });
  });

  it('for deletions of nodes, ways, relations and members', () => {
    check((g, undo) => {
      g.ways.get(11)!.removeNode(g.nodes.get(4)!, undo.addAction);
      g.ways.get(11)!.removeNode(g.nodes.get(3)!, undo.addAction);
      g.nodes.get(2)!.remove(undo.addAction);
      g.relations.get(20)!.removeMember(g.nodes.get(5)!, undo.addAction);
      g.ways.get(10)!.remove(undo.addAction);
    });
    check((g, undo) => g.relations.get(20)!.remove(undo.addAction));
    check((g, undo) => {
      for (const act of ['reverse', 'delete']) {
        const several = new CompositeUndoableAction(act);
        for (const id of [10, 11]) {
          if (act === 'reverse') g.ways.get(id)!.reverseNodes(several.push);
          else g.ways.get(id)!.remove(several.push);
        }
        undo.addAction(several);
      }
    });
  });

  it('for shapes that move, add and delete nodes', () => {
    const shape = () => {
      const g = small();
      g.loadJSON({ elements: [
        { type: 'node', id: 6, lat: 0.003, lon: 0, version: 1 },
        { type: 'node', id: 7, lat: 0.003, lon: 0.0011, version: 1 },
        { type: 'node', id: 8, lat: 0.004, lon: 0.001, version: 1 },
        { type: 'node', id: 9, lat: 0.0041, lon: 0, version: 1 },
        { type: 'way', id: 12, version: 1, nodes: [6, 7, 8, 9, 6] },
        { type: 'node', id: 13, lat: 0.0001, lon: 0.001, version: 1 },
        { type: 'way', id: 14, version: 1, nodes: [1, 13, 2] }
      ] } as never);
      return g;
    };
    check((g, undo) => {
      const area = g.ways.get(12)!;
      quadrilateralise(area, undo.addAction);
      circularise(area, (tags, lat, lon, p) => g.createNode(tags, lat, lon, p), undo.addAction);
      simplify(area, () => true, 0.0002, undo.addAction);
      straighten(g.ways.get(14)!, () => true, undo.addAction);
    }, shape);
  });

  it('for a multipolygon made of areas, with a hole added later', () => {
    const areas = () => {
      const g = small();
      const ring = (id: number, r: number, lon: number) => [
        ...[[-r, -r], [r, -r], [r, r], [-r, r]].map(([x, y], i) => ({ type: 'node', id: id + i, lat: 0.01 + y * 1e-4, lon: lon + x * 1e-4, version: 1 })),
        { type: 'way', id, version: 1, nodes: [id, id + 1, id + 2, id + 3, id], tags: { building: `${id}` } }
      ];
      g.loadJSON({ elements: [...ring(100, 10, 0), ...ring(200, 2, 0.0005), ...ring(300, 2, -0.0005)] } as never);
      return g;
    };
    check((g, undo) => {
      const c = controllerOf(g, undo);
      const make = (...ids: number[]) => {
        c.select(ids.map(id => g.ways.get(id)!));
        c.mergeWays();
      };
      make(200, 100);
      make(100, 300);
    }, areas);
  });

  it('for a rectangle that takes the tags of a POI, and a way parallel to it', () => {
    const poi = () => {
      const g = small();
      g.loadJSON({ elements: [{ type: 'node', id: 6, lat: 0.003, lon: 0, version: 1, tags: { building: 'yes', name: 'A' } }] } as never);
      return g;
    };
    check((g, undo) => {
      const c = controllerOf(g, undo);
      const mouse = (type: 'down' | 'move' | 'up', x: number, y: number, shiftKey = false) => c.mouseEvent({ type, x, y, lat: -y * 1e-5, lon: x * 1e-5, shiftKey, ctrlKey: false, altKey: false }, null);
      c.select([g.nodes.get(6)!]);
      mouse('down', 100, -400, true);
      mouse('move', 100, -380);
      mouse('up', 100, -380);
      c.parallelWay();
      mouse('move', 150, -350);
      mouse('up', 150, -350);
    }, poi);
  });

  it('for drawing ways from empty map and from existing nodes', () => {
    check((g, undo) => {
      const w = beginWay(g, undo, 0.002, 0);
      addNode(g, undo, w, 0.002, 0.001);
      addNode(g, undo, w, 0.003, 0.001);
    });
    check((g, undo) => {
      const w = g.createWay({}, [g.nodes.get(2)!], undo.addAction);
      addNode(g, undo, w, 0.0005, 0.001);
      g.ways.get(10)!.remove(undo.addAction);
    });
    check((g, undo) => {
      const w = g.createWay({}, [g.nodes.get(1)!], undo.addAction);
      undo.addAction(new AddNodeToWayAction(w, g.nodes.get(4)!, w.nodes, -1));
      g.relations.get(20)!.appendMember({ type: 'way', ref: w.id, role: '' }, undo.addAction);
    });
    check((g, undo) => {
      const w = g.createWay({}, [g.nodes.get(5)!], undo.addAction);
      g.nodes.get(1)!.setLatLon(0.0001, 0, undo.addAction);
      w.removeCreated(undo.addAction);
    });
  });

  it('for split, merge, join, unjoin, replace, reverse and POIs', () => {
    check((g, undo) => {
      const split = new SplitWayAction(g.ways.get(10)!, 1, createWay(g));
      undo.addAction(split);
      undo.addAction(new MergeWaysAction(g.ways.get(11)!, split.newWay!, 0, 1));
      undo.addAction(new JoinNodeAction(g.nodes.get(5)!, [g.ways.get(10)!]));
      undo.addAction(new UnjoinNodeAction(g.nodes.get(2)!, g.ways.get(10)!, createNode(g)));
      undo.addAction(new ReplaceNodeWithNewAction(g.nodes.get(1)!, p => g.createNode({}, 0.0001, 0, p)));
      undo.addAction(new MergeNodesAction(g.nodes.get(3)!, g.nodes.get(4)!, [g.ways.get(11)!]));
      g.ways.get(11)!.reverseNodes(undo.addAction);
      undo.addAction(new MoveWayAction(g.ways.get(11)!, 0.001, 0, new Set()));
      undo.addAction(new CreatePOIAction(p => g.createNode({}, 0.002, 0.002, p)));
    });
  });

  it('for tag edits on one object and on several', () => {
    check((g, undo) => {
      const w = g.ways.get(10)!;
      w.setTag('name', 'A', undo.addAction);
      w.renameTag('highway', 'name', undo.addAction);
      const c = new EntityCollection([w, g.ways.get(11)!]);
      c.setTag('ref', '1', undo.addAction);
      c.renameTag('ref', 'name', undo.addAction);
      w.renameTag('name', '', undo.addAction);
    });
  });

  it('for relation membership edits on one object and on several', () => {
    check((g, undo) => {
      const r = g.relations.get(20)!;
      r.setMember(0, { type: 'way', ref: 10, role: 'main' }, undo.addAction);
      const c = new EntityCollection([g.ways.get(10)!, g.ways.get(11)!]);
      c.addToRelation(r, undo.addAction);
      c.setRole(r, 'alt', undo.addAction);
      c.removeFromRelation(r, undo.addAction);
      new EntityCollection([g.nodes.get(5)!]).removeFromRelation(r, undo.addAction);
    });
  });

  it('for edits merged into a change of nothing', () => {
    check((g, undo) => {
      const w = g.ways.get(10)!;
      w.setTag('note', 'x', undo.addAction);
      w.setTag('note', null, undo.addAction);
      const n = g.nodes.get(2)!;
      const { lat, lon } = n;
      n.setLatLon(lat + 0.001, lon, undo.addAction);
      n.setLatLon(lat, lon, undo.addAction);
    });
  });

  it('for a mixed edit of drawing, splitting, merging and deleting', () => {
    check((g, undo) => {
      const a = beginWay(g, undo, 0.002, 0);
      addNode(g, undo, a, 0.002, 0.002);
      undo.addAction(new JoinNodeAction(a.nodes[1], [g.ways.get(11)!]));
      const b = g.createWay({}, [g.nodes.get(2)!], undo.addAction);
      addNode(g, undo, b, 0.0005, 0.001);
      undo.addAction(new SplitWayAction(g.ways.get(10)!, 1, createWay(g)));
      g.nodes.get(2)!.setLatLon(0.0001, 0.001, undo.addAction);
      undo.addAction(new UnjoinNodeAction(g.nodes.get(2)!, b, createNode(g)));
      g.ways.get(11)!.remove(undo.addAction);
      g.relations.get(20)!.remove(undo.addAction);
    });
  });

  it('for splitting a Dead Sea outer way and deleting a Jerusalem way in 17 relations', () => {
    const load = (name: string) => () => {
      const g = new Graph();
      g.loadJSON(fixture(name));
      return g;
    };
    const deadsea = load('deadsea-relation-9351124');
    const outer = deadsea().relations.get(9351124)!.findMembersByRole('outer')[0].id;
    check((g, undo) => undo.addAction(new SplitWayAction(g.ways.get(outer)!, 100, createWay(g))), deadsea);
    check((g, undo) => g.ways.get(1455273971)!.remove(undo.addAction), load('jerusalem'));
  });

  it('returning a way, a point and a relation to the server version, with nodes that were not loaded', () => {
    check((g, undo) => {
      const way = g.ways.get(10)!;
      addNode(g, undo, way, 0, 0.003);
      way.setTag('highway', 'track', undo.addAction);
      way.nodes[1].setLatLon(1, 1, undo.addAction);
      g.nodes.get(5)!.remove(undo.addAction);
      undo.addAction(new RevertAction(g, [
        { type: 'node', id: 1, lat: 0, lon: 0, version: 1 },
        { type: 'node', id: 2, lat: 0, lon: 0.001, version: 2 },
        { type: 'node', id: 9, lat: 0, lon: 0.005, version: 1 },
        { type: 'way', id: 10, version: 4, nodes: [9, 2, 1], tags: { highway: 'path' } },
        { type: 'node', id: 5, lat: 0.001, lon: 0, version: 2, tags: { amenity: 'cafe' } },
        { type: 'relation', id: 20, version: 1, tags: { type: 'route' }, members: [{ type: 'way', ref: 10, role: '' }, { type: 'node', ref: 5, role: 'stop' }] }
      ]));
      way.setTag('name', 'x', undo.addAction);
      way.removeNodeByIndex(0, undo.addAction);
    });
  });
});
