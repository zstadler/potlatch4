import { BACKGROUNDS } from './map/backgrounds';
import { MapView } from './map/mapview';
import { loadNestedCSS, RuleSet } from './mapcss/ruleset';
import { fetchMap, type BBox } from './osm/api';
import { Box, FetchSet } from './osm/fetchset';
import { Entity, Graph } from './osm/model';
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

const params = new URLSearchParams(location.search);
const statusEl = document.getElementById('status')!;
const infoEl = document.getElementById('info')!;
const bgSelect = document.getElementById('background') as HTMLSelectElement;
const styleSelect = document.getElementById('stylesheet') as HTMLSelectElement;
const dimBox = document.getElementById('dim') as HTMLInputElement;

const graph = new Graph();
const renderer = new Renderer(graph);
const background = BACKGROUNDS.find(b => b.id === params.get('bg')) ?? BACKGROUNDS[0];
const view = new MapView(document.getElementById('map')!, renderer, {
  lat: Number(params.get('lat') ?? 31.7770),
  lon: Number(params.get('lon') ?? 35.2165),
  zoom: Number(params.get('zoom') ?? 17)
}, background);
let fetchSet = new FetchSet();
let pending = 0;
let styleError = '';
let lastStatus = '';

/** Show a status message, after any stylesheet error so that it stays visible. */
function status(text: string): void {
  lastStatus = text;
  statusEl.textContent = styleError ? `${styleError} | ${text}` : text;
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
  if (view.zoom < MIN_DATA_ZOOM) { status(`Zoom in to ${MIN_DATA_ZOOM} to load data`); return; }
  const views = viewBoxes().map(b => Box.fromBbox(b.west, b.south, b.east, b.north));
  if (graph.ways.size > MAX_WAYS) {
    const sel = renderer.selection.selected;
    graph.purgeOutside(viewBoxes(), new Set(sel ? [sel] : []));
    fetchSet = new FetchSet();
    for (const v of views) fetchSet.add(v);
    renderer.invalidate();
    view.redraw();
  }
  const boxes = force ? views : views.flatMap(v => fetchSet.getBoxes(v, MAX_BBOXES));
  await Promise.all(boxes.map(box => loadBox(box)));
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
  status('Loading data...');
  try {
    graph.loadJSON(await fetchMap(bbox));
    fetchSet.add(Box.fromBbox(bbox.west, bbox.south, bbox.east, bbox.north));
    renderer.invalidate();
    view.redraw();
    status(`${graph.ways.size} ways, ${graph.nodes.size} nodes loaded`);
  } catch (e) {
    status(`Load failed: ${(e as Error).message}`);
  } finally {
    pending--;
  }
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
view.onSelect = showInfo;

const ready = (async () => {
  const fixture = params.get('fixture');
  const stylesheet = loadStylesheet(styleSelect.value);
  if (!fixture) view.map.on('moveend', () => loadData());
  await stylesheet;
  if (fixture) {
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
    const check = () => (pending === 0 && view.map.loaded() && view.map.areTilesLoaded() ? resolve() : setTimeout(check, 100));
    check();
  }))
};
