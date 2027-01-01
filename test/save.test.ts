import { afterEach, describe, expect, it, vi } from 'vitest';
import { UndoStack } from '../src/osm/actions';
import { ApiError, SERVERS } from '../src/osm/api';
import { Graph } from '../src/osm/model';
import { changesetTags, classifyError, Uploader } from '../src/osm/save';

/** Five nodes, two ways and a route, loaded from the server. */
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

/** An uploader for `g` with changeset 7 open. */
function uploader(g: Graph): Uploader {
  const up = new Uploader(SERVERS[0], g);
  up.changeset = { id: 7, tags: {}, box: null };
  return up;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Saving (Potlatch 3 XMLConnection)', () => {
  it('has nothing to save until something changes', () => {
    const g = small();
    const up = uploader(g);
    expect(up.hasChanges()).toBe(false);
    g.ways.get(11)!.setTag('name', 'A', new UndoStack().addAction);
    expect(up.hasChanges()).toBe(true);
  });

  it('finds nodes at the same place, of which at least one or its way is new or changed, and gives the oldest', () => {
    const g = small();
    const undo = new UndoStack();
    g.loadJSON({ elements: [{ type: 'node', id: 6, lat: 0, lon: 0.001, version: 1 }, { type: 'node', id: 7, lat: 0, lon: 0.001, version: 1 }] });
    const up = uploader(g);
    const found = () => up.problems().map(p => [p.kind, p.entity.id, p.nodes.map(n => n.id)]);
    expect(found()).toEqual([]);
    g.ways.get(10)!.setTag('name', 'A', undo.addAction);
    expect(found()).toEqual([['sameplace', 2, [2, 6, 7]]]);
    undo.undo();
    g.nodes.get(7)!.remove(undo.addAction);
    expect(found()).toEqual([]);
    const poi = g.createNode({ amenity: 'bench' }, 0.001, 0, undo.addAction);
    const other = g.createNode({}, 0.5, 0.5, undo.addAction);
    const last = g.createNode({}, 0.5, 0.5, undo.addAction);
    expect(found()).toEqual([['sameplace', 5, [5, poi.id]], ['sameplace', other.id, [other.id, last.id]]]);
    poi.setLatLon(0.001, 0.0001, undo.addAction);
    last.remove(undo.addAction);
    expect(found()).toEqual([]);
    g.loadJSON({ elements: [{ type: 'node', id: 8, lat: 0.5, lon: 0.5, version: 1 }] });
    expect(found()).toEqual([['sameplace', 8, [other.id, 8]]]);
  });

  it('finds new and changed ways with fewer than two different nodes or more than 2,000', () => {
    const g = small();
    const undo = new UndoStack();
    g.loadJSON({ elements: [{ type: 'way', id: 12, nodes: [1] }] });
    const up = uploader(g);
    expect(up.problems()).toEqual([]);
    const n = g.nodes.get(1)!;
    const short = g.createWay({}, [n, n], undo.addAction);
    const nodes = Array.from({ length: 2001 }, (_, i) => g.createNode({}, 1, i / 1000, undo.addAction));
    const full = g.createWay({}, nodes.slice(1), undo.addAction);
    const long = g.createWay({}, nodes, undo.addAction);
    expect(full.nodes).toHaveLength(2000);
    expect(up.problems().map(p => [p.kind, p.entity.id, p.nodes.length])).toEqual([['fewnodes', short.id, 2], ['manynodes', long.id, 2001]]);
  });

  it('writes created, modified and deleted objects in the order the server needs, without discarded tags', () => {
    const g = small();
    const undo = new UndoStack();
    const n = g.createNode({ shop: 'bakery', created_by: 'x' }, 0.0005, 0.0005, undo.addAction);
    const w = g.createWay({}, [g.nodes.get(4)!, n], undo.addAction);
    g.relations.get(20)!.appendMember({ type: 'way', ref: w.id, role: 'a&"b' }, undo.addAction);
    g.nodes.get(5)!.remove(undo.addAction);
    const gone = g.createNode({}, 1, 1, undo.addAction);
    gone.remove(undo.addAction);
    expect(uploader(g).osmChange()).toBe('<osmChange version="0.6">'
      + `<create><node id="${n.id}" version="0" changeset="7" lat="0.0005" lon="0.0005"><tag k="shop" v="bakery"/></node>`
      + `<way id="${w.id}" version="0" changeset="7"><nd ref="4"/><nd ref="${n.id}"/></way></create>`
      + '<modify><relation id="20" version="1" changeset="7"><tag k="type" v="route"/><member type="way" ref="10" role=""/>'
      + `<member type="way" ref="${w.id}" role="a&#38;&#34;b"/></relation></modify>`
      + '<delete><node id="5" version="2" changeset="7"/></delete></osmChange>');
  });

  it('renumbers what was created, drops what was deleted and marks the rest saved from the diffResult', () => {
    const g = small();
    const undo = new UndoStack();
    const n = g.createNode({ created_by: 'x' }, 0.0005, 0.0005, undo.addAction);
    g.relations.get(20)!.appendMember({ type: 'node', ref: n.id, role: '' }, undo.addAction);
    g.nodes.get(5)!.remove(undo.addAction);
    const up = uploader(g);
    up.applyDiff(`<diffResult><node old_id="${n.id}" new_id="900" new_version="1"/><relation old_id="20" new_id="20" new_version="2"/><node old_id="5"/></diffResult>`);
    expect(g.nodes.get(900)).toBe(n);
    expect(g.nodes.has(-1)).toBe(false);
    expect(n.tags).toEqual({});
    expect(g.relations.get(20)!.members.map(m => m.ref)).toEqual([10, 900]);
    expect(g.relations.get(20)!.version).toBe(2);
    expect(g.nodes.has(5)).toBe(false);
    expect(up.hasChanges()).toBe(false);
  });

  it('offers a new changeset when an edit is more than 300 km from what was saved in the open one', () => {
    const g = small();
    const up = uploader(g);
    up.osmChange();
    expect(up.isAfar()).toBe(false);
    g.ways.get(10)!.setTag('name', 'A', new UndoStack().addAction);
    up.osmChange();
    g.createNode({}, 0, 2.6, new UndoStack().addAction);
    expect(up.isAfar()).toBe(false);
    g.createNode({}, 0, 2.8, new UndoStack().addAction);
    expect(up.isAfar()).toBe(true);
  });

  it('takes a new way without nodes as near', () => {
    const g = small();
    const up = uploader(g);
    g.ways.get(10)!.setTag('name', 'A', new UndoStack().addAction);
    up.osmChange();
    g.createWay({}, [], new UndoStack().addAction);
    expect(up.isAfar()).toBe(false);
  });

  it('ignores an object it does not know in the diffResult', () => {
    const g = small();
    uploader(g).applyDiff('<diffResult><node old_id="99" new_id="99" new_version="2"/><node old_id="1" new_id="1" new_version="2"/></diffResult>');
    expect([g.nodes.has(99), g.nodes.get(1)!.version]).toEqual([false, 2]);
  });

  it('fails when the server answers a new changeset with no number, and closes nothing without an open changeset', async () => {
    const fetched = vi.fn(async () => new Response('Try later'));
    vi.stubGlobal('fetch', fetched);
    const up = new Uploader(SERVERS[0], small());
    await up.closeChangeset('tok');
    expect(fetched).not.toHaveBeenCalled();
    await expect(up.createChangeset('tok', {})).rejects.toThrow('Try later');
    expect(up.changeset).toBeNull();
  });

  it('adds Potlatch 4 and its version to the changeset tags', () => {
    expect(changesetTags()).toEqual({ created_by: 'Potlatch 4', version: expect.stringMatching(/^\d+\.\d+\.\d+$/) });
  });

  it('replaces an object with the server version before retrying', () => {
    const g = small();
    const undo = new UndoStack();
    const w = g.ways.get(10)!;
    w.removeNodeByIndex(2, undo.addAction);
    w.setTag('highway', 'track', undo.addAction);
    g.revertJSON(w, { elements: [
      { type: 'way', id: 10, version: 4, nodes: [1, 2, 6], tags: { highway: 'footway' } },
      { type: 'node', id: 6, lat: 0, lon: 0.003, version: 1 }
    ] } as never);
    expect(w.nodes.map(n => n.id)).toEqual([1, 2, 6]);
    expect(w.tags).toEqual({ highway: 'footway' });
    expect([w.version, w.modified]).toEqual([4, false]);
    expect(g.nodes.get(6)!.parents.has(w)).toBe(true);
    expect(g.nodes.get(3)!.parents.has(w)).toBe(false);
  });

  it('replaces a node and a relation with the server versions', () => {
    const g = small();
    const undo = new UndoStack();
    const n = g.nodes.get(5)!;
    const r = g.relations.get(20)!;
    n.setLatLon(0.002, 0.002, undo.addAction);
    r.removeMemberByIndex(0, undo.addAction);
    g.revertJSON(n, { elements: [{ type: 'node', id: 5, lat: 0.003, lon: 0.001, version: 3 }] } as never);
    g.revertJSON(r, { elements: [{ type: 'relation', id: 20, version: 2, tags: { type: 'route', name: 'R' }, members: [{ type: 'way', ref: 11, role: '' }] }] } as never);
    expect([n.lat, n.lon, n.version, n.modified, n.tags]).toEqual([0.003, 0.001, 3, false, {}]);
    expect([r.members, r.version, r.tags.name]).toEqual([[{ type: 'way', ref: 11, role: '' }], 2, 'R']);
    expect([g.ways.get(11)!.parents.has(r), g.ways.get(10)!.parents.has(r), n.parents.has(r)]).toEqual([true, false, false]);
  });
});

describe('Upload errors (Potlatch 3 XMLConnection.diffUploadAPIError)', () => {
  const kind = (status: number, message: string, g = small()) => {
    const e = classifyError(new ApiError(status, message), g);
    return `${e.kind}${e.entity ? ` ${e.entity.type} ${e.entity.id}` : ''}`;
  };

  it('finds the object each kind of error is about, in the messages of cgimap, which answers uploads', () => {
    expect(kind(409, 'Version mismatch: Provided 2, server had: 3 of Way 10')).toBe('conflict way 10');
    expect(kind(409, 'The changeset 7 was closed at 2026-12-24 10:00:00 UTC')).toBe('changeset');
    expect(kind(409, 'Changeset mismatch: Provided 8 but only 7 is allowed')).toBe('changeset');
    expect(kind(410, 'The node with the id 5 has already been deleted')).toBe('deleted node 5');
    expect(kind(412, 'Precondition failed: Node 3 is still used by ways 11.')).toBe('inuse node 3');
    expect(kind(412, 'Precondition failed: Node 5 is still used by relations 20.')).toBe('inuse node 5');
    expect(kind(412, 'Precondition failed: The relation 20 is used in relations 30.')).toBe('inuse relation 20');
    expect(kind(412, 'Precondition failed: Way 11 is still used by relations 20.')).toBe('inuse way 11');
    expect(kind(412, 'Precondition failed: Way 10 requires the nodes with id in 99, which either do not exist, or are not visible.')).toBe('entity way 10');
    expect(kind(412, 'Precondition failed: Relation 20 requires the ways with id in 98, which either do not exist, or are not visible.')).toBe('entity relation 20');
    expect(kind(412, 'Cannot update way 10: data is invalid.')).toBe('entity way 10');
    expect(kind(412, 'Relation with id 20 cannot be saved due to node with id 99')).toBe('entity relation 20');
    expect(kind(412, 'Something new')).toBe('bug');
    expect(kind(400, 'Element way/10 has duplicate tags with key name')).toBe('entity way 10');
    expect(kind(400, 'Way 11 has duplicate tags with key name at line 1, column 120')).toBe('entity way 11');
    expect(kind(400, 'You tried to add 2001 nodes to way 10, however only 2000 are allowed')).toBe('entity way 10');
    expect(kind(400, 'You tried to add 32001 members to relation 20, however only 32000 are allowed')).toBe('entity relation 20');
    expect(kind(400, 'Something new')).toBe('bug');
    expect(kind(404, 'Not found')).toBe('bug');
    expect(kind(500, 'Internal error')).toBe('server');
  });

  it('finds new objects by their negative ids', () => {
    const g = small();
    const undo = new UndoStack();
    const way = g.createWay({}, [g.nodes.get(1)!, g.nodes.get(4)!], undo.addAction);
    expect(kind(412, `Precondition failed: Way ${way.id} requires the nodes with id in 99, which either do not exist, or are not visible.`, g)).toBe(`entity way ${way.id}`);
    expect(kind(400, `Way ${way.id} has duplicate tags with key name at line 1, column 120`, g)).toBe(`entity way ${way.id}`);
  });

  it('treats a conflict or a deletion whose message it does not know as a server error', () => {
    expect(kind(409, 'Something new')).toBe('server');
    expect(kind(410, 'Gone')).toBe('server');
  });

  it('treats an error about an object that is not loaded as unexpected', () => {
    expect(kind(409, 'Version mismatch: Provided 2, server had: 3 of Way 99')).toBe('bug');
  });
});
