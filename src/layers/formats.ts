import type { Perform } from '../osm/actions';
import type { Entity, EntityType, Graph, JsonElement, Member, Node, Tags, Way } from '../osm/model';
import { parseXml, type XmlElement } from './xml';
import { isZip, zipEntries } from './zip';

/** Files that can be opened, by the name of their root element. */
const READERS: Record<string, (root: XmlElement, graph: Graph, seen: Seen) => void> = { gpx: readGpx, kml: readKml, osm: readOsm, osmChange: readOsm };
/** Elements of which only the position is used. */
const POINTS = new Set(['trkpt', 'rtept']);
/** Names of the files to open in a zip file. */
const NAMES = /\.(gpx|kml|osm|osc)$/i;
/** Potlatch 3 keeps this much of a value, the most that OSM allows. */
const MAX_VALUE = 255;

/** The nodes, ways and relations made from the ids in OSM files, which zipped files share, and those that a file deletes. */
interface Seen {
  node: Map<string, Node>;
  way: Map<string, Way>;
  relation: Map<string, { id: number }>;
  deleted: Set<Entity>;
}

/** A file to read, and its size once unpacked. It has a name if it is in a zip file. */
export interface VectorFile {
  name?: string;
  size: number;
  read: () => Promise<Uint8Array<ArrayBuffer>>;
}

/** Do an action at once: layers have no undo. */
const perform: Perform = action => { action.doAction(); };

/** A value for a tag. */
function value(text: string): string {
  return text.trim().slice(0, MAX_VALUE);
}

/** The position in `lat` and `lon` attributes, or null if they are not numbers. */
function position(e: XmlElement): [number, number] | null {
  const lat = parseFloat(e.attribute('lat') ?? '');
  const lon = parseFloat(e.attribute('lon') ?? '');
  return isNaN(lat) || isNaN(lon) ? null : [lat, lon];
}

/** Make a way along positions, unless there are fewer than two. Closed ways end at their first node. */
function line(graph: Graph, tags: Tags, positions: [number, number][], closed = false): Way | null {
  if (positions.length < 2) return null;
  const nodes = positions.map(([lat, lon]) => graph.createNode({}, lat, lon, perform));
  if (closed) nodes.push(nodes[0]);
  return graph.createWay(tags, nodes, perform);
}

/** Read the track segments, routes and waypoints of a GPX file (Potlatch 3 GpxImporter, which leaves out routes). */
function readGpx(root: XmlElement, graph: Graph): void {
  const points = (parent: XmlElement, name: string) => parent.named(name).map(position).filter(p => p !== null);
  for (const segment of root.all('trkseg')) line(graph, {}, points(segment, 'trkpt'));
  for (const route of root.all('rte')) line(graph, {}, points(route, 'rtept'));
  for (const wpt of root.named('wpt')) {
    const at = position(wpt);
    if (!at) continue;
    const tags = Object.fromEntries(wpt.children.filter(e => e.name !== 'extensions').map(e => [e.name, value(e.text)]).filter(([, v]) => v));
    graph.createNode(tags, at[0], at[1], perform);
  }
}

/** The positions in the `coordinates` elements of a KML geometry. */
function coordinates(geometry: XmlElement): [number, number][] {
  return geometry.named('coordinates').flatMap(c => c.text.trim().split(/\s+/))
    .map(tuple => tuple.split(',').map(parseFloat)).filter(([lon, lat]) => !isNaN(lon) && !isNaN(lat)).map(([lon, lat]) => [lat, lon]);
}

/** Make a way along the positions of a KML geometry, closed if it is a ring or ends where it starts. */
function kmlLine(graph: Graph, tags: Tags, geometry: XmlElement): Way | null {
  const positions = coordinates(geometry);
  const closed = positions.length > 3 && String(positions[0]) === String(positions[positions.length - 1]);
  if (closed) positions.pop();
  return line(graph, tags, positions, closed || geometry.name === 'LinearRing' && positions.length > 2);
}

/** Read the placemarks of a KML file, with all their geometries (Potlatch 3 KmlImporter, which leaves out those in a MultiGeometry). */
function readKml(root: XmlElement, graph: Graph): void {
  for (const placemark of root.all('Placemark')) {
    const tags = Object.fromEntries(['name', 'description'].flatMap(key => placemark.named(key).map(e => [key, value(e.text)])).filter(([, v]) => v));
    for (const point of placemark.all('Point')) for (const [lat, lon] of coordinates(point)) graph.createNode({ ...tags }, lat, lon, perform);
    for (const path of placemark.all('LineString')) kmlLine(graph, { ...tags }, path);
    const inPolygons = new Set(placemark.all('Polygon').flatMap(p => p.all('LinearRing')));
    for (const ring of placemark.all('LinearRing')) if (!inPolygons.has(ring)) kmlLine(graph, { ...tags }, ring);
    for (const polygon of placemark.all('Polygon')) {
      const rings = (name: string) => polygon.named(name).flatMap(b => b.named('LinearRing'));
      const inner = rings('innerBoundaryIs');
      const outer = rings('outerBoundaryIs').map(ring => kmlLine(graph, inner.length > 0 ? {} : { ...tags }, ring));
      if (inner.length === 0) continue;
      const members = (ways: (Way | null)[], role: string): Member[] => ways.filter(w => w !== null).map(w => ({ type: 'way', ref: w.id, role }));
      graph.createRelation({ ...tags, type: 'multipolygon' }, [...members(outer, 'outer'), ...members(inner.map(ring => kmlLine(graph, {}, ring)), 'inner')], perform);
    }
  }
}

/** The tags of an OSM element. */
function osmTags(e: XmlElement): Tags {
  return Object.fromEntries(e.named('tag').map(t => [t.attribute('k') ?? '', (t.attribute('v') ?? '').slice(0, MAX_VALUE)]));
}

/** An OSM element as the API's JSON has it, without a version if it has none, and with its position NaN if it has none. */
export function osmElement(e: XmlElement): JsonElement {
  const number = (name: string) => parseFloat(e.attribute(name) ?? '');
  const version = number('version');
  const element: JsonElement = { type: e.name as EntityType, id: number('id'), tags: osmTags(e) };
  if (version > 0) element.version = version;
  if (e.name === 'node') return { ...element, lat: number('lat'), lon: number('lon') };
  if (e.name === 'way') return { ...element, nodes: e.named('nd').map(nd => Number(nd.attribute('ref'))) };
  return { ...element, members: e.named('member').map(m => ({ type: m.attribute('type') as EntityType, ref: Number(m.attribute('ref')), role: m.attribute('role') ?? '' })) };
}

/**
 * Read an OSM file, also one with changes or with the positions in its ways, with the objects that it deletes as far as
 * it has their positions (Potlatch 3 OsmImporter, which reads only the created objects of a file with changes).
 */
function readOsm(root: XmlElement, graph: Graph, seen: Seen): void {
  const blocks = root.name === 'osm' ? [root] : ['create', 'modify', 'delete'].flatMap(block => root.named(block));
  const deleted = new Set([...blocks.filter(b => b.name === 'delete').flatMap(b => b.children), ...root.children.filter(e => e.attribute('action') === 'delete')]);
  /** Note that the file deletes what was made from an element. */
  const mark = (e: XmlElement, entity: Entity): void => { if (deleted.has(e)) seen.deleted.add(entity); };
  const elements = (type: EntityType) => blocks.flatMap(b => b.named(type)).filter(e => e.attribute('visible') !== 'false');
  for (const e of elements('node')) {
    const at = position(e);
    if (!at) continue;
    const node = graph.createNode(osmTags(e), at[0], at[1], perform);
    seen.node.set(e.attribute('id')!, node);
    mark(e, node);
  }
  for (const e of elements('way')) {
    const nodes = e.named('nd').map(nd => {
      const ref = nd.attribute('ref')!;
      const at = position(nd);
      if (!seen.node.has(ref) && at) seen.node.set(ref, graph.createNode({}, at[0], at[1], perform));
      return seen.node.get(ref);
    }).filter(n => n !== undefined);
    if (nodes.length < 2) continue;
    const way = graph.createWay(osmTags(e), nodes, perform);
    seen.way.set(e.attribute('id')!, way);
    mark(e, way);
  }
  const relations = elements('relation').map(e => {
    const relation = graph.createRelation(osmTags(e), [], perform);
    seen.relation.set(e.attribute('id')!, relation);
    return { e, relation };
  });
  for (const { e, relation } of relations) {
    for (const m of e.named('member')) {
      const type = m.attribute('type') as EntityType;
      const member = seen[type]?.get(m.attribute('ref')!);
      if (member) relation.appendMember({ type, ref: member.id, role: m.attribute('role') ?? '' }, perform);
    }
  }
}

/** The text of an XML file, in the encoding that it says. */
function decode(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  const start = new TextDecoder().decode(bytes.subarray(0, 200));
  const encoding = /^\s*<\?xml[^>]*encoding=["']([^"']+)/.exec(start)?.[1] ?? 'utf-8';
  try {
    return new TextDecoder(encoding).decode(bytes);
  } catch {
    throw new Error(`The encoding ${encoding} is not supported`);
  }
}

/** The files to read from a file: itself, or those in it if it is a zip file. */
export function vectorFiles(bytes: Uint8Array<ArrayBuffer>): VectorFile[] {
  if (!isZip(bytes)) return [{ size: bytes.length, read: async () => bytes }];
  const files = zipEntries(bytes).filter(e => NAMES.test(e.name) && !e.name.startsWith('__MACOSX/'));
  if (files.length === 0) throw new Error('The zip file has no GPX, KML or OSM file');
  return files;
}

/** Read the XML of a file, and return its root element. */
export async function readRoot(file: VectorFile): Promise<XmlElement> {
  const root = parseXml(decode(await file.read()), POINTS);
  if (!root || !Object.hasOwn(READERS, root.name)) throw new Error(`${file.name ?? 'It'} is not a GPX, KML or OSM file, or is broken`);
  return root;
}

/** Read files into `graph`, and return whether they are all GPX files, and the objects that they delete. */
export async function readVector(files: VectorFile[], graph: Graph): Promise<{ gps: boolean; deleted: Set<Entity> }> {
  const seen: Seen = { node: new Map(), way: new Map(), relation: new Map(), deleted: new Set() };
  const roots = new Set<string>();
  for (const file of files) {
    const root = await readRoot(file);
    roots.add(root.name);
    READERS[root.name](root, graph, seen);
  }
  if (graph.nodes.size === 0) throw new Error('It has nothing to show');
  return { gps: roots.size === 1 && roots.has('gpx'), deleted: seen.deleted };
}
