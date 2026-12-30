import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchHistory, historyRows, type Version } from '../src/osm/history';

/** A version of an object, changed at a minute of an hour in a changeset. */
const v = (type: Version['type'], id: number, version: number, minute: number, changeset: number, more: Partial<Version> = {}): Version =>
  ({ type, id, version, timestamp: `2026-01-01T00:${String(minute).padStart(2, '0')}:00Z`, changeset, user: `user${changeset}`, ...more });
/** The changes in each row. */
const changes = (versions: Version[], nodes: Version[] = []) => historyRows(versions, nodes).map(r => r.changes.join('; '));

afterEach(() => vi.unstubAllGlobals());

describe('History rows (Potlatch 3 HistoryDialog)', () => {
  it('describes the versions of a node', () => {
    const at = { lat: 1, lon: 1 };
    expect(changes([
      v('node', 1, 1, 0, 1, { ...at, tags: { shop: 'books' } }),
      v('node', 1, 2, 1, 2, { lat: 2, lon: 1, tags: { shop: 'books' } }),
      v('node', 1, 3, 2, 3, { lat: 2, lon: 1, tags: { shop: 'toys', name: 'A' } }),
      v('node', 1, 4, 3, 4, { visible: false }),
      v('node', 1, 5, 4, 5, { lat: 2, lon: 1, tags: { name: 'A' } }),
      v('node', 1, 6, 5, 6, { lat: 2, lon: 1, tags: { name: 'A' } }),
      v('node', 1, 7, 6, 7, { lat: 2, lon: 1 })
    ])).toEqual(['Created; shop=books', 'Moved', 'Changed shop=toys; Added name=A', 'Deleted', 'Restored; Deleted shop', 'None', 'Deleted name']);
    expect(changes([v('node', 1, 2, 0, 1, { visible: false }), v('node', 1, 3, 1, 2, at)])).toEqual(['Deleted', 'First version available']);
    expect(historyRows([], [])).toEqual([]);
  });

  it('describes the versions of a way and of a relation', () => {
    const lists = [[1, 2, 3], [1, 2], [1, 2, 3], [3, 2, 1], [3, 4, 1], undefined, [5]];
    expect(changes(lists.map((nodes, i) => v('way', 1, i + 1, i, i, { nodes })))).toEqual(['Created', 'Shortened', 'Extended', 'Reversed', 'Nodes changed', 'Nodes changed', 'Nodes changed']);
    const rows = historyRows([v('relation', 1, 1, 0, 1, { members: [] }), v('relation', 1, 2, 1, 2, { members: [{ type: 'way', ref: 1, role: '' }], user: undefined })], []);
    expect(rows.map(r => [r.version, r.changes, r.user])).toEqual([['1', ['Created'], 'user1'], ['2', ['Members changed'], '']]);
  });

  it('adds the edits of the nodes in a way at the time, one row for each changeset', () => {
    const way = [v('way', 1, 1, 0, 1, { nodes: [1, 2] }), v('way', 1, 2, 10, 5, { nodes: [1, 2] }), v('way', 1, 3, 11, 5, { nodes: [1, 3] })];
    const nodes = [
      v('node', 1, 1, 0, 1), v('node', 2, 1, 0, 1), v('node', 3, 1, 12, 9), v('node', 1, 2, 2, 2), v('node', 2, 2, 3, 2), v('node', 1, 3, 4, 3),
      v('node', 1, 4, 9, 5), v('node', 2, 3, 12, 6), v('node', 3, 2, 13, 7)
    ];
    expect(historyRows(way, nodes).map(r => [r.version, r.timestamp.slice(14, 16), r.changes.join('; '), r.changeset])).toEqual([
      ['1.1', '00', 'Created', 1], ['1.2', '03', '(Node edit)', 2], ['1.3', '04', '(Node edit)', 3], ['2.1', '10', '(Node edit)', 5], ['3.1', '11', 'Nodes changed', 5], ['3.2', '13', '(Node edit)', 7]
    ]);
  });
});

describe('Downloading the history', () => {
  /** Answer API requests from `answer`, which returns JSON or a status code, and list the requests. */
  const serve = (answer: (path: string) => object | number) => {
    const requests: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      const path = url.replace('api/', '');
      requests.push(path);
      const a = answer(path);
      return typeof a === 'number' ? new Response('no', { status: a }) : new Response(JSON.stringify(a));
    });
    return requests;
  };

  it('asks for a node, and for the comments of 100 changesets at once', async () => {
    const versions = Array.from({ length: 101 }, (_, i) => ({ ...v('node', 1, i + 1, 0, i + 1), timestamp: new Date(i * 1e6).toISOString() }));
    const requests = serve(path => (path.startsWith('node/') ? { elements: versions } : { changesets: [{ id: 1, tags: { comment: 'Hi' } }, { id: 2 }] }));
    const { rows, comments } = await fetchHistory('node', 1, 'api/');
    expect([rows[0].version, rows.length, comments.get(1), comments.get(2)]).toEqual(['101', 101, 'Hi', '']);
    expect(requests.map(r => r.split(',').length)).toEqual([1, 100, 1]);
  });

  it('asks for older versions of nodes together, and separately only for nodes with a withheld version', async () => {
    const versions: Record<string, Version[]> = {
      1: [v('node', 1, 2, 2, 2), v('node', 1, 3, 3, 3)], 2: [v('node', 2, 1, 0, 1), v('node', 2, 2, 4, 4)], 3: [v('node', 3, 1, 0, 1)]
    };
    const requests = serve(path => {
      if (path === 'way/1/history.json') return { elements: [v('way', 1, 1, 0, 1, { nodes: [1, 2, 3] })] };
      if (path === 'node/1/history.json') return { elements: versions[1] };
      if (path === 'nodes.json?nodes=1,2,3') return { elements: Object.values(versions).map(list => list[list.length - 1]) };
      if (path === 'nodes.json?nodes=2v1') return { elements: [versions[2][0]] };
      return path.startsWith('nodes') ? 404 : { changesets: [] };
    });
    const { rows } = await fetchHistory('way', 1, 'api/');
    expect(rows.map(r => [r.version, r.changeset])).toEqual([['1.4', 4], ['1.3', 3], ['1.2', 2], ['1.1', 1]]);
    expect(requests.slice(2, 6)).toEqual(['nodes.json?nodes=1v1,1v2,2v1', 'nodes.json?nodes=1v1,1v2', 'node/1/history.json', 'nodes.json?nodes=2v1']);
  });

  it('splits long lists of nodes and versions', async () => {
    const ids = Array.from({ length: 501 }, (_, i) => i + 1);
    const requests = serve(path => {
      if (path.startsWith('way')) return { elements: [v('way', 1, 1, 0, 1, { nodes: ids })] };
      if (path.startsWith('changesets')) return { changesets: [] };
      return { elements: path.split('=')[1].split(',').map(x => x.split('v')).map(([id, n]) => v('node', Number(id), Number(n ?? 2), 0, 1)) };
    });
    await fetchHistory('way', 1, 'api/');
    expect(requests.map(r => r.split(',').length)).toEqual([1, 500, 1, 251, 250, 1]);
  });

  it('passes on other failures', async () => {
    serve(path => (path.startsWith('way') ? { elements: [v('way', 1, 1, 0, 1, { nodes: [1] })] } : path.includes('v1') ? 500 : { elements: [v('node', 1, 2, 0, 1)] }));
    await expect(fetchHistory('way', 1, 'api/')).rejects.toThrow('OSM API 500: no');
  });
});
