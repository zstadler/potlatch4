import { describe, expect, it } from 'vitest';
import { UndoStack } from '../src/osm/actions';
import { Graph, type JsonElement } from '../src/osm/model';
import { RevertAction } from '../src/osm/revert';

/** Way 10 (1-2) with a tag, and POI 5. */
const SERVER: JsonElement[] = [
  { type: 'node', id: 1, lat: 0, lon: 0, version: 1 },
  { type: 'node', id: 2, lat: 0, lon: 0.001, version: 1 },
  { type: 'node', id: 5, lat: 0.001, lon: 0, version: 2, tags: { amenity: 'cafe' } },
  { type: 'way', id: 10, version: 3, nodes: [1, 2], tags: { highway: 'path' } }
];

/** The server's data in a graph, with an undo stack. */
function setup() {
  const g = new Graph();
  g.loadJSON({ elements: structuredClone(SERVER) });
  return { g, undo: new UndoStack(), way: g.ways.get(10)! };
}

describe('Returning objects to the server version (Potlatch 3 revertSelection)', () => {
  it('restores tags, nodes and positions as one undo step, and deletes new nodes without tags', () => {
    const { g, undo, way } = setup();
    const plain = g.createNode({}, 1, 1, undo.addAction);
    const tagged = g.createNode({ barrier: 'gate' }, 2, 2, undo.addAction);
    way.appendNode(plain, undo.addAction);
    way.appendNode(tagged, undo.addAction);
    way.setTag('highway', 'track', undo.addAction);
    g.nodes.get(1)!.setLatLon(5, 5, undo.addAction);
    undo.addAction(new RevertAction(g, SERVER.filter(e => e.id !== 5)));
    expect([way.nodes.map(n => n.id), way.tags, way.modified, g.nodes.get(1)!.lat, g.nodes.get(1)!.modified]).toEqual([[1, 2], { highway: 'path' }, false, 0, false]);
    expect([plain.deleted, tagged.deleted, tagged.parents.size]).toEqual([true, false, 0]);
    expect(undo.keeps()).toContain(way);
    undo.undo();
    expect([way.nodes, way.tags, way.modified, g.nodes.get(1)!.lat, plain.deleted]).toEqual([[g.nodes.get(1), g.nodes.get(2), plain, tagged], { highway: 'track' }, true, 5, false]);
  });

  it('keeps nodes that are in OSM, new nodes that are also in another way or a relation, and new nodes outside the reverted ways', () => {
    const { g, undo, way } = setup();
    g.loadJSON({ elements: [{ type: 'node', id: 6, lat: 1, lon: 0, version: 1 }] });
    const old = g.nodes.get(6)!;
    const [shared, member, only, elsewhere, alone] = [1, 2, 3, 4, 5].map(i => g.createNode({}, i, i, undo.addAction));
    for (const n of [shared, member, only, old]) way.appendNode(n, undo.addAction);
    const other = g.createWay({}, [shared, elsewhere], undo.addAction);
    g.createRelation({ type: 'site' }, [{ type: 'node', ref: member.id, role: '' }], undo.addAction);
    undo.addAction(new RevertAction(g, SERVER));
    expect([shared, member, only, elsewhere, alone, old].map(n => n.deleted)).toEqual([false, false, true, false, false, false]);
    expect([way.nodes.length, other.nodes]).toEqual([2, [shared, elsewhere]]);
    undo.undo();
    expect([way.nodes.slice(2), only.deleted]).toEqual([[shared, member, only, old], false]);
  });

  it('restores the tags, members and roles of a relation, but not its members themselves, and a way does not restore its relations', () => {
    const { g, undo, way } = setup();
    const server: JsonElement = { type: 'relation', id: 20, version: 1, tags: { type: 'route' }, members: [{ type: 'way', ref: 10, role: 'main' }, { type: 'node', ref: 5, role: 'stop' }] };
    g.loadJSON({ elements: [structuredClone(server)] });
    const relation = g.relations.get(20)!;
    const poi = g.nodes.get(5)!;
    relation.setTag('name', 'x', undo.addAction);
    relation.removeMember(way, undo.addAction);
    way.setTag('highway', 'track', undo.addAction);
    undo.addAction(new RevertAction(g, SERVER.filter(e => e.id !== 5)));
    expect([relation.modified, relation.members.length, way.parents.has(relation)]).toEqual([true, 1, false]);
    undo.undo();
    undo.addAction(new RevertAction(g, [server]));
    expect([relation.tags, relation.members, relation.modified]).toEqual([server.tags, server.members, false]);
    expect([way.parents.has(relation), poi.parents.has(relation), way.tags.highway, way.modified]).toEqual([true, true, 'track', true]);
    undo.undo();
    expect([relation.tags.name, relation.members.length, way.parents.has(relation)]).toEqual(['x', 1, false]);
  });

  it('takes the version of the server, for the next save', () => {
    const { g, undo, way } = setup();
    way.setTag('name', 'x', undo.addAction);
    undo.addAction(new RevertAction(g, [{ type: 'node', id: 1, lat: 0, lon: 0, version: 1 }, { type: 'way', id: 10, version: 4, nodes: [1] }]));
    expect([way.version, way.tags, way.nodes.length]).toEqual([4, {}, 1]);
    undo.undo();
    expect([way.version, way.tags.name]).toEqual([3, 'x']);
  });

  it('uses its own copy of a node again on redo, also in ways and relations that were downloaded after the undo', () => {
    const { g, undo, way } = setup();
    undo.addAction(new RevertAction(g, [...SERVER.slice(0, 2), { type: 'node', id: 9, lat: 3, lon: 3, version: 1 }, { type: 'way', id: 10, version: 4, nodes: [1, 9] }]));
    const node = g.nodes.get(9)!;
    undo.undo();
    expect(g.nodes.has(9)).toBe(false);
    g.loadJSON({ elements: [
      { type: 'node', id: 9, lat: 3, lon: 3, version: 1 }, { type: 'way', id: 11, version: 1, nodes: [2, 9] },
      { type: 'relation', id: 20, version: 1, members: [{ type: 'node', ref: 9, role: '' }] }
    ] });
    undo.redo();
    const other = g.ways.get(11)!;
    expect([g.nodes.get(9), way.nodes[1], other.nodes[1]].every(n => n === node)).toBe(true);
    expect(node.parents).toEqual(new Set([way, other, g.relations.get(20)]));
    undo.undo();
    expect([g.nodes.get(9) === node, node.parents.has(way)]).toEqual([true, false]);
  });

  it('loads an object that was dropped from memory during the download', () => {
    const { g, undo } = setup();
    g.ways.delete(10);
    undo.addAction(new RevertAction(g, SERVER));
    expect(g.ways.get(10)!.nodes.length).toBe(2);
    undo.undo();
    undo.redo();
    expect(g.ways.get(10)!.nodes.length).toBe(2);
  });
});
