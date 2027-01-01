import { ApiError, apiRequest, type Server } from './api';
import { Graph, isOlder, Node, Relation, Way, type Entity, type EntityType, type Tags } from './model';

declare const __APP_VERSION__: string;

/** Tags dropped when saving, as Potlatch 3 does (XMLConnection.discardTags). */
const DISCARD_TAGS = new Set(['created_by', 'tiger:upload_uuid', 'tiger:tlid', 'tiger:source', 'tiger:separated', 'geobase:datasetName', 'geobase:uuid',
  'sub_sea:type', 'odbl', 'odbl:note', 'yh:LINE_NAME', 'yh:LINE_NUM', 'yh:STRUCTURE', 'yh:TOTYUMONO', 'yh:TYPE', 'yh:WIDTH_RANK', 'SK53_bulk:load']);
/** Potlatch 3 offers a new changeset when an edit is more than 300 km from the open one (Connection.isAfar). */
const AFAR = 300000;

/** What went wrong with an upload, which decides the question asked (Potlatch 3 XMLConnection.diffUploadAPIError). */
export type UploadError = {
  kind: 'conflict' | 'deleted' | 'inuse' | 'entity' | 'changeset' | 'bug' | 'server';
  entity?: Entity;
  message: string;
};

/** More nodes than this in a way are refused by the OSM API. */
const MAX_WAY_NODES = 2000;

/** Something to fix before saving, with the object to select; the server refuses a way with too many nodes. */
export type SaveProblem = {
  kind: 'sameplace' | 'fewnodes' | 'manynodes';
  entity: Node | Way;
  /** The nodes at the same place, or the nodes of the way. */
  nodes: Node[];
};

/** The changeset tags Potlatch 4 adds to every changeset. */
export function changesetTags(): Tags {
  return { created_by: 'Potlatch 4', version: __APP_VERSION__ };
}

/** Saves the graph's changes to a server in a changeset that stays open between saves (Potlatch 3 XMLConnection). */
export class Uploader {
  readonly server: Server;
  readonly graph: Graph;
  /** The open changeset, with its tags and the area of what was saved in it. */
  changeset: { id: number; tags: Tags; box: { south: number; west: number; north: number; east: number } | null } | null = null;

  /** Save `graph` to `server`. */
  constructor(server: Server, graph: Graph) {
    this.server = server;
    this.graph = graph;
  }

  /** Whether anything is created, modified or deleted. */
  hasChanges(): boolean {
    return [this.graph.nodes, this.graph.ways, this.graph.relations].some(map => [...map.values()].some(e => isCreated(e) || isModified(e) || isDeleted(e)));
  }

  /**
   * Problems in what is created or modified: nodes at the same place, of which the oldest is given, and ways with
   * fewer than two different nodes or with too many.
   */
  problems(): SaveProblem[] {
    const changed = (e: Entity) => isCreated(e) || isModified(e);
    const places = Graph.samePlace(this.graph.nodes.values()).filter(nodes => nodes.some(n => changed(n) || n.parentWays.some(changed)));
    const problems: SaveProblem[] = places.map(nodes => ({ kind: 'sameplace', entity: nodes.reduce((a, b) => (isOlder(b, a) ? b : a)), nodes }));
    for (const way of this.graph.ways.values()) {
      if (!changed(way)) continue;
      if (new Set(way.nodes).size < 2) problems.push({ kind: 'fewnodes', entity: way, nodes: way.nodes });
      if (way.nodes.length > MAX_WAY_NODES) problems.push({ kind: 'manynodes', entity: way, nodes: way.nodes });
    }
    return problems;
  }

  /** Open a changeset with these tags (Potlatch 3 XMLConnection.createChangeset). */
  async createChangeset(token: string, tags: Tags): Promise<void> {
    const xml = `<osm version="0.6"><changeset>${Object.entries(tags).map(([k, v]) => `<tag k="${escape(k)}" v="${escape(v)}"/>`).join('')}</changeset></osm>`;
    const result = await apiRequest(this.server, token, 'PUT', 'changeset/create', xml);
    if (!/^\d+$/.test(result.trim())) throw new ApiError(0, result);
    this.changeset = { id: Number(result), tags, box: null };
  }

  /** Close the open changeset (Potlatch 3 XMLConnection.closeChangeset). */
  async closeChangeset(token: string): Promise<void> {
    const cs = this.changeset;
    if (!cs) return;
    this.changeset = null;
    await apiRequest(this.server, token, 'PUT', `changeset/${cs.id}/close`);
  }

  /**
   * The changes as an osmChange document for the open changeset: created, then modified, then deleted objects, each by
   * type in the order the server needs (Potlatch 3 XMLConnection.uploadChanges).
   */
  osmChange(): string {
    const id = this.changeset!.id;
    const g = this.graph;
    const block = (action: string, list: Entity[]) => (list.length ? `<${action}>${list.map(e => this.serialise(e, id, action === 'delete')).join('')}</${action}>` : '');
    const pick = (test: (e: Entity) => boolean) => (map: Map<number, Entity>) => [...map.values()].filter(test);
    const created = pick(isCreated);
    const modified = pick(isModified);
    const deleted = pick(isDeleted);
    return `<osmChange version="0.6">${block('create', [...created(g.nodes), ...created(g.ways), ...created(g.relations)])}`
      + `${block('modify', [...modified(g.nodes), ...modified(g.ways), ...modified(g.relations)])}`
      + `${block('delete', [...deleted(g.relations), ...deleted(g.ways), ...deleted(g.nodes)])}</osmChange>`;
  }

  /**
   * Upload the changes, passing the osmChange to `sending` first, and apply the server's answer; returns the osmChange
   * sent. Fails with an `ApiError`.
   */
  async upload(token: string, sending?: (xml: string) => void): Promise<string> {
    const xml = this.osmChange();
    sending?.(xml);
    this.applyDiff(await apiRequest(this.server, token, 'POST', `changeset/${this.changeset!.id}/upload`, xml));
    return xml;
  }

  /**
   * Apply a diffResult: drop what was deleted, give what was created or modified its new id and version, and mark it
   * saved (Potlatch 3 XMLConnection.diffUploadComplete).
   */
  applyDiff(result: string): void {
    for (const [, type, attrs] of result.matchAll(/<(node|way|relation)\b([^>]*)>/g)) {
      const a = Object.fromEntries([...attrs.matchAll(/(\w+)="([^"]*)"/g)].map(([, k, v]) => [k, v]));
      const entity = this.graph.entity(type as EntityType, Number(a.old_id));
      if (!entity) continue;
      if (a.new_id === undefined) {
        this.graph.forget(entity);
        continue;
      }
      this.graph.renumber(entity, Number(a.new_id), Number(a.new_version));
      for (const k of Object.keys(entity.tags)) if (DISCARD_TAGS.has(k)) delete entity.tags[k];
      entity.modified = false;
    }
  }

  /** Whether an unsaved edit is far from what was already saved in the open changeset (Potlatch 3 Connection.changesAreAfar). */
  isAfar(): boolean {
    const box = this.changeset?.box;
    if (!box) return false;
    const lat = (box.south + box.north) / 2;
    const lon = (box.west + box.east) / 2;
    const entities: Entity[] = [...this.graph.nodes.values(), ...this.graph.ways.values()];
    return entities.some(e => {
      if (e.id > 0 && !e.deleted && !e.modified) return false;
      const nodes = e instanceof Node ? [e] : (e as Way).nodes;
      if (nodes.length === 0) return false;
      const lats = nodes.map(n => n.lat);
      const lons = nodes.map(n => n.lon);
      return distance(lat, lon, (Math.min(...lats) + Math.max(...lats)) / 2, (Math.min(...lons) + Math.max(...lons)) / 2) > AFAR;
    });
  }

  /** One object as osmChange XML, widening the changeset's area to include it. */
  private serialise(e: Entity, changeset: number, root: boolean): string {
    const nodes = e instanceof Node ? [e] : e instanceof Way ? e.nodes : [];
    for (const n of nodes) {
      const b = this.changeset!.box ??= { south: n.lat, west: n.lon, north: n.lat, east: n.lon };
      b.south = Math.min(b.south, n.lat);
      b.north = Math.max(b.north, n.lat);
      b.west = Math.min(b.west, n.lon);
      b.east = Math.max(b.east, n.lon);
    }
    const head = `${e.type} id="${e.id}" version="${e.version}" changeset="${changeset}"`;
    if (root) return `<${head}/>`;
    const tags = Object.entries(e.tags).filter(([k]) => !DISCARD_TAGS.has(k)).map(([k, v]) => `<tag k="${escape(k)}" v="${escape(v)}"/>`).join('');
    if (e instanceof Node) return `<${head} lat="${e.lat}" lon="${e.lon}">${tags}</node>`;
    if (e instanceof Way) return `<${head}>${tags}${e.nodes.map(n => `<nd ref="${n.id}"/>`).join('')}</way>`;
    const members = (e as Relation).members.map(m => `<member type="${m.type}" ref="${m.ref}" role="${escape(m.role)}"/>`).join('');
    return `<${head}>${tags}${members}</relation>`;
  }
}

/** Sort an upload error into the question to ask, finding the object it is about (Potlatch 3 XMLConnection.diffUploadAPIError). */
export function classifyError(error: ApiError, graph: Graph): UploadError {
  const message = error.message;
  const find = (type: string, id: string) => graph.entity(type.toLowerCase() as EntityType, Number(id));
  const about = (kind: UploadError['kind'], type: string, id: string): UploadError => {
    const entity = find(type, id);
    return entity ? { kind, entity, message } : { kind: 'bug', message };
  };
  let m: RegExpMatchArray | null;
  switch (error.status) {
    case 409:
      if (/changeset/i.test(message)) return { kind: 'changeset', message };
      if ((m = message.match(/mismatch.+had: (\d+) of (\w+) (-?\d+)/i))) return about('conflict', m[2], m[3]);
      break;
    case 410:
      if ((m = message.match(/The (\w+) with the id (-?\d+)/i))) return about('deleted', m[1], m[2]);
      break;
    case 412:
      if ((m = message.match(/Node (-?\d+) is still used/i))) return about('inuse', 'node', m[1]);
      if ((m = message.match(/relation (-?\d+) is used/i))) return about('inuse', 'relation', m[1]);
      if ((m = message.match(/Way (-?\d+) is still used/i))) return about('inuse', 'way', m[1]);
      if ((m = message.match(/Cannot update (\w+) (-?\d+)/i))) return about('entity', m[1], m[2]);
      if ((m = message.match(/Relation with id (-?\d+)/i))) return about('entity', 'relation', m[1]);
      if ((m = message.match(/(Way|Relation) (-?\d+) requires the/i))) return about('entity', m[1], m[2]);
      return { kind: 'bug', message };
    case 404:
      return { kind: 'bug', message };
    case 400:
      if ((m = message.match(/Element (\w+)\/(-?\d+)/i))) return about('entity', m[1], m[2]);
      if ((m = message.match(/(Node|Way|Relation) (-?\d+) has duplicate tags/i))) return about('entity', m[1], m[2]);
      if ((m = message.match(/You tried to add \d+ (?:nodes|members) to (way|relation) (-?\d+)/i))) return about('entity', m[1], m[2]);
      return { kind: 'bug', message };
  }
  return { kind: 'server', message };
}

/** New and not deleted again. */
function isCreated(e: Entity): boolean {
  return e.id < 0 && !e.deleted;
}

/** Loaded from the server and changed. */
function isModified(e: Entity): boolean {
  return e.id > 0 && !e.deleted && e.modified;
}

/** Loaded from the server and deleted. */
function isDeleted(e: Entity): boolean {
  return e.id > 0 && e.deleted;
}

/** Escape a value for an XML attribute. */
function escape(s: string): string {
  return s.replace(/[&<>"\n\r\t]/g, c => `&#${c.charCodeAt(0)};`);
}

/** Great-circle distance in metres (Potlatch 3 Trace.greatCircle). */
export function distance(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = Math.PI / 180;
  const a = Math.sin((lat2 - lat1) * rad / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin((lon2 - lon1) * rad / 2) ** 2;
  return 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)) * 3958.75 * 1609;
}
