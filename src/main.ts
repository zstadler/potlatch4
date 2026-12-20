import { BACKGROUNDS } from './map/backgrounds';
import { MapView, ZOOM_OFFSET } from './map/mapview';
import { loadNestedCSS, RuleSet } from './mapcss/ruleset';
import { fetchEntity, fetchMap, type BBox } from './osm/api';
import { Box, FetchSet } from './osm/fetchset';
import { Entity, Graph, Node, Relation, Way } from './osm/model';
import { Renderer } from './render/renderer';

/** Stylesheets from Potlatch 3's stylesheets.xml that style the main data layer. */
const STYLESHEETS = [
  { name: 'Potlatch', url: 'stylesheets/potlatch.css' },
  { name: 'Wireframe', url: 'stylesheets/wireframe.css' },
  { name: 'Enhanced', url: 'stylesheets/enhanced.css' },
  { name: 'Network', url: 'stylesheets/network.css' },
  { name: 'OpenCycleMap', url: 'stylesheets/opencyclemap.css' }
];
/** Potlatch 3 loads data from zoom 15 (Map.MINSCALE_DATA). */
const MIN_DATA_ZOOM = 15;
/** The OSM API refuses map calls over 0.25 square degrees. */
const MAX_AREA = 0.25;
/** Potlatch 3 fetches at most 3 boxes per move (Connection.MAX_BBOXES)... */
const MAX_BBOXES = 3;
/** ...each enlarged by 5% on every edge (XMLConnection.MARGIN)... */
const MARGIN = 0.05;
/** ...and drops data outside the view once more than 3000 ways are loaded (Connection.MAXWAYS). */
const MAX_WAYS = 3000;
/** Filled multipolygons with more members than this are not downloaded whole. */
const MAX_RELATION_MEMBERS = 500;

const params = new URLSearchParams(location.search);
/** iD and openstreetmap.org keep the view in the address as #map=zoom/lat/lon. */
const hashView = /^#map=([\d.]+)\/(-?[\d.]+)\/(-?[\d.]+)/.exec(location.hash);
/** An object to download, show and select, given as node=, way= or relation= as in iD. */
const target = (['node', 'way', 'relation'] as const).find(t => params.has(t));
const statusEl = document.getElementById('status')!;
const infoEl = document.getElementById('info')!;
const bgSelect = document.getElementById('background') as HTMLSelectElement;
const styleSelect = document.getElementById('stylesheet') as HTMLSelectElement;
const dimBox = document.getElementById('dim') as HTMLInputElement;

const graph = new Graph();
const renderer = new Renderer(graph);
const background = BACKGROUNDS.find(b => b.id === params.get('bg')) ?? BACKGROUNDS[0];
const view = new MapView(document.getElementById('map')!, renderer, {
  lat: Number(hashView?.[2] ?? params.get('lat') ?? 31.7770),
  lon: Number(hashView?.[3] ?? params.get('lon') ?? 35.2165),
  zoom: Number(hashView?.[1] ?? params.get('zoom') ?? 17)
}, background);
let fetchSet = new FetchSet();
let pending = 0;
let styleError = '';
let lastStatus = '';
/** Relations downloaded whole, so that they are not fetched again. */
const completed = new Set<number>();

/** Show a status message, after any stylesheet error so that it stays visible. */
function status(text: string): void {
  lastStatus = text;
  statusEl.textContent = styleError ? `${styleError} | ${text}` : text;
}

/** Show whether the user must zoom in to download, or downloads are pending, as Potlatch 3 does. */
function dataStatus(): void {
  status(pending > 0 ? 'Downloading...' : view.zoom < MIN_DATA_ZOOM ? 'Zoom in to download' : '');
}

/** Fetch a stylesheet file, failing on HTTP errors rather than parsing an error page. */
async function fetchText(url: string): Promise<string> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.text();
}

/** Load and apply a stylesheet. On failure the previous stylesheet stays and the status bar says why. */
async function loadStylesheet(url: string): Promise<void> {
  try {
    const css = await loadNestedCSS(url, fetchText);
    const rs = new RuleSet();
    rs.parse(css);
    renderer.setRuleset(rs);
    styleError = '';
    view.redraw();
  } catch (e) {
    styleError = `Stylesheet failed to load: ${(e as Error).message}`;
    status(lastStatus);
  }
}

/** The visible area as boxes within -180..180 longitude, split in two where it crosses the antimeridian. */
function viewBoxes(): BBox[] {
  const b = view.bounds();
  const south = Math.max(b.south, -90);
  const north = Math.min(b.north, 90);
  const width = b.east - b.west;
  if (width >= 360) return [{ west: -180, south, east: 180, north }];
  const west = ((b.west + 180) % 360 + 360) % 360 - 180;
  const east = west + width;
  if (east <= 180) return [{ west, south, east, north }];
  return [{ west, south, east: 180, north }, { west: -180, south, east: east - 360, north }];
}

/** Load OSM data for the parts of the visible area not yet downloaded (Potlatch 3 XMLConnection.loadBbox). */
async function loadData(force = false): Promise<void> {
  if (view.zoom < MIN_DATA_ZOOM) { dataStatus(); return; }
  const views = viewBoxes().map(b => Box.fromBbox(b.west, b.south, b.east, b.north));
  if (graph.ways.size > MAX_WAYS) {
    const sel = renderer.selection.selected;
    const keep = new Set<Entity>(sel ? [sel] : []);
    for (const id of completed) {
      const ways = memberWays(graph.relations.get(id)!);
      if (ways.some(w => overlaps(w, viewBoxes()))) for (const w of ways) keep.add(w);
    }
    graph.purgeOutside(viewBoxes(), keep);
    for (const id of completed) if (!isComplete(graph.relations.get(id)!)) completed.delete(id);
    fetchSet = new FetchSet();
    for (const v of views) fetchSet.add(v);
    renderer.invalidate();
    view.redraw();
  }
  const boxes = force ? views : views.flatMap(v => fetchSet.getBoxes(v, MAX_BBOXES));
  if (boxes.length === 0) dataStatus();
  await Promise.all(boxes.map(box => loadBox(box)));
  await completeRelations();
}

/** Loaded member ways of a relation. */
function memberWays(rel: Relation): Way[] {
  return rel.members.flatMap(m => (m.type === 'way' && graph.ways.has(m.ref) ? [graph.ways.get(m.ref)!] : []));
}

/** Whether all member ways of a relation are loaded. */
function isComplete(rel: Relation): boolean {
  return rel.members.every(m => m.type !== 'way' || graph.ways.has(m.ref));
}

/** Whether a way's bounding box overlaps any of `boxes`. */
function overlaps(w: Way, boxes: BBox[]): boolean {
  const lons = w.nodes.map(n => n.lon);
  const lats = w.nodes.map(n => n.lat);
  return w.nodes.length > 0 && boxes.some(b => Math.max(...lons) >= b.west && Math.min(...lons) <= b.east && Math.max(...lats) >= b.south && Math.min(...lats) <= b.north);
}

/**
 * Download whole the multipolygons that the stylesheet fills and that reach into the view with members
 * missing, since only closed rings can be filled.
 */
async function completeRelations(): Promise<void> {
  const boxes = viewBoxes();
  const wanted = [...graph.relations.values()].filter(r => r.tags.type === 'multipolygon' && !completed.has(r.id) && !isComplete(r)
    && r.members.length <= MAX_RELATION_MEMBERS && memberWays(r).some(w => overlaps(w, boxes)) && renderer.fillsArea(r, view.zoom));
  await Promise.all(wanted.map(r => loadEntity('relation', r.id)));
}

/** Download one entity with everything it needs to be drawn. */
async function loadEntity(type: 'node' | 'way' | 'relation', id: number): Promise<void> {
  if (type === 'relation') completed.add(id);
  pending++;
  dataStatus();
  try {
    graph.loadJSON(await fetchEntity(type, id));
    renderer.invalidate();
    view.redraw();
  } catch (e) {
    status(`Load failed: ${(e as Error).message}`);
    return;
  } finally {
    pending--;
  }
  dataStatus();
}

/** Nodes that make up an entity, for zooming to it. */
function entityNodes(e: Entity): Node[] {
  if (e instanceof Node) return [e];
  if (e instanceof Way) return e.nodes;
  if (e instanceof Relation) return e.members.flatMap(m => {
    const member = m.type === 'relation' ? undefined : graph.entity(m.type, m.ref);
    return member ? entityNodes(member) : [];
  });
  return [];
}

/** Keep the view in the address as #map=zoom/lat/lon, with the precision openstreetmap.org uses. */
function updateHash(): void {
  const c = view.map.getCenter();
  const zoom = view.map.getZoom() + ZOOM_OFFSET;
  const precision = Math.max(0, Math.ceil(Math.log10(2 ** zoom)));
  history.replaceState(null, '', `#map=${Number(zoom.toFixed(2))}/${c.lat.toFixed(precision)}/${c.lng.toFixed(precision)}`);
}

/** Fetch one box enlarged by MARGIN on each edge, and record it as downloaded. */
async function loadBox(box: Box): Promise<void> {
  const xmargin = (box.right - box.left) * MARGIN;
  const ymargin = (box.top - box.bottom) * MARGIN;
  const bbox: BBox = {
    west: Math.max(box.left - xmargin, -180), south: Math.max(box.bottom - ymargin, -90),
    east: Math.min(box.right + xmargin, 180), north: Math.min(box.top + ymargin, 90)
  };
  if ((bbox.east - bbox.west) * (bbox.north - bbox.south) > MAX_AREA) { status('Area too large to load'); return; }
  pending++;
  dataStatus();
  try {
    graph.loadJSON(await fetchMap(bbox));
    fetchSet.add(Box.fromBbox(bbox.west, bbox.south, bbox.east, bbox.north));
    renderer.invalidate();
    view.redraw();
  } catch (e) {
    status(`Load failed: ${(e as Error).message}`);
    return;
  } finally {
    pending--;
  }
  dataStatus();
}

/** Show the selected entity's tags. */
function showInfo(entity: Entity | null): void {
  if (!entity) { infoEl.style.display = 'none'; return; }
  const lines = [`${entity.type} ${entity.id} v${entity.version}`, ...Object.entries(entity.tags).map(([k, v]) => `${k}=${v}`)];
  infoEl.textContent = lines.join('\n');
  infoEl.style.display = 'block';
}

for (const b of BACKGROUNDS) bgSelect.add(new Option(b.name, b.id, false, b === background));
bgSelect.onchange = () => view.setBackground(BACKGROUNDS.find(b => b.id === bgSelect.value)!);
for (const s of STYLESHEETS) styleSelect.add(new Option(s.name, s.url, false, s.name === (params.get('style') ?? 'Potlatch')));
styleSelect.onchange = () => loadStylesheet(styleSelect.value);
dimBox.checked = params.get('dim') === '1';
dimBox.onchange = () => view.setDimming(dimBox.checked);
view.setDimming(dimBox.checked);
document.getElementById('load')!.onclick = () => loadData(true);
const fullscreenButton = document.getElementById('fullscreen')!;
fullscreenButton.hidden = !document.fullscreenEnabled;
fullscreenButton.onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen());
view.onSelect = showInfo;

/** Labels are drawn on a canvas, which does not wait for web fonts, so redraw once all DejaVu faces have loaded. */
const fonts = Promise.all(['', 'bold ', 'italic ', 'italic bold '].map(f => document.fonts.load(`${f}12px DejaVu`))).then(() => view.redraw());

const ready = (async () => {
  await fonts;
  const fixture = params.get('fixture');
  const stylesheet = loadStylesheet(styleSelect.value);
  if (!fixture) view.map.on('moveend', () => loadData());
  view.map.on('moveend', updateHash);
  await stylesheet;
  if (target && !fixture) {
    const id = Number(params.get(target));
    await loadEntity(target, id);
    const entity = graph.entity(target, id);
    const nodes = entity ? entityNodes(entity) : [];
    if (!hashView && nodes.length > 0) {
      const lons = nodes.map(n => n.lon);
      const lats = nodes.map(n => n.lat);
      view.map.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]], { padding: 50, maxZoom: 18 - ZOOM_OFFSET, duration: 0 });
    } else {
      await loadData();
    }
    view.select(entity ?? null);
  } else if (fixture) {
    graph.loadJSON(await (await fetch(fixture)).json());
    renderer.invalidate();
    view.redraw();
    status(`${graph.ways.size} ways, ${graph.nodes.size} nodes loaded from fixture`);
  } else {
    await loadData();
  }
  const select = params.get('select');
  if (select) {
    const [type, id] = select.split('/');
    view.select(graph.entity(type as 'way', Number(id)) ?? null);
  }
})();

/** Test hook: resolves when the stylesheet and data are loaded and the map is idle. */
(window as unknown as { p4: unknown }).p4 = {
  view, graph, renderer,
  ready: () => ready.then(() => new Promise<void>(resolve => {
    const check = () => (pending === 0 && view.map.loaded() && view.map.areTilesLoaded() && view.drawn ? resolve() : setTimeout(check, 100));
    check();
  }))
};
