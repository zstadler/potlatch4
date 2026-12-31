import { UndoableAction, type Perform } from '../osm/actions';
import { ApiError, fetchJSON, fetchMany } from '../osm/api';
import { Relation, Way, type Entity, type EntityType, type Graph, type JsonElement, type Member, type Node } from '../osm/model';
import { restore, stateOf, type State } from '../osm/revert';
import { osmElement } from './formats';
import type { XmlElement } from './xml';

/** Questions asked of the API at once about the objects that use those to be deleted. */
const AT_ONCE = 6;
const TYPES = ['node', 'way', 'relation'] as const;

/** An object that a file creates, modifies or deletes. New objects have negative ids. */
export interface Change {
  action: 'create' | 'modify' | 'delete';
  element: JsonElement;
}

/** What is in OSM now, by type and id: null for what is not there, and otherwise also what is deleted. */
export interface Current {
  elements: Map<string, JsonElement | null>;
  /** The ways and relations that use each object to be deleted. */
  users: Map<string, JsonElement[]>;
}

/** Why a change cannot be applied. */
export interface Problem {
  element: JsonElement;
  reason: string;
}

/** An object's type and id, to look it up by. */
function key({ type, id }: { type: EntityType; id: number }): string {
  return `${type}${id}`;
}

/** The objects that a way or relation consists of. */
function parts(e: JsonElement): { type: EntityType; id: number }[] {
  return e.nodes?.map(id => ({ type: 'node' as const, id })) ?? e.members?.map(m => ({ type: m.type, id: m.ref })) ?? [];
}

/** The changes in OsmChange files, and in JOSM files with actions or new objects, as one change for each object. */
export function readChanges(roots: XmlElement[]): Change[] {
  const changes = new Map<string, Change>();
  /** Add a change, combined with an earlier one of the same object. */
  const add = (action: string | null, e: XmlElement): void => {
    if (!TYPES.some(t => t === e.name)) return;
    const element = osmElement(e);
    const before = changes.get(key(element));
    if (element.id < 0 || before?.action === 'create') action = action === 'delete' ? null : 'create';
    if (action === 'create' || action === 'modify' || action === 'delete') changes.set(key(element), { action, element });
    else if (element.id < 0) changes.delete(key(element));
  };
  for (const root of roots) {
    if (root.name === 'osm') for (const e of root.children) add(e.attribute('action'), e);
    if (root.name === 'osmChange') for (const block of root.children) for (const e of block.children) add(block.name, e);
  }
  return [...changes.values()];
}

/** The current versions of objects, with null for those that never were on the server, for which it refuses the whole request. */
async function fetchCurrent(type: EntityType, ids: number[], api: string): Promise<[string, JsonElement | null][]> {
  try {
    return (await fetchMany<JsonElement>(type, ids, api)).map(e => [key(e), e]);
  } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 404) throw e;
    if (ids.length === 1) return [[key({ type, id: ids[0] }), null]];
    const half = Math.ceil(ids.length / 2);
    return [...await fetchCurrent(type, ids.slice(0, half), api), ...await fetchCurrent(type, ids.slice(half), api)];
  }
}

/**
 * Download what is needed to check and apply changes: the objects to be modified or deleted, the nodes of their ways, the
 * other objects that the file uses, and the objects that use those to be deleted, telling `progress` how many are left.
 */
export async function download(changes: Change[], api: string, progress: (left: number) => void): Promise<Current> {
  const elements = new Map<string, JsonElement | null>();
  /** Download objects that are not downloaded yet. */
  const get = async (wanted: { type: EntityType; id: number }[]): Promise<void> => {
    for (const type of TYPES) {
      const ids = new Set(wanted.filter(e => e.type === type && e.id > 0 && !elements.has(key(e))).map(e => e.id));
      for (const [k, e] of await fetchCurrent(type, [...ids], api)) elements.set(k, e);
    }
  };
  const old = changes.filter(c => c.action !== 'create').map(c => c.element);
  await get(old);
  const ways = old.flatMap(e => (e.type === 'way' ? elements.get(key(e)) ?? [] : []));
  const known = new Set(old.flatMap(e => parts(elements.get(key(e)) ?? e)).map(key));
  await get([...ways.flatMap(parts), ...changes.filter(c => c.action !== 'delete').flatMap(c => parts(c.element).filter(p => p.type === 'node' && c.element.type === 'way' || !known.has(key(p))))]);
  const users = new Map<string, JsonElement[]>();
  const questions = changes.filter(c => c.action === 'delete').flatMap(({ element: e }) => (e.type === 'node' ? ['ways', 'relations'] : ['relations']).map(kind => ({ e, kind })));
  /** Ask the questions that are left, one after the other. */
  const ask = async (): Promise<void> => {
    for (let q = questions.pop(); q; q = questions.pop()) {
      progress(questions.length + 1);
      const { elements: found } = await fetchJSON<{ elements: JsonElement[] }>(`${q.e.type}/${q.e.id}/${q.kind}.json`, api);
      users.set(key(q.e), [...users.get(key(q.e)) ?? [], ...found]);
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, ask)).catch(e => {
    questions.length = 0;
    throw e;
  });
  return { elements, users };
}

/** Name an object in a sentence, such as "way 5". */
function name({ type, id }: { type: EntityType; id: number }): string {
  return `${type} ${id}`;
}

/** Everything that prevents changes from being applied to `graph`, given what is in OSM now. */
export function findProblems(changes: Change[], current: Current, graph: Graph): Problem[] {
  const inFile = new Map(changes.map(c => [key(c.element), c]));
  const problems: Problem[] = [];
  for (const { action, element } of changes) {
    /** Add a problem with this object. */
    const add = (reason: string): void => { problems.push({ element, reason }); };
    const now = current.elements.get(key(element));
    // Negative ids are those of the file, and other objects have them in the graph
    const mine = element.id > 0 ? graph.entity(element.type, element.id) : undefined;
    if (action === 'create') {
      if (element.id > 0) add('is new in the file, but was already added to OSM');
    } else if (!now) {
      add('is not in OSM');
    } else if (now.visible === false) {
      add('was already deleted');
    } else if (element.version === undefined) {
      add('has no version in the file, so it is unknown if another mapper has changed it since');
    } else if (element.version > now.version!) {
      add('has a newer version in the file than in OSM');
    } else if (element.version < Math.max(now.version!, mine?.version ?? 0)) {
      add('was changed by another mapper since the file was made');
    }
    if (mine && (mine.modified || mine.deleted)) add('was also changed by you, and is not saved yet');
    if (action === 'delete') {
      const loaded = [...mine?.parents ?? []].filter(p => !p.deleted);
      const others = current.users.get(key(element))!.filter(u => !graph.entity(u.type, u.id)?.modified);
      const users = new Map([...loaded, ...others].filter(u => u.id < 0 || !inFile.has(key(u))).map(u => [key(u), u]));
      for (const u of users.values()) add(`is to be deleted, but is used by ${name(u)}, which is not in the file`);
      continue;
    }
    if (element.type === 'node' && (isNaN(element.lat!) || isNaN(element.lon!))) add('has no position in the file');
    if (element.type === 'way' && element.nodes!.length < 2) add('has fewer than two nodes');
    for (const p of new Map(parts(element).map(part => [key(part), part])).values()) {
      const there = current.elements.get(key(p));
      if (inFile.get(key(p))?.action === 'delete') add(`uses ${name(p)}, which the file deletes`);
      else if (inFile.has(key(p))) continue;
      else if (p.id < 0) add(`uses ${name(p)}, which is not in the file`);
      else if (there === null || there?.visible === false) add(`uses ${name(p)}, which is not in OSM`);
      else if (graph.entity(p.type, p.id)?.deleted) add(`uses ${name(p)}, which you deleted`);
    }
  }
  return problems;
}

/** The changes that create objects, with new relations after those that they contain, as the server needs them. */
function creations(changes: Change[]): JsonElement[] {
  const waiting = new Map(changes.filter(c => c.action === 'create').map(c => [key(c.element), c.element]));
  const ordered: JsonElement[] = [];
  /** Add an object after the new ones that it contains. */
  const add = (k: string): void => {
    const e = waiting.get(k);
    if (!e) return;
    waiting.delete(k);
    for (const p of parts(e)) add(key(p));
    ordered.push(e);
  };
  for (const k of [...waiting.keys()]) add(k);
  return ordered;
}

/** Whether an object in a file is as it is in OSM. */
function isSame(a: JsonElement, b: JsonElement): boolean {
  const tags = (e: JsonElement) => Object.entries(e.tags ?? {}).sort(([k], [l]) => (k < l ? -1 : 1));
  const content = (e: JsonElement) => JSON.stringify([tags(e), e.lat, e.lon, e.nodes, e.members?.map(m => [m.type, m.ref, m.role])]);
  return content(a) === content(b);
}

/** The changes that differ from what is in OSM now. */
export function realChanges(changes: Change[], current: Current): Change[] {
  return changes.filter(c => c.action !== 'modify' || !isSame(c.element, current.elements.get(key(c.element))!));
}

/** Apply the changes of a file, which have no problems, to the OSM data as one action. */
export class ApplyChangesAction extends UndoableAction {
  private graph: Graph;
  private changes: Change[];
  private current: Current;
  private before: State[] = [];
  private after: State[] = [];

  /** Create the action. */
  constructor(graph: Graph, changes: Change[], current: Current) {
    super();
    this.name = 'Apply changes';
    this.graph = graph;
    this.changes = changes;
    this.current = current;
  }

  /** Apply the changes, or repeat that. */
  override doAction(): number {
    if (this.after.length === 0) this.prepare();
    this.after.forEach(restore);
    return UndoableAction.SUCCESS;
  }

  /** Return to what was there. The objects that were downloaded stay, as after moving the map. */
  override undoAction(): number {
    this.before.forEach(restore);
    return UndoableAction.SUCCESS;
  }

  /** Keep all objects, which are unmodified after an undo. */
  override keeps(): Entity[] {
    return this.after.map(s => s.entity);
  }

  /** The nodes of everything that changed, for showing it. */
  get nodes(): Node[] {
    const { graph } = this;
    const within = (e: Entity | undefined): Node[] => (e instanceof Way ? e.nodes : e?.type === 'node' ? [e as Node] : []);
    return [...this.before, ...this.after].flatMap(({ entity, list }) => {
      if (entity instanceof Relation) return (list as Member[]).flatMap(m => within(graph.entity(m.type, m.ref)));
      return entity instanceof Way ? list as Node[] : [entity as Node];
    });
  }

  /** Load the objects to change, add the new ones, and work out what all are before and after. */
  private prepare(): void {
    const { graph, changes, current } = this;
    const old = changes.filter(c => c.action !== 'create').map(c => current.elements.get(key(c.element))!);
    const ways = [...old, ...changes.map(c => c.element)].filter(e => e.type === 'way');
    const nodes = ways.flatMap(parts).flatMap(p => current.elements.get(key(p)) ?? []);
    graph.loadJSON({ elements: structuredClone([...nodes.filter(n => n.visible !== false), ...old]) });
    const perform: Perform = action => { action.doAction(); };
    const created = new Map<string, Entity>();
    for (const e of creations(changes)) {
      created.set(key(e), e.type === 'node' ? graph.createNode({}, e.lat!, e.lon!, perform) : e.type === 'way' ? graph.createWay({}, [], perform) : graph.createRelation({}, [], perform));
    }
    /** The loaded or new object that the file refers to. */
    const find = (type: EntityType, id: number): Entity | undefined => created.get(key({ type, id })) ?? graph.entity(type, id);
    for (const { action, element: e } of changes) {
      const entity = find(e.type, e.id)!;
      const was = stateOf(entity);
      const isNew = action === 'create';
      this.before.push(isNew ? { ...was, modified: false, deleted: true } : was);
      const state = { ...was, version: isNew ? 0 : e.version!, modified: true };
      if (action === 'delete') this.after.push({ ...state, deleted: true, list: [] });
      else this.after.push({ ...state, tags: e.tags!, lat: e.lat!, lon: e.lon!, list: e.nodes?.map(id => find('node', id) as Node) ?? e.members?.map(m => ({ ...m, ref: find(m.type, m.ref)?.id ?? m.ref })) ?? [] });
    }
  }
}
