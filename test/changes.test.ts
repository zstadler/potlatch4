import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApplyChangesAction, download, findProblems, readChanges, realChanges } from '../src/layers/changes';
import { readRoot } from '../src/layers/formats';
import { UndoStack } from '../src/osm/actions';
import { SERVERS } from '../src/osm/api';
import { Graph, type Entity, type JsonElement } from '../src/osm/model';
import { Uploader } from '../src/osm/save';

/** What is on the server: way 10 (1-2-3) and way 11 (3-4) in relation 20, POI 5, the deleted node 6 and way 12, which only the server has. */
const SERVER: JsonElement[] = [
  ...[1, 2, 3, 4].map(id => ({ type: 'node' as const, id, lat: id, lon: id, version: 1 })),
  { type: 'node', id: 5, lat: 5, lon: 5, version: 2, tags: { amenity: 'cafe', name: 'A' } },
  { type: 'node', id: 6, version: 3, visible: false },
  { type: 'node', id: 7, lat: 7, lon: 7, version: 1 },
  { type: 'way', id: 10, version: 4, nodes: [1, 2, 3], tags: { highway: 'path' } },
  { type: 'way', id: 11, version: 1, nodes: [3, 4] },
  { type: 'way', id: 12, version: 1, nodes: [4, 7] },
  { type: 'relation', id: 20, version: 2, tags: { type: 'route' }, members: [{ type: 'way', ref: 10, role: '' }, { type: 'way', ref: 11, role: 'x' }] },
  { type: 'relation', id: 21, version: 1, members: [{ type: 'relation', ref: 20, role: '' }] }
];
let requests: string[] = [];

/** Answer as the server does: 404 if any object was never there, and else also deleted objects. */
function answer(url: string): Response {
  const path = url.replace('https://osm.test/', '');
  requests.push(path);
  const json = (elements: JsonElement[]) => new Response(JSON.stringify({ elements }));
  const users = /^(\w+)\/(\d+)\/(way|relation)s\.json$/.exec(path);
  if (users) {
    const [, type, id, kind] = users;
    return json(SERVER.filter(e => e.type === kind && (type === 'node' && e.nodes?.includes(Number(id)) || e.members?.some(m => m.type === type && m.ref === Number(id)))));
  }
  const [, type, ids] = /^(\w+)s\.json\?\w+=(.*)$/.exec(path)!;
  const found = ids.split(',').map(id => SERVER.find(e => e.type === type && e.id === Number(id)));
  if (type === 'relation' && ids.includes('500')) return new Response('down', { status: 500 });
  return found.some(e => !e) ? new Response('', { status: 404 }) : json(found as JsonElement[]);
}

beforeEach(() => {
  requests = [];
  vi.stubGlobal('fetch', async (url: string) => answer(url));
});
afterEach(() => vi.unstubAllGlobals());

/** The changes in files with these texts. */
async function changesOf(...files: string[]) {
  return readChanges(await Promise.all(files.map(text => {
    const bytes = new TextEncoder().encode(text);
    return readRoot({ size: bytes.length, read: async () => bytes });
  })));
}

/** An editing session with some of the server's data loaded. */
function session(ids = [1, 2, 3, 4, 5, 10, 11, 20]) {
  const graph = new Graph();
  graph.loadJSON({ elements: structuredClone(SERVER.filter(e => ids.includes(e.id))) });
  return { graph, undo: new UndoStack() };
}

/** What the graph holds, apart from new objects whose creation was undone. */
function contents(graph: Graph) {
  const all: Entity[] = [...graph.nodes.values(), ...graph.ways.values(), ...graph.relations.values()];
  return all.filter(e => e.id > 0 || !e.deleted).map(e => ({
    what: `${e.type}${e.id}`, version: e.version, tags: { ...e.tags }, modified: e.modified, deleted: e.deleted,
    at: 'lat' in e ? [e.lat, (e as unknown as { lon: number }).lon] : null,
    list: 'nodes' in e ? (e.nodes as { id: number }[]).map(n => n.id) : 'members' in e ? structuredClone(e.members) : null,
    parents: [...e.parents].map(p => `${p.type}${p.id}`).sort()
  }));
}

/** The problems with applying a file, as text. */
async function problems(text: string, graph = session().graph) {
  const changes = await changesOf(text);
  return findProblems(changes, await download(changes, 'https://osm.test/', () => {}), graph).map(p => `${p.element.type} ${p.element.id} ${p.reason}`);
}

describe('Changes in OSM files', () => {
  /** Changes as action, object and version. */
  const list = async (...files: string[]) => (await changesOf(...files)).map(c => [c.action, c.element.type, c.element.id, c.element.version]);

  it('are the blocks of an osmChange, and the actions and new objects of a JOSM file', async () => {
    expect(await list('<osmChange><create><node id="-1" lat="1" lon="1"/></create><modify><way id="10" version="4"/></modify><delete><relation id="20" version="2"/></delete><other><node id="3"/></other></osmChange>'))
      .toEqual([['create', 'node', -1, undefined], ['modify', 'way', 10, 4], ['delete', 'relation', 20, 2]]);
    expect(await list('<osm><bounds/><node id="-1" action="modify" lat="1" lon="1"/><node id="-2" lat="1" lon="1"/><node id="-3" action="delete"/><node id="1" version="1"/><node id="2" version="1" action="modify"/><way id="10" version="4" action="delete"/></osm>'))
      .toEqual([['create', 'node', -1, undefined], ['create', 'node', -2, undefined], ['modify', 'node', 2, 1], ['delete', 'way', 10, 4]]);
    expect(await list('<gpx><wpt lat="1" lon="1"/></gpx>', '<osm><node id="1" version="1" lat="1" lon="1"/></osm>')).toEqual([]);
  });

  it('of one object are combined', async () => {
    expect(await list('<osmChange><create><node id="-1"/><node id="-2"/></create><modify><node id="-1"/><node id="5" version="1"/><node id="5" version="2"/></modify><delete><node id="-2"/></delete></osmChange>', '<osmChange><delete><node id="5" version="2"/></delete></osmChange>'))
      .toEqual([['create', 'node', -1, undefined], ['delete', 'node', 5, 2]]);
  });
});

describe('Problems with applying changes', () => {
  it('are found for objects that changed, were deleted, or are not known', async () => {
    expect(await problems(`<osmChange><create><node id="5" lat="1" lon="1" version="1"/></create><modify>
      <way id="10" version="3"><nd ref="1"/><nd ref="2"/></way><node id="1" lat="1" lon="1"/><node id="2" version="9" lat="1" lon="1"/><node id="99" version="1" lat="1" lon="1"/></modify>
      <delete><node id="6" version="2"/><way id="97" version="1"/></delete></osmChange>`)).toEqual([
      'node 5 is new in the file, but was already added to OSM',
      'way 10 was changed by another mapper since the file was made',
      'node 1 has no version in the file, so it is unknown if another mapper has changed it since',
      'node 2 has a newer version in the file than in OSM',
      'node 99 is not in OSM',
      'node 6 was already deleted',
      'way 97 is not in OSM'
    ]);
  });

  it('are found for objects that are used by others, by the server or in the loaded data', async () => {
    const text = '<osmChange><delete><node id="7" version="1"/><way id="11" version="1"/><relation id="20" version="2"/><node id="5" version="2"/></delete></osmChange>';
    const { graph, undo } = session();
    graph.createWay({}, [graph.nodes.get(5)!, graph.nodes.get(1)!], undo.addAction);
    expect(await problems(text, graph)).toEqual([
      'node 7 is to be deleted, but is used by way 12, which is not in the file',
      'relation 20 is to be deleted, but is used by relation 21, which is not in the file',
      'node 5 is to be deleted, but is used by way -1, which is not in the file'
    ]);
  });

  it('are not found for a use that was removed by the user, but not saved yet', async () => {
    const { graph, undo } = session();
    graph.relations.get(20)!.removeMember(graph.ways.get(11)!, undo.addAction);
    expect(await problems('<osmChange><delete><way id="11" version="1"/></delete></osmChange>', graph)).toEqual([]);
  });

  it('are found for uses of objects that are not there', async () => {
    const { graph, undo } = session();
    graph.nodes.get(5)!.remove(undo.addAction);
    expect(await problems(`<osmChange><create><node id="-1"/><way id="-2"><nd ref="-1"/></way>
      <way id="-3"><nd ref="1"/><nd ref="-9"/><nd ref="6"/><nd ref="99"/><nd ref="5"/><nd ref="7"/><nd ref="1"/></way></create>
      <modify><way id="10" version="4"><nd ref="1"/><nd ref="4"/><nd ref="3"/></way><relation id="20" version="2"><member type="way" ref="10"/><member type="way" ref="11"/><member type="way" ref="98"/></relation></modify>
      <delete><way id="11" version="1"/><node id="4" version="1"/></delete></osmChange>`, graph)).toEqual([
      'node -1 has no position in the file',
      'way -2 has fewer than two nodes',
      'way -3 uses node -9, which is not in the file',
      'way -3 uses node 6, which is not in OSM',
      'way -3 uses node 99, which is not in OSM',
      'way -3 uses node 5, which you deleted',
      'way 10 uses node 4, which the file deletes',
      'relation 20 uses way 11, which the file deletes',
      'relation 20 uses way 98, which is not in OSM',
      'node 4 is to be deleted, but is used by way 12, which is not in the file'
    ]);
  });

  it('do not come from new objects of the user with the same temporary ids', async () => {
    const { graph, undo } = session();
    graph.createWay({}, [graph.nodes.get(5)!, graph.nodes.get(1)!], undo.addAction);
    const create = '<create><node id="-2" lat="1" lon="1"/><way id="-1"><nd ref="-2"/><nd ref="1"/></way></create>';
    expect(await problems(`<osmChange>${create}</osmChange>`, graph)).toEqual([]);
    expect(await problems(`<osmChange>${create}<delete><node id="5" version="2"/></delete></osmChange>`, graph)).toEqual(['node 5 is to be deleted, but is used by way -1, which is not in the file']);
  });

  it('are found for objects that the user changed too', async () => {
    const { graph, undo } = session();
    graph.nodes.get(5)!.setTag('name', 'B', undo.addAction);
    expect(await problems('<osm><node id="5" version="2" lat="5" lon="5" action="modify"/></osm>', graph)).toEqual(['node 5 was also changed by you, and is not saved yet']);
  });

  it('are not hidden when the server fails', async () => {
    await expect(problems('<osm><relation id="500" version="2" action="modify"/></osm>')).rejects.toThrow('OSM API 500');
    vi.stubGlobal('fetch', async (url: string) => (url.endsWith('/ways.json') || url.endsWith('/relations.json') ? new Response(String(requests.push(url)), { status: 429 }) : answer(url)));
    requests = [];
    await expect(problems(`<osmChange><delete>${[1, 2, 3, 4, 5].map(id => `<node id="${id}" version="1"/>`).join('')}</delete></osmChange>`)).rejects.toThrow('OSM API 429');
    expect(requests.filter(r => r.startsWith('https'))).toHaveLength(6);
  });
});

describe('Applying changes', () => {
  const FILE = `<osmChange>
    <create><node id="-1" lat="8" lon="8"><tag k="barrier" v="gate"/></node><node id="-4" lat="9" lon="9"/><way id="-2"><nd ref="-1"/><nd ref="2"/><nd ref="-4"/><nd ref="-1"/><tag k="name" v="New"/></way>
      <relation id="-3"><member type="relation" ref="-5" role="sub"/><member type="way" ref="-2" role="a"/><member type="way" ref="12" role="b"/></relation><relation id="-5"><member type="node" ref="5" role=""/></relation></create>
    <modify><node id="1" version="1" lat="1.5" lon="1"/><way id="10" version="4"><nd ref="3"/><nd ref="7"/><nd ref="1"/><tag k="highway" v="track"/></way>
      <relation id="20" version="2"><member type="way" ref="10" role="y"/><member type="way" ref="-2" role=""/><tag k="type" v="route"/></relation>
      <node id="5" version="2" lat="5" lon="5"><tag k="name" v="A"/><tag k="amenity" v="cafe"/></node></modify>
    <delete><way id="11" version="1"/></delete></osmChange>`;

  /** Apply a file to a graph as one step. */
  async function apply(text: string, { graph, undo }: ReturnType<typeof session>) {
    const changes = await changesOf(text);
    const progress = vi.fn();
    const current = await download(changes, 'https://osm.test/', progress);
    expect(findProblems(changes, current, graph)).toEqual([]);
    const action = new ApplyChangesAction(graph, realChanges(changes, current), current);
    undo.addAction(action);
    return { action, progress };
  }

  it('creates, modifies and deletes objects with their references, as one undo step without side effects', async () => {
    const s = session();
    s.graph.nodes.get(5)!.setTag('x', 'y', s.undo.addAction);
    s.undo.undo();
    const before = contents(s.graph);
    const { action, progress } = await apply(FILE, s);
    const { graph, undo } = s;
    const [gate, , way, route, sub] = action.keeps();
    expect([...graph.relations.keys()].slice(-2)).toEqual([sub.id, route.id]);
    expect([gate.tags, gate.modified, gate.version, way.id < 0]).toEqual([{ barrier: 'gate' }, true, 0, true]);
    expect(graph.ways.get(way.id)!.nodes.map(n => n.lat)).toEqual([8, 2, 9, 8]);
    expect(graph.relations.get(route.id)!.members).toEqual([{ type: 'relation', ref: sub.id, role: 'sub' }, { type: 'way', ref: way.id, role: 'a' }, { type: 'way', ref: 12, role: 'b' }]);
    expect([graph.nodes.get(1)!.lat, graph.ways.get(10)!.nodes.map(n => n.id), graph.ways.get(10)!.tags, graph.ways.get(11)!.deleted]).toEqual([1.5, [3, 7, 1], { highway: 'track' }, true]);
    expect([graph.nodes.get(4)!.parents.size, graph.nodes.get(3)!.parentWays.map(w => w.id), graph.nodes.get(5)!.modified]).toEqual([0, [10], false]);
    expect(graph.relations.get(20)!.members.map(m => m.ref)).toEqual([10, way.id]);
    expect([way.parents.has(graph.relations.get(20)!), way.parents.has(route as never), graph.ways.has(12)]).toEqual([true, true, false]);
    expect(progress.mock.calls).toEqual([[1]]);
    expect(new Set(action.nodes.map(n => n.lat))).toEqual(new Set([8, 9, 2, 5, 1.5, 3, 7, 4]));
    const applied = contents(graph);
    for (let i = 0; i < 3; i++) {
      undo.undo();
      expect(contents(graph).filter(e => e.what !== 'node7')).toEqual(before);
      undo.redo();
      expect(contents(graph)).toEqual(applied);
    }
  });

  it('can be undone and redone among other edits, in any order', async () => {
    const s = session();
    const { graph, undo } = s;
    const states = [contents(graph)];
    graph.ways.get(10)!.nodes[1].setTag('a', 'b', undo.addAction);
    states.push(contents(graph));
    await apply('<osmChange><create><node id="-1" lat="8" lon="8"/></create><modify><way id="10" version="4"><nd ref="1"/><nd ref="-1"/><nd ref="3"/></way></modify><delete><node id="5" version="2"/></delete></osmChange>', s);
    states.push(contents(graph));
    const way = graph.ways.get(10)!;
    way.reverseNodes(undo.addAction);
    states.push(contents(graph));
    way.nodes[1].remove(undo.addAction);
    states.push(contents(graph));
    way.setTag('name', 'x', undo.addAction);
    states.push(contents(graph));
    let at = states.length - 1;
    for (const step of [-3, 2, -4, 5, -5, 3, -1, 2, -4, 4]) {
      for (let i = 0; i < Math.abs(step); i++) {
        if (step < 0) undo.undo();
        else undo.redo();
        at += Math.sign(step);
        expect(contents(graph), `${step} to ${at}`).toEqual(states[at]);
      }
    }
  });

  it('loads objects that are not loaded yet, with all nodes of their ways', async () => {
    const s = session([]);
    await apply('<osmChange><modify><way id="10" version="4"><nd ref="1"/><nd ref="2"/></way></modify><delete><relation id="21" version="1"/></delete></osmChange>', s);
    expect([s.graph.nodes.size, s.graph.ways.get(10)!.nodes.length, s.graph.relations.get(21)!.deleted]).toEqual([3, 2, true]);
    s.undo.undo();
    expect([s.graph.ways.get(10)!.nodes.map(n => n.id), s.graph.ways.get(10)!.modified, s.graph.relations.get(21)!.deleted]).toEqual([[1, 2, 3], false, false]);
  });

  it('is uploaded with the versions of the file, contained relations first', async () => {
    const s = session();
    await apply(FILE.replace('<create>', '<create><relation id="-6"><member type="relation" ref="-7" role=""/></relation><relation id="-7"><member type="relation" ref="-6" role=""/></relation>'), s);
    const uploader = new Uploader(SERVERS[0], s.graph);
    uploader.changeset = { id: 1, tags: {}, box: null };
    const found = [...uploader.osmChange().matchAll(/<(create|modify|delete)>|<(node|way|relation) id="(-?\d+)" version="(\d+)"/g)].map(m => m[1] ?? `${m[2]} ${Number(m[3]) < 0 ? 'new' : m[3]} v${m[4]}`);
    expect(found).toEqual(['create', 'node new v0', 'node new v0', 'way new v0', 'relation new v0', 'relation new v0', 'relation new v0', 'relation new v0', 'modify', 'node 1 v1', 'way 10 v4', 'relation 20 v2', 'delete', 'way 11 v1']);
  });

  it('does nothing for objects that are in OSM as in the file', async () => {
    const changes = await changesOf('<osm><relation id="20" version="2" action="modify"><member type="way" ref="10" role=""/><member type="way" ref="11" role="x"/><tag k="type" v="route"/></relation><way id="11" version="1" action="modify"><nd ref="3"/><nd ref="4"/></way></osm>');
    expect(realChanges(changes, await download(changes, 'https://osm.test/', () => {}))).toEqual([]);
  });
});
