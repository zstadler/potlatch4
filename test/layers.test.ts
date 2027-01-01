import { deflateRawSync } from 'node:zlib';
import { beforeAll, describe, expect, it } from 'vitest';
import { readVector, vectorFiles } from '../src/layers/formats';
import { extent, Layers } from '../src/layers/layers';
import { parseXml } from '../src/layers/xml';
import { zipEntries } from '../src/layers/zip';
import { RuleSet } from '../src/mapcss/ruleset';
import { Graph, Node } from '../src/osm/model';

/** The bytes of a text. */
const bytes = (text: string) => new TextEncoder().encode(text);

/** A zip file, with each file packed by `method` (8 is "deflate") and with the flags given. */
function zip(files: Record<string, string>, { method = 8, flags = 0, comment = '' } = {}): Uint8Array<ArrayBuffer> {
  const [local, central]: Buffer[][] = [[], []];
  let at = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = method === 8 ? deflateRawSync(text) : Buffer.from(text);
    const start = Buffer.alloc(30);
    start.writeUInt32LE(0x04034b50);
    start.writeUInt16LE(Buffer.byteLength(name), 26);
    start.writeUInt16LE(3, 28);
    local.push(start, Buffer.from(name), Buffer.from('ext'), data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(flags, 8);
    entry.writeUInt16LE(method, 10);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(Buffer.byteLength(text), 24);
    entry.writeUInt16LE(Buffer.byteLength(name), 28);
    entry.writeUInt32LE(at, 42);
    central.push(entry, Buffer.from(name));
    at += 33 + Buffer.byteLength(name) + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(at, 16);
  end.writeUInt16LE(comment.length, 20);
  return new Uint8Array(Buffer.concat([...local, ...central, end, Buffer.from(comment)]));
}

/** Read a file, and list its objects: nodes outside ways as [lat, lon, tags], ways as [[lat, lon], ...] with tags, and relations. */
async function read(file: string | Uint8Array<ArrayBuffer>) {
  const graph = new Graph();
  const { gps, deleted } = await readVector(vectorFiles(typeof file === 'string' ? bytes(file) : file), graph);
  const place = (n: { lat: number; lon: number }) => [n.lat, n.lon];
  return {
    graph, gps, deleted: [...deleted].map(e => (e instanceof Node ? e.lat : e.type)),
    points: [...graph.nodes.values()].filter(n => !n.hasParentWays).map(n => [...place(n), n.tags]),
    ways: [...graph.ways.values()].map(w => ({ tags: w.tags, at: w.nodes.map(place), area: w.isArea() })),
    relations: [...graph.relations.values()].map(r => ({ tags: r.tags, members: r.members.map(m => [m.type, m.role]) }))
  };
}

const GPX = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="a > b" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata><name>Trip</name></metadata>
  <wpt lat="31.5" lon="35.25"><ele>700</ele><name>Spring &amp; pool</name><desc><![CDATA[Cold <b>water</b>]]></desc><sym/><link href="a"><text>Site</text></link><extensions><x>1</x></extensions></wpt>
  <wpt lat="?" lon="35"/>
  <rte><name>Way back</name><rtept lat="1" lon="2"/><rtept lat="3" lon="4"/></rte>
  <trk><name>Out</name>
    <trkseg><trkpt lat="31.1" lon="35.1"><ele>1</ele></trkpt><trkpt lat='31.2' lon='35.2'/><trkpt lat="-31.3" lon="-35.3"></trkpt></trkseg>
    <trkseg><trkpt lat="1" lon="1"/></trkseg>
  </trk>
</gpx>`;

describe('XML files', () => {
  const none = new Set<string>();

  it('are read with their entities, comments, CDATA and prefixes', () => {
    const root = parseXml('\ufeff<?xml version="1.0"?><!DOCTYPE k [<!ENTITY x "<y>">]><!-- <no> --><k:a b="1 > 0" c=\'&quot;&#65;&#x42;&nope;&#x110000;\'>x<k:b>y</k:b><![CDATA[<z>]]> <c/ ></k:a>'.replace('/ >', '/>'), none)!;
    expect([root.name, root.attribute('b'), root.attribute('c'), root.attribute('d'), root.text, root.children.map(e => e.name)]).toEqual(['a', '1 > 0', '"AB&nope;&#x110000;', null, 'x<z>y', ['b', 'c']]);
    expect(parseXml('<!DOCTYPE a><a/>', none)?.name).toBe('a');
  });

  it('lose the contents of the elements that are not needed', () => {
    const root = parseXml('<a><p k="1">text<q><r/></q></p><b/></a>', new Set(['p']))!;
    expect(root.children.map(e => [e.name, e.attribute('k'), e.children.length, e.text])).toEqual([['p', '1', 0, ''], ['b', null, 0, '']]);
  });

  it('that are broken give nothing', () => {
    for (const xml of ['', 'text', '<a>', '<a></b>', '<a/></a>', '<a/><b/>', '<a b="></a>', '<a', '<a></a', '<a><!-- </a>', '<a><![CDATA[ </a>', '<?xml', '<!DOCTYPE a', '<!DOCTYPE a [ <a/>']) expect(parseXml(xml, none), xml).toBeNull();
  });
});

describe('Zip files', () => {
  const read = async (file: Uint8Array<ArrayBuffer>) => Promise.all(zipEntries(file).map(async e => [e.name, e.size, new TextDecoder().decode(await e.read())]));

  it('are unpacked, also when they are not packed or have a comment', async () => {
    const files = { 'a.gpx': 'x'.repeat(1000), 'dir/דרך.kml': 'שלום' };
    const expected = [['a.gpx', 1000, 'x'.repeat(1000)], ['dir/דרך.kml', 8, 'שלום']];
    expect(await read(zip(files))).toEqual(expected);
    expect(await read(zip(files, { method: 0, comment: 'made by hand' }))).toEqual(expected);
  });

  it('that cannot be read say why', async () => {
    const good = zip({ 'a.gpx': 'x'.repeat(1000) });
    expect(() => zipEntries(good.slice(0, -1))).toThrow('The zip file is broken');
    const noList = good.slice();
    noList[good.length - 22 - 51] = 0;
    expect(() => zipEntries(noList)).toThrow('The zip file is broken');
    const noData = good.slice();
    noData.fill(255, 38, 50);
    await expect(read(noData)).rejects.toThrow('The zip file is broken');
    const noStart = good.slice();
    noStart.fill(255, good.length - 22 - 51 + 42, good.length - 22 - 51 + 46);
    await expect(read(noStart)).rejects.toThrow('The zip file is broken');
    await expect(read(zip({ a: 'x' }, { flags: 1 }))).rejects.toThrow('The zip file has a password');
    await expect(read(zip({ a: 'x' }, { method: 14 }))).rejects.toThrow('The zip file is packed in a way that is not supported');
  });
});

describe('GPX files (Potlatch 3 GpxImporter)', () => {
  it('give a way for each track segment and route, and a point with tags for each waypoint', async () => {
    const { gps, points, ways } = await read(GPX);
    expect(gps).toBe(true);
    expect(points).toEqual([[31.5, 35.25, { ele: '700', name: 'Spring & pool', desc: 'Cold <b>water</b>', link: 'Site' }]]);
    expect(ways).toEqual([{ tags: {}, at: [[31.1, 35.1], [31.2, 35.2], [-31.3, -35.3]], area: false }, { tags: {}, at: [[1, 2], [3, 4]], area: false }]);
  });

  it('are read in the encoding that they say', async () => {
    const text = (encoding: string) => `<?xml version="1.0" encoding="${encoding}"?><gpx><wpt lat="1" lon="2"><name>ש</name></wpt></gpx>`;
    const name = async (file: Uint8Array<ArrayBuffer>) => (await read(file)).points[0][2];
    expect(await name(new Uint8Array(Buffer.from(text('windows-1255').replace('ש', '\xf9'), 'latin1')))).toEqual({ name: 'ש' });
    const little = Buffer.from(`\ufeff${text('UTF-16')}`, 'utf16le');
    expect(await name(new Uint8Array(little))).toEqual({ name: 'ש' });
    expect(await name(new Uint8Array(Buffer.from(little).swap16()))).toEqual({ name: 'ש' });
    await expect(read(text('klingon'))).rejects.toThrow('The encoding klingon is not supported');
  });
});

describe('KML files (Potlatch 3 KmlImporter)', () => {
  const kml = (geometry: string) => read(`<kml xmlns="http://www.opengis.net/kml/2.2"><Document><Folder><Placemark><name>N</name><description> D </description>${geometry}</Placemark></Folder></Document></kml>`);
  const tags = { name: 'N', description: 'D' };
  const ring = (at: string) => `<LinearRing><coordinates>${at}</coordinates></LinearRing>`;

  it('give points and lines, with coordinates separated by any white space', async () => {
    const { gps, points, ways } = await kml('<Point><coordinates>35.5,31.5,0</coordinates></Point><LineString><coordinates>\n1,2,0\n\t3,4,0  5,6\n x,y </coordinates></LineString>');
    expect(gps).toBe(false);
    expect(points).toEqual([[31.5, 35.5, tags]]);
    expect(ways).toEqual([{ tags, at: [[2, 1], [4, 3], [6, 5]], area: false }]);
  });

  it('give closed ways for rings, polygons and lines that end where they start', async () => {
    const closed = { tags, at: [[0, 0], [0, 1], [1, 1], [0, 0]], area: true };
    expect((await kml(`${ring('0,0 1,0 1,1')}<Polygon><outerBoundaryIs>${ring('0,0 1,0 1,1 0,0')}</outerBoundaryIs></Polygon>`)).ways).toEqual([closed, closed]);
    expect((await kml('<LineString><coordinates>0,0 1,0 1,1 0,0</coordinates></LineString>')).ways).toEqual([closed]);
    expect((await kml('<LineString><coordinates>0,0 1,0 0,0</coordinates></LineString>')).ways[0].at).toHaveLength(3);
  });

  it('give a multipolygon for a polygon with holes, and all geometries of a MultiGeometry', async () => {
    const { ways, relations } = await kml(`<MultiGeometry><Polygon><outerBoundaryIs>${ring('0,0 9,0 9,9 0,0')}</outerBoundaryIs><innerBoundaryIs>${ring('1,1 2,1 2,2 1,1')}</innerBoundaryIs><innerBoundaryIs>${ring('1,1')}</innerBoundaryIs></Polygon><Point><coordinates>1,1</coordinates></Point></MultiGeometry>`);
    expect(ways.map(w => w.tags)).toEqual([{}, {}]);
    expect(relations).toEqual([{ tags: { ...tags, type: 'multipolygon' }, members: [['way', 'outer'], ['way', 'inner']] }]);
  });
});

describe('OSM files (Potlatch 3 OsmImporter)', () => {
  it('give their objects with new ids, and say which ones the file deletes', async () => {
    const { graph, points, ways, relations, deleted } = await read(`<osm version="0.6">
      <node id="1" lat="1" lon="1"/><node id="2" lat="2" lon="2"/><node id="-3" lat="3" lon="3"><tag k="shop" v="${'x'.repeat(300)}"/><tag/></node>
      <node id="4" lat="4" lon="4" action="delete"/><node id="5" visible="false"/><node id="6"/>
      <way id="1"><nd ref="1"/><nd ref="2"/><nd ref="99"/><tag k="highway" v="track"/></way><way id="2"><nd ref="1"/></way>
      <relation id="1"><member type="way" ref="1" role="a"/><member type="relation" ref="2"/><member type="node" ref="99" role=""/><member type="area" ref="1"/><tag k="type" v="route"/></relation><relation id="2"/></osm>`);
    expect(points).toEqual([[3, 3, { shop: 'x'.repeat(255), '': '' }], [4, 4, {}]]);
    expect(deleted).toEqual([4]);
    expect(ways).toEqual([{ tags: { highway: 'track' }, at: [[1, 1], [2, 2]], area: false }]);
    expect(relations).toEqual([{ tags: { type: 'route' }, members: [['way', 'a'], ['relation', '']] }, { tags: {}, members: [] }]);
    expect([...graph.nodes.keys(), ...graph.ways.keys(), ...graph.relations.keys()].every(id => id < 0)).toBe(true);
  });

  it('can have the positions in the ways, as Overpass "out geom" writes, or be a file with changes', async () => {
    const geom = await read('<osm><way id="1"><nd ref="1" lat="1" lon="1"/><nd ref="2" lat="2" lon="2"/></way><way id="2"><nd ref="2" lat="2" lon="2"/><nd ref="3" lat="3" lon="3"/></way></osm>');
    expect([geom.graph.nodes.size, geom.ways.length]).toEqual([3, 2]);
    const change = await read('<osmChange><create><node id="-1" lat="1" lon="1"/></create><modify><node id="2" lat="2" lon="2"/></modify><delete><way id="4"><nd ref="3"/><nd ref="2"/></way><node id="3" lat="3" lon="3"/><node id="5"/></delete></osmChange>');
    expect([change.points.map(p => p[0]), change.ways[0].at, change.deleted]).toEqual([[1], [[3, 3], [2, 2]], [3, 'way']]);
  });
});

describe('Files with vector data', () => {
  it('in a zip file are read together, without other files', async () => {
    const { gps, ways } = await read(zip({ 'a.osm': '<osm><node id="1" lat="1" lon="1"/><node id="2" lat="2" lon="2"/></osm>', 'B.OSM': '<osm><way id="1"><nd ref="1"/><nd ref="2"/></way></osm>', 'c.gpx': GPX, 'photo.jpg': 'x', '__MACOSX/a.osm': 'x' }));
    expect([gps, ways.length]).toEqual([false, 3]);
    expect((await read(zip({ 'c.gpx': GPX }))).gps).toBe(true);
  });

  it('that cannot be read say why', async () => {
    await expect(read('<html></html>')).rejects.toThrow('It is not a GPX, KML or OSM file, or is broken');
    await expect(read('<gpx><trk>')).rejects.toThrow('It is not a GPX, KML or OSM file, or is broken');
    await expect(read(zip({ 'a.gpx': GPX, 'b.kml': '<kml>' }))).rejects.toThrow('b.kml is not a GPX, KML or OSM file, or is broken');
    await expect(read(zip({ 'a.txt': 'x' }))).rejects.toThrow('The zip file has no GPX, KML or OSM file');
    await expect(read('<gpx/>')).rejects.toThrow('It has nothing to show');
  });
});

describe('Layers (Potlatch 3 Map.addLayer)', () => {
  let changes = 0;
  const loaded: string[] = [];
  let layers: Layers;
  const add = (name: string, text: string, tolerance: number | null = null) => layers.add(name, '', vectorFiles(bytes(text)), tolerance);
  beforeAll(async () => {
    layers = new Layers(async url => {
      if (url === 'broken.css') throw new Error('HTTP 404');
      loaded.push(url);
      return new RuleSet();
    }, () => { changes++; });
    await add('a.gpx', GPX);
    await add('b.osm', '<osm><node id="1" lat="1" lon="2"/><node id="2" lat="-3" lon="4"/></osm>');
    await add('a.gpx', GPX);
    await add('a.gpx', GPX);
  });

  it('are drawn as GPS tracks if the file is a GPX file, and get different names', () => {
    expect(layers.list.map(l => [l.name, l.style, l.visible])).toEqual([['a.gpx', 'stylesheets/gpx.css', true], ['b.osm', 'stylesheets/potlatch.css', true], ['a.gpx (2)', 'stylesheets/gpx.css', true], ['a.gpx (3)', 'stylesheets/gpx.css', true]]);
    expect(changes).toBe(4);
    const nodes = layers.list.map(l => [...l.renderer.graph.nodes.values()]);
    expect(extent([nodes[1]])).toEqual({ west: 2, south: -3, east: 4, north: 1 });
    expect(extent(nodes)).toEqual({ west: -35.3, south: -31.3, east: 35.25, north: 31.5 });
  });

  it('can be renamed to a name that is not used, hidden, drawn differently and deleted', async () => {
    const [first, second] = layers.list;
    expect([layers.rename(first, ' Trip '), layers.rename(second, 'Trip'), layers.rename(second, ' ')]).toEqual(['Trip', 'b.osm', 'b.osm']);
    layers.setVisible(second, false);
    await layers.setStyle(second, 'other.css');
    await expect(layers.setStyle(second, 'broken.css')).rejects.toThrow('HTTP 404');
    expect([second.visible, second.style, loaded.at(-1)]).toEqual([false, 'other.css', 'other.css']);
    layers.remove(first);
    expect(layers.list.map(l => l.name)).toEqual(['b.osm', 'a.gpx (2)', 'a.gpx (3)']);
    expect(changes).toBe(7);
  });

  it('give the object under the mouse, from the highest layer shown whose objects can be selected or from all', () => {
    const [low, mid, high] = layers.list;
    const [node] = low.renderer.graph.nodes.values();
    const way = [...mid.renderer.graph.ways.values()][0];
    low.renderer.hitTest = () => node;
    mid.renderer.hitTest = () => way.nodes[0];
    high.renderer.hitTest = () => null;
    const at = (all: boolean) => layers.objectAt(1, 1, all);
    expect([at(false), at(true)]).toEqual([null, { entity: way, layer: mid }]);
    layers.setSelectable(low, true);
    expect(at(false)).toBeNull();
    layers.setVisible(low, true);
    expect([at(false), at(true)]).toEqual([{ entity: node, layer: low }, { entity: node, layer: low }]);
    layers.setSelectable(mid, true);
    layers.setSelectable(low, false);
    expect(at(false)).toEqual({ entity: way, layer: mid });
    changes = 0;
    layers.hover(at(false));
    layers.hover(at(false));
    expect([mid.renderer.selection.hover, changes]).toEqual([way, 1]);
    layers.hover({ entity: node, layer: low });
    expect([mid.renderer.selection.hover, low.renderer.selection.hover]).toEqual([null, node]);
    layers.hover(null);
    expect([low.renderer.selection.hover, changes]).toEqual([null, 3]);
  });

  it('can be simplified, except tagged nodes and areas that would vanish', async () => {
    const nodes = [[0, 0], [0, 0.001], [0, 0.002], [0, 0.003], [0, 0.0010001]].map(([lat, lon], i) => `<node id="${i}" lat="${lat}" lon="${lon}">${i === 2 ? '<tag k="barrier" v="gate"/>' : ''}</node>`).join('');
    const way = (id: number, refs: number[]) => `<way id="${id}">${refs.map(r => `<nd ref="${r}"/>`).join('')}</way>`;
    await add('c.osm', `<osm>${nodes}${way(1, [0, 1, 2, 3])}</osm>`, 0.00005);
    const { graph } = layers.list.at(-1)!.renderer;
    expect([[...graph.ways.values()][0].nodes.map(n => n.lon), graph.nodes.size]).toEqual([[0, 0.002, 0.003], 4]);
    await add('d.osm', '<osm><node id="1" lat="0" lon="0"/><node id="2" lat="0" lon="0.00001"/><node id="3" lat="0.00001" lon="0"/>' + way(1, [1, 2, 3, 1]) + '</osm>', 0.00005);
    expect([...layers.list.at(-1)!.renderer.graph.ways.values()][0].nodes).toHaveLength(4);
  });
});
