import { ApiError, fetchJSON, fetchMany } from './api';
import type { EntityType, Member, Tags } from './model';

/** Versions of nodes asked for at once, which keeps the address under the server's limit of about 8,000 characters. */
const MAX_VERSIONS = 400;
/** Changesets that the server returns at once. */
const MAX_CHANGESETS = 100;

/** A version of an object, from the API. */
export interface Version {
  type: EntityType;
  id: number;
  version: number;
  timestamp: string;
  changeset: number;
  user?: string;
  visible?: boolean;
  lat?: number;
  lon?: number;
  tags?: Tags;
  nodes?: number[];
  members?: Member[];
}

/** A row of the history: who changed what in a changeset. */
export interface HistoryRow {
  version: string;
  timestamp: string;
  changes: string[];
  user: string;
  changeset: number;
}

/** Download an object's history, newest first, with that of a way's nodes, and the comments of the changesets (Potlatch 3 HistoryDialog). */
export async function fetchHistory(type: EntityType, id: number, api: string): Promise<{ rows: HistoryRow[]; comments: Map<number, string> }> {
  const { elements } = await fetchJSON<{ elements: Version[] }>(`${type}/${id}/history.json`, api);
  const nodes = await fetchMany<Version>('node', [...new Set(elements.flatMap(v => v.nodes ?? []))], api);
  const rows = historyRows(elements, [...nodes, ...await fetchOlder(nodes.filter(n => n.version > 1), api)]);
  const ids = [...new Set(rows.map(r => r.changeset))];
  const comments = new Map<number, string>();
  for (let i = 0; i < ids.length; i += MAX_CHANGESETS) {
    const { changesets } = await fetchJSON<{ changesets: { id: number; tags?: Tags }[] }>(`changesets.json?changesets=${ids.slice(i, i + MAX_CHANGESETS)}`, api);
    for (const c of changesets) comments.set(c.id, c.tags?.comment ?? '');
  }
  return { rows: rows.reverse(), comments };
}

/**
 * Download the versions of nodes before their current ones, many at once, where Potlatch 3 asks for one node at a time.
 * The server refuses them all when it withholds one of them, so then ask for half of the nodes at a time.
 */
async function fetchOlder(nodes: Version[], api: string): Promise<Version[]> {
  if (nodes.length === 0) return [];
  const versions = nodes.flatMap(n => Array.from({ length: n.version - 1 }, (_, i) => `${n.id}v${i + 1}`));
  if (versions.length <= MAX_VERSIONS) {
    try {
      return (await fetchJSON<{ elements: Version[] }>(`nodes.json?nodes=${versions}`, api)).elements;
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 404) throw e;
    }
  }
  if (nodes.length === 1) return (await fetchJSON<{ elements: Version[] }>(`node/${nodes[0].id}/history.json`, api)).elements.filter(v => v.version < nodes[0].version);
  const half = Math.ceil(nodes.length / 2);
  return [...await fetchOlder(nodes.slice(0, half), api), ...await fetchOlder(nodes.slice(half), api)];
}

/**
 * The history of an object as rows, oldest first. A way's version is followed by a number for each row in which it or
 * its nodes were changed. Changes in a row in one changeset are one row, where Potlatch 3 has a row for each second in
 * which something changed, also for nodes that were not in the way at the time.
 */
export function historyRows(versions: Version[], nodeVersions: Version[]): HistoryRow[] {
  const rows: (HistoryRow & { number: number; own: boolean })[] = [];
  const isWay = versions[0]?.type === 'way';
  const events = [...nodeVersions, ...versions].sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));
  let current: Version | undefined;
  let nodes = new Set<number>();
  let shown: Version | undefined;
  for (const v of events) {
    const own = v.type === versions[0].type && v.id === versions[0].id;
    if (!own && (v.version === 1 || !nodes.has(v.id))) continue;
    const changes = own ? describe(shown, current, v) : ['(Node edit)'];
    if (own) {
      current = v;
      nodes = new Set(v.nodes);
      if (v.visible !== false) shown = v;
    }
    const last = rows[rows.length - 1];
    if (last?.changeset === v.changeset && !(own && last.own)) {
      last.changes = own ? [...changes, ...last.changes] : [...new Set([...last.changes, ...changes])];
      last.timestamp = v.timestamp;
      last.own ||= own;
      last.number = current!.version;
    } else {
      rows.push({ version: '', timestamp: v.timestamp, changes, user: v.user ?? '', changeset: v.changeset, number: current!.version, own });
    }
  }
  let part = 0;
  rows.forEach((row, i) => {
    part = row.number === rows[i - 1]?.number ? part + 1 : 1;
    if (row.changes.length > 1) row.changes = row.changes.filter(c => c !== 'None');
    row.version = isWay ? `${row.number}.${part}` : `${row.number}`;
  });
  return rows;
}

/** What changed in version `v`, after `before` and since `shown`, the last version that was not deleted. */
function describe(shown: Version | undefined, before: Version | undefined, v: Version): string[] {
  if (v.visible === false) return ['Deleted'];
  const tags = v.tags ?? {};
  const all = Object.entries(tags).map(([k, value]) => `${k}=${value}`);
  if (!shown) return [v.version === 1 ? 'Created' : 'First version available', ...all];
  const changes = before!.visible === false ? ['Restored'] : [];
  if (v.lat !== shown.lat || v.lon !== shown.lon) changes.push('Moved');
  const nodes = v.nodes ?? [];
  const [from, to, reversed] = [shown.nodes ?? [], nodes, nodes.slice().reverse()].map(list => `,${list.join()},`);
  if (from !== to) {
    if (from.includes(to)) changes.push('Shortened');
    else if (to.includes(from)) changes.push('Extended');
    else changes.push(from === reversed ? 'Reversed' : 'Nodes changed');
  }
  if (JSON.stringify(shown.members) !== JSON.stringify(v.members)) changes.push('Members changed');
  const old = shown.tags ?? {};
  for (const k of Object.keys(old)) {
    if (!(k in tags)) changes.push(`Deleted ${k}`);
    else if (tags[k] !== old[k]) changes.push(`Changed ${k}=${tags[k]}`);
  }
  for (const k of Object.keys(tags)) if (!(k in old)) changes.push(`Added ${k}=${tags[k]}`);
  return changes.length > 0 ? changes : ['None'];
}
