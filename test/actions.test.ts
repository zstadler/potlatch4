import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CompositeUndoableAction, UndoStack } from '../src/osm/actions';
import { Graph, type Way } from '../src/osm/model';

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

describe('Edits and downloads', () => {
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
