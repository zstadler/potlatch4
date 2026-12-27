import { existsSync, readFileSync } from 'node:fs';
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import { beforeAll, describe, expect, it } from 'vitest';
import { UndoStack } from '../src/osm/actions';
import { Graph, Node, Way } from '../src/osm/model';
import { changeFeature, loadMapFeatures, MapFeatures } from '../src/presets/mapfeatures';

Object.assign(globalThis, { DOMParser, XMLSerializer });

/** Read a file from public/, as the app fetches it. */
async function readPublic(url: string): Promise<string> {
  return readFileSync(new URL(`../public/${url}`, import.meta.url), 'utf8');
}

/** Map features from a string, with `files` to include. */
async function parse(xml: string, files: Record<string, string> = {}): Promise<MapFeatures> {
  return loadMapFeatures('root.xml', async url => (url === 'root.xml' ? xml : files[url]));
}

/** A node with tags. */
function node(tags: Record<string, string>): Node {
  return new Node(-1, 0, 0, tags);
}

describe('The map features file (Potlatch 3 map_features.xml)', () => {
  let mf: MapFeatures;
  beforeAll(async () => {
    mf = await loadMapFeatures('map_features.xml', readPublic);
  });

  it('loads the main file and the files it includes', () => {
    expect(mf.features).toHaveLength(244);
    expect(mf.features[0].name).toBe('Motorway');
    expect(mf.features.some(f => f.name === 'Fire station')).toBe(true);
  });

  it('has every icon it names', () => {
    const images = mf.features.map(f => f.image).filter(i => i !== null);
    expect(images.length).toBeGreaterThan(100);
    for (const image of images) expect(existsSync(new URL(`../public/${image}`, import.meta.url)), image!).toBe(true);
  });

  it('matches each feature to an object with its tags and parents, unless an earlier feature matches it first', () => {
    const earlier: string[] = [];
    for (const f of mf.features) {
      const entity = node(Object.fromEntries(f.tags.map(t => [t.k, t.v === '*' ? 'yes' : t.v])));
      for (const w of f.withins) for (let i = 0; i < (w.minimum || 1); i++) entity.parents.add(new Way(-10 - i, { [w.k]: w.v ?? 'yes' }));
      expect(f.matches(entity), f.name!).toBe(true);
      const found = mf.findMatchingFeature(entity)!;
      if (found !== f) earlier.push(`${f.name}: ${found.name}`);
    }
    expect(earlier).toEqual(['Aerodrome: Airport', 'Bus station: Bus station',
      'School: School', 'Supermarket: Supermarket', 'Place of worship: Place of Worship', 'Hospital: Hospital', 'Museum: Museum', 'Zoo: Zoo']);
  });

  it('recognises nothing in an object without tags', () => {
    expect(mf.findMatchingFeature(node({}))).toBeNull();
  });

  it('has editors for its inputs, and every choice and route icon', () => {
    const inputs = new Set(mf.features.flatMap(f => f.inputs));
    expect(inputs.size).toBeGreaterThan(100);
    expect(new Set([...inputs].map(i => i.type))).toEqual(new Set(['freetext', 'checkbox', 'choice', 'slider', 'number', 'speed', 'route', 'turn']));
    for (const icon of [...inputs].flatMap(i => [...i.choices.map(c => c.icon), i.icon?.image ?? null]).filter(i => i !== null)) {
      expect(existsSync(new URL(`../public/${icon}`, import.meta.url)), icon!).toBe(true);
    }
  });

  it('gives tracks a track type with a picture for each grade', () => {
    const track = mf.findMatchingFeature(node({ highway: 'track' }))!;
    const input = track.inputs.find(i => i.key === 'tracktype')!;
    expect([track.name, input.type, input.presence, input.category]).toEqual(['Track', 'choice', 'always', 'Details']);
    expect(input.choices.map(c => `${c.value} ${c.icon}`)).toEqual([1, 2, 3, 4, 5].map(g => `grade${g} features/tracktype__grade${g}.png`));
  });

  it('offers the categories with features of each type, in its order, an area also offering line features', () => {
    const names = (type: 'point' | 'line' | 'area' | 'relation') => mf.categoriesForType(type).map(c => c.category.name);
    expect(mf.categories.map(c => c.name).slice(0, 3)).toEqual(['Roads', 'Paths', 'Shopping']);
    expect(names('line').slice(0, 2)).toEqual(['Roads', 'Paths']);
    expect(names('area')).toEqual(expect.arrayContaining(['Roads', 'Buildings', 'Landuse']));
    expect(names('point')[0]).toBe('Shopping');
    const roads = mf.categoriesForType('line')[0].features.map(f => f.name);
    expect(roads.slice(0, 2)).toEqual(['Motorway', 'Motorway link']);
    expect(mf.categoriesForType('area')[0].features.map(f => f.name)).toEqual(expect.arrayContaining(roads));
  });

  it('recognises railway spurs and sidings', () => {
    expect(mf.findMatchingFeature(node({ railway: 'rail', service: 'spur' }))?.name).toBe('Railway spur');
    expect(mf.findMatchingFeature(node({ railway: 'rail', service: 'siding' }))?.name).toBe('Railway siding');
    expect(mf.findMatchingFeature(node({ railway: 'rail' }))?.name).toBe('Railway line');
  });
});

describe('Map features (Potlatch 3 MapFeatures and Feature)', () => {
  it('puts included files in place of their include elements, in order', async () => {
    const mf = await parse('<mapFeatures><feature name="A"/><include file="b.xml"/><feature name="D"/></mapFeatures>',
      { 'b.xml': '<featureGroup><feature name="B"/><include file="c.xml"/></featureGroup>', 'c.xml': '<feature name="C"/>' });
    expect(mf.features.map(f => f.name)).toEqual(['A', 'B', 'C', 'D']);
  });

  it('fails on a file that is not XML', async () => {
    await expect(parse('<mapFeatures><feature></mapFeatures>')).rejects.toThrow();
  });

  it('matches values, "*", and vmatch as "*" or a whole-value regular expression', async () => {
    const mf = await parse(`<mapFeatures>
      <feature name="Route"><tag k="type" v="route"/><tag k="route" v="hiking" vmatch="hiking|foot"/></feature>
      <feature name="Any"><tag k="barrier" v="wall" vmatch="*"/></feature>
      <feature name="Named"><tag k="name" v="*"/></feature></mapFeatures>`);
    const name = (tags: Record<string, string>) => mf.findMatchingFeature(node(tags))?.name ?? null;
    expect(name({ type: 'route', route: 'foot' })).toBe('Route');
    expect(name({ type: 'route', route: 'hiking' })).toBe('Route');
    expect(name({ type: 'route', route: 'hikingx' })).toBeNull();
    expect(name({ type: 'route', route: 'xfoot' })).toBeNull();
    expect(name({ barrier: 'fence' })).toBe('Any');
    expect(name({ name: 'A' })).toBe('Named');
    expect(name({ type: 'route' })).toBeNull();
  });

  it('counts the parents a feature needs within, by type, key, value and role', async () => {
    const mf = await parse(`<mapFeatures>
      <feature name="Intersection"><within entity="way" k="highway" minimum="2"/></feature>
      <feature name="Crossing"><tag k="highway" v="crossing"/><within entity="way" k="highway"/></feature>
      <feature name="Stop"><tag k="public_transport" v="stop_position"/><within entity="relation" k="type" v="route" role="stop"/></feature>
    </mapFeatures>`);
    const g = new Graph();
    const crossing = node({ highway: 'crossing' });
    expect(mf.findMatchingFeature(crossing)).toBeNull();
    crossing.parents.add(new Way(-2, { railway: 'rail' }));
    expect(mf.findMatchingFeature(crossing)).toBeNull();
    crossing.parents.add(new Way(-3, { highway: 'path' }));
    expect(mf.findMatchingFeature(crossing)?.name).toBe('Crossing');
    crossing.parents.add(new Way(-4, { highway: 'path' }));
    expect(mf.findMatchingFeature(crossing)?.name).toBe('Intersection');

    const stop = node({ public_transport: 'stop_position' });
    const other = g.createRelation({ type: 'route_master' }, [{ type: 'node', ref: -1, role: 'stop' }], () => {});
    const platform = g.createRelation({ type: 'route' }, [{ type: 'node', ref: -1, role: 'platform' }], () => {});
    const route = g.createRelation({ type: 'route' }, [{ type: 'node', ref: -1, role: 'stop' }], () => {});
    stop.parents.add(other);
    stop.parents.add(platform);
    expect(mf.findMatchingFeature(stop)).toBeNull();
    stop.parents.add(route);
    expect(mf.findMatchingFeature(stop)?.name).toBe('Stop');
  });

  it('gives points for the point palette an icon of their own, or else the usual one, unless they are not for it', async () => {
    const mf = await parse(`<mapFeatures>
      <feature name="A"><point/><icon image="a.png" dnd="a24.png"/></feature><feature name="B"><point draganddrop="yes"/><icon image="b.png"/></feature>
      <feature name="C"><point draganddrop="no"/></feature><feature name="D"><line/></feature></mapFeatures>`);
    expect(mf.features.map(f => [f.name, f.dragImage, f.isDraggable])).toEqual([['A', 'a24.png', true], ['B', 'b.png', true], ['C', null, false], ['D', null, false]]);
  });

  it('fills in the icon text with the first key with a value, escaped, and leaves out an empty "()"', async () => {
    const mf = await parse(`<mapFeatures><feature name="Station"><icon image="features/a.png">
      <font size="14pt"><b>\${name|operator}</b></font> (\${ref})<br/>\${missing}</icon></feature></mapFeatures>`);
    const f = mf.features[0];
    const html = (tags: Record<string, string>) => f.htmlDetails(node(tags)).replace(/\s+/g, ' ').trim();
    expect(html({ operator: 'A & B' })).toBe('<font size="14pt"><b>A &amp; B</b></font> <br/>');
    expect(html({ name: '<i>N</i>', operator: 'O', ref: '7' })).toBe('<font size="14pt"><b>&lt;i&gt;N&lt;/i&gt;</b></font> (7)<br/>');
    expect(f.image).toBe('features/a.png');
  });

  it('collects the inputs of input sets, also nested, and sorts them by priority, subcategory and name', async () => {
    const mf = await parse(`<mapFeatures>
      <inputSet id="names"><input type="freetext" key="name" name="name"/><inputSet ref="more"/></inputSet>
      <inputSet id="more"><input type="freetext" key="b" name="Beta" subcategory="Sub" priority="highest"/><input type="other" key="r" name="Other"/></inputSet>
      <feature name="A"><inputSet ref="names"/><inputSet ref="missing"/>
        <input type="checkbox" key="c" name="Alpha" priority="low"/><input type="number" key="h" name="High" priority="high"/></feature>
      <feature name="B"><inputSet ref="names"/></feature></mapFeatures>`);
    const [a, b] = mf.features;
    expect(a.inputs.map(i => `${i.name} ${i.sortOrder}`)).toEqual(['High 19', 'name 16', 'Alpha 13', 'Beta 10']);
    expect(b.inputs[0]).toBe(a.inputs[1]);
  });

  it('reads an input\'s attributes, choices and presence on the Basic tab', async () => {
    const mf = await parse(`<mapFeatures><feature name="A">
      <input type="choice" key="oneway" name="Oneway" category="Restrictions" description="Oneway roads" presence="always">
        <choice value="yes" match="yes|true|1" text="One way" description="Forwards" icon="o.png"/><choice value="no" text="Two way"/></input>
      <input type="number" key="lanes" name="Lanes" minimum="1"/>
      <input type="freetext" key="note" name="Note" presence="withCategory" category="Details"/></feature></mapFeatures>`);
    const [lanes, note, oneway] = mf.features[0].inputs;
    expect([oneway.category, oneway.description, oneway.presence, lanes.presence, note.presence]).toEqual(['Restrictions', 'Oneway roads', 'always', 'onTagMatch', 'withCategory']);
    expect(oneway.choices.map(c => `${c.value}|${c.text}|${c.description}|${c.icon}|${c.match?.test('1') ?? null}|${c.match?.test('10') ?? null}`))
      .toEqual(['yes|One way|Forwards|o.png|true|false', 'no|Two way||null|null|null']);
    expect([lanes.attr('minimum', '0'), lanes.attr('maximum', '100')]).toEqual(['1', '100']);
    expect([oneway, lanes, note].map(i => i.isOnBasicTab(node({})))).toEqual([true, false, false]);
    expect([oneway, lanes, note].map(i => i.isOnBasicTab(node({ lanes: '2', note: 'x' })))).toEqual([true, true, false]);
  });

  it('lists an object\'s places in the relations with an input\'s tags, by description, on the Basic tab when it has any', async () => {
    const mf = await parse(`<mapFeatures><feature name="A"><input type="route" name="Walks">
      <match k="type" v="route"/><match k="route" v="hiking|foot"/><icon image="r.png" background="red"><b>\${ref}</b></icon></input></feature></mapFeatures>`);
    const [walks] = mf.features[0].inputs;
    const graph = new Graph();
    const { addAction } = new UndoStack();
    const n = graph.createNode({}, 0, 0, addAction);
    const other = graph.createNode({}, 0, 0, addAction);
    const relation = (tags: Record<string, string>, ...roles: string[]) =>
      graph.createRelation(tags, [{ type: 'node', ref: other.id, role: 'x' }, ...roles.map(role => ({ type: 'node' as const, ref: n.id, role }))], addAction);
    relation({ type: 'route', route: 'bus', ref: '1' }, '');
    relation({ type: 'route' }, '');
    expect([walks.memberships(n), walks.isOnBasicTab(n)]).toEqual([[], false]);
    relation({ type: 'route', route: 'foot', ref: '10' }, 'forward', 'backward');
    relation({ type: 'route', route: 'foot', ref: '9' }, '');
    relation({ type: 'route', route: 'hiking', ref: '2' });
    relation({ type: 'route', route: 'foot', ref: '9' }, 'link');
    expect(walks.memberships(n).map(m => `${m.relation.tags.ref} ${m.position} ${m.role}`)).toEqual(['9 1 ', '9 1 link', '10 1 forward', '10 2 backward']);
    expect(walks.isOnBasicTab(n)).toBe(true);
    expect([walks.relationTags, walks.icon]).toEqual([[{ k: 'type', values: ['route'] }, { k: 'route', values: ['hiking', 'foot'] }],
      { image: 'r.png', background: 'red', foreground: null, html: '<b>${ref}</b>' }]);
  });

  it('lists only the places with the role of an input that has one', async () => {
    const mf = await parse(`<mapFeatures><feature name="A"><input type="turn" name="Turns"><match k="type" v="restriction"/><role role="via"/></input></feature></mapFeatures>`);
    const [turns] = mf.features[0].inputs;
    const graph = new Graph();
    const { addAction } = new UndoStack();
    const n = graph.createNode({}, 0, 0, addAction);
    graph.createRelation({ type: 'restriction' }, [{ type: 'node', ref: n.id, role: 'location_hint' }], addAction);
    expect([turns.role, turns.memberships(n), turns.isOnBasicTab(n)]).toEqual(['via', [], false]);
    const r = graph.createRelation({ type: 'restriction' }, [{ type: 'node', ref: n.id, role: 'location_hint' }, { type: 'node', ref: n.id, role: 'via' }], addAction);
    expect([turns.memberships(n), turns.isOnBasicTab(n)]).toEqual([[{ relation: r, position: 1, role: 'via' }], true]);
  });

  it('changes an object to another feature in one undo step, keeping the other tags (Potlatch 3 changeFeatureType)', async () => {
    const mf = await parse(`<mapFeatures>
      <category name="Food" id="food"/><category name="Group" id="group"><category name="Inner" id="inner"/></category>
      <feature name="Cafe"><category>food</category><point/><tag k="amenity" v="cafe"/><tag k="cuisine" v="coffee_shop"/></feature>
      <feature name="Restaurant"><category>food</category><point/><area/><description>Somewhere to eat</description><tag k="amenity" v="restaurant"/>
        <input type="freetext" key="cuisine" name="Cuisine"/></feature>
      <feature name="Wood"><relation/><tag k="type" v="multipolygon"/><tag k="natural" v="wood"/></feature>
      <feature name="Grass"><area/><tag k="landuse" v="grass"/></feature></mapFeatures>`);
    const [cafe, restaurant, wood, grass] = mf.features;
    expect([mf.categories.map(c => c.id), mf.categoriesForType('point').map(c => c.features.length), restaurant.description]).toEqual([['food'], [2], 'Somewhere to eat']);
    const g = new Graph();
    g.loadJSON({ elements: [
      { type: 'node', id: 1, lat: 0, lon: 0, version: 1, tags: { amenity: 'cafe', cuisine: 'coffee_shop', name: 'A' } },
      { type: 'node', id: 2, lat: 0, lon: 0, version: 1, tags: { name: 'B' } },
      { type: 'relation', id: 3, version: 1, tags: { type: 'multipolygon', natural: 'wood' }, members: [] }
    ] } as never);
    const undo = new UndoStack();
    const tags = () => JSON.stringify([g.nodes.get(1)!.tags, g.nodes.get(2)!.tags, g.relations.get(3)!.tags].map(t => Object.fromEntries(Object.entries(t).sort())));
    const before = tags();
    changeFeature(g.nodes.get(1)!, cafe, restaurant, undo.addAction);
    changeFeature(g.nodes.get(2)!, null, cafe, undo.addAction);
    changeFeature(g.relations.get(3)!, wood, grass, undo.addAction);
    const after = tags();
    expect(JSON.parse(after)).toEqual([{ amenity: 'restaurant', cuisine: 'coffee_shop', name: 'A' }, { amenity: 'cafe', cuisine: 'coffee_shop', name: 'B' }, { landuse: 'grass', type: 'multipolygon' }]);
    undo.undo();
    undo.undo();
    undo.redo();
    undo.undo();
    undo.undo();
    expect(tags()).toBe(before);
    expect(undo.canUndo()).toBe(false);
    undo.redo();
    undo.redo();
    undo.redo();
    expect(tags()).toBe(after);
  });

  it('reads elements without their attributes as empty, and a feature without an icon has no icon text', async () => {
    const mf = await parse(`<mapFeatures><category/><feature>
      <tag/><within/><input type="choice"><choice/><match/></input><input/></feature></mapFeatures>`);
    const f = mf.features[0];
    expect([mf.categories, f.tags, f.withins]).toEqual([[{ id: '', name: '' }], [{ k: '', v: '', vmatch: '' }], [{ entity: '', k: '' }]]);
    expect(f.inputs.map(i => [i.type, i.key, i.name, i.choices])).toEqual([['choice', '', '', [{ value: '', text: '', description: '', icon: null, match: null }]]]);
    expect(f.inputs[0].relationTags).toEqual([{ k: '', values: [''] }]);
    expect(f.htmlDetails(node({}))).toBe('');
    await expect(parse('<mapFeatures><include/></mapFeatures>', { '': '<feature name="Included"/>' })).resolves.toMatchObject({ features: [{ name: 'Included' }] });
  });

  it('gives the help page, or the wiki page of the first tag', async () => {
    const mf = await parse(`<mapFeatures>
      <feature name="A"><help>https://example.com/a</help><tag k="amenity" v="cafe"/></feature>
      <feature name="B"><tag k="amenity" v="cafe"/></feature>
      <feature name="C"><tag k="name" v="*"/></feature>
      <feature name="D"/></mapFeatures>`);
    expect(mf.features.map(f => f.helpURL)).toEqual(['https://example.com/a', 'https://wiki.openstreetmap.org/wiki/Tag:amenity=cafe',
      'https://wiki.openstreetmap.org/wiki/Key:name', null]);
  });
});
