import { LngLat } from 'maplibre-gl';
import { EditController, NoSelection } from './edit/controller';
import { apiKeyName, availableBackgrounds, BACKGROUNDS, defaultApiKey, INDEX_IDS, INDEX_URL, ownBackgrounds, parseIndex, setApiKey, setOwnBackgrounds, storedApiKey, type Background } from './map/backgrounds';
import { ApplyChangesAction, download, findProblems, realChanges, type Change, type Problem } from './layers/changes';
import { extent, Layers } from './layers/layers';
import { MapView, ZOOM_OFFSET } from './map/mapview';
import { loadNestedCSS, RuleSet } from './mapcss/ruleset';
import { fetchEntity, fetchMany, fetchMap, SERVERS, type BBox } from './osm/api';
import { logout, storedToken } from './osm/auth';
import { UndoStack } from './osm/actions';
import { Box, FetchSet } from './osm/fetchset';
import { Entity, Graph, Node, Relation, Way, type JsonElement } from './osm/model';
import { Uploader } from './osm/save';
import { loadMapFeatures } from './presets/mapfeatures';
import { Renderer } from './render/renderer';
import { editBackgrounds } from './ui/backgroundsdialog';
import { showHelp } from './ui/helpdialog';
import { showHistory } from './ui/historydialog';
import { showLayers } from './ui/layersdialog';
import { AFAR_STORE, ask, SaveManager } from './ui/savedialog';
import { SaveReminder } from './ui/savereminder';
import { TagViewer } from './ui/tagviewer';
import { Toolbox } from './ui/toolbox';

/** Stylesheets from Potlatch 3's stylesheets.xml that style the main data layer. */
const STYLESHEETS = [
  { name: 'Potlatch', url: 'stylesheets/potlatch.css' },
  { name: 'Wireframe', url: 'stylesheets/wireframe.css' },
  { name: 'Enhanced', url: 'stylesheets/enhanced.css' },
  { name: 'Network', url: 'stylesheets/network.css' },
  { name: 'OpenCycleMap', url: 'stylesheets/opencyclemap.css' }
];
/** Stylesheets for layers: also the one for GPS tracks, with which Potlatch 3 does not style the main data layer. */
const LAYER_STYLESHEETS = [...STYLESHEETS, { name: 'GPS', url: 'stylesheets/gpx.css' }];
/** How layers show the objects that their files delete, the one under the mouse and the selected one, whatever their stylesheet. */
const LAYER_CSS = `
way::highlight :hover { z-index: 2; width: eval('_width+10'); color: lightcyan; }
way::highlight :selected { z-index: 2; width: eval('_width+10'); color: cyan; opacity: 0.7; }
node::selectedNode :selected { z-index: 1; icon-image: square; icon-width: eval('_width+10'); color: cyan; interactive: no; layer: 5; }
way :deleted { z-index: 11; width: 3; color: red; dashes: 6,4; casing-width: 0; fill-opacity: 0; }
node :deleted { z-index: 11; icon-image: square; icon-width: 9; color: red; casing-color: white; casing-width: 1; }
`;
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

const TYPES = { n: 'node', w: 'way', r: 'relation' } as const;
/** Where the last background chosen from the menu is kept, as Potlatch 3 keeps background_name. */
const BACKGROUND_STORE = 'potlatch4.background';
/** Where it is kept whether the background is dimmed and sharpened, as Potlatch 3 keeps background_dim and background_sharpen. */
const DIM_STORE = 'potlatch4.dim';
const SHARPEN_STORE = 'potlatch4.sharpen';
/** Where the map data server chosen in Options is kept, as Potlatch 3 keeps api. */
const SERVER_STORE = 'potlatch4.server';
/** Where the simplify accuracy is kept, as Potlatch 3 keeps simplify_tolerance, in steps of this many degrees. */
const SIMPLIFY_STORE = 'potlatch4.simplify';
const SIMPLIFY_STEP = 0.00001;
/** Where it is kept whether the mouse position is shown. */
const POSITION_STORE = 'potlatch4.position';
const params = new URLSearchParams(location.search);
const hashParams = new URLSearchParams(location.hash.slice(1));
/** iD and openstreetmap.org keep the view in the address as #map=zoom/lat/lon. */
const MAP_HASH = /^([\d.]+)\/(-?[\d.]+)\/(-?[\d.]+)$/;
const hashView = MAP_HASH.exec(hashParams.get('map') ?? '');
/**
 * Objects to download, show and select: iD's id=r123,w456 (or id=relation/123, as openstreetmap.org passes it to
 * iD), or openstreetmap.org's node=, way= or relation=.
 */
const targets = parseIds(hashParams.get('id') ?? params.get('id') ?? '');
for (const type of ['node', 'way', 'relation'] as const) if (params.has(type)) targets.push({ type, id: Number(params.get(type)) });
const statusEl = document.getElementById('status')!;
const sidebar = document.getElementById('sidebar')!;
const bgSelect = document.getElementById('background') as HTMLSelectElement;
const styleSelect = document.getElementById('stylesheet') as HTMLSelectElement;
const dimBox = document.getElementById('dim') as HTMLInputElement;
const sharpenBox = document.getElementById('sharpen-background') as HTMLInputElement;

const problem = unsupported();
if (problem) {
  document.body.replaceChildren(Object.assign(document.createElement('p'), { className: 'startup-message', textContent: problem }));
  throw new Error(problem);
}
const server = SERVERS.find(s => s.id === localStorage.getItem(SERVER_STORE)) ?? SERVERS[0];
const graph = new Graph();
const uploader = new Uploader(server, graph);
const renderer = new Renderer(graph);
const undo = new UndoStack();
const bgParam = hashParams.get('background') ?? params.get('background') ?? params.get('bg') ?? '';
/** Backgrounds from the imagery index, once loaded. */
let indexed: Background[] = [];
/** Backgrounds: the built-in ones, the user's own, and the imagery index. */
let backgrounds = [...BACKGROUNDS, ...ownBackgrounds()];
/** The background in the address, else the one last chosen, else None. It may be in the index, which loads later. */
let backgroundId = INDEX_IDS[bgParam] ?? (bgParam || localStorage.getItem(BACKGROUND_STORE) || 'none');
let background = backgrounds.find(b => b.id === backgroundId) ?? BACKGROUNDS[0];
/** The background to go back to when a MapLibre style fails to load. There is none at first, so that the one last chosen stays stored. */
let previous = { id: '', alignment: { x: 0, y: 0 } };
const view = new MapView(document.getElementById('map')!, renderer, {
  lat: Number(hashView?.[2] ?? params.get('lat') ?? 31.7770),
  lon: Number(hashView?.[3] ?? params.get('lon') ?? 35.2165),
  zoom: Number(hashView?.[1] ?? params.get('zoom') ?? 17)
}, background);
let fetchSet = new FetchSet();
let pending = 0;
let styleError = '';
let featuresError = '';
let loadError = '';
let backgroundError = '';
let lastStatus = '';
/** Whether the buttons will be updated once the current edit is done. */
let buttonsStale = false;
/** Relations downloaded whole, so that they are not fetched again. */
const completed = new Set<number>();

/** The objects in iD's id=r123,w456, or id=relation/123 as openstreetmap.org passes it to iD. */
function parseIds(value: string): { type: 'node' | 'way' | 'relation'; id: number }[] {
  return value.split(',').flatMap(s => {
    const m = /^([nwr])(\d+)$/.exec(s) ?? /^(node|way|relation)\/(\d+)$/.exec(s);
    return m ? [{ type: TYPES[m[1][0] as 'n'], id: Number(m[2]) }] : [];
  });
}

/** Why Potlatch 4 can't run in this browser, or null when it can. */
function unsupported(): string | null {
  try {
    localStorage.getItem(SERVER_STORE);
  } catch {
    return 'Potlatch 4 needs to store its settings, but this browser blocks site storage here. Allow cookies and site data for this site, then reload.';
  }
  if (!document.createElement('canvas').getContext('webgl2')) return "Potlatch 4 needs WebGL 2, which this browser doesn't support or has turned off.";
  return null;
}

/** Show a status message, after any stylesheet, map features or download error so that it stays visible. */
function status(text: string): void {
  lastStatus = text;
  statusEl.textContent = [styleError, featuresError, loadError, backgroundError, text].filter(Boolean).join(' | ');
  statusEl.title = statusEl.textContent;
}

/** Show whether the user must zoom in to download, or downloads are pending, as Potlatch 3 does. */
function dataStatus(): void {
  status(pending > 0 ? 'Downloading...' : view.zoom < MIN_DATA_ZOOM ? 'Zoom in to download' : '');
}

/** Fetch a stylesheet or map features file, failing on HTTP errors rather than parsing an error page. */
async function fetchText(url: string): Promise<string> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.text();
}

/** Load a stylesheet with those it includes, followed by more rules. */
async function loadRuleset(url: string, more = ''): Promise<RuleSet> {
  const css = await loadNestedCSS(url, fetchText) + more;
  const ruleset = new RuleSet();
  ruleset.parse(css);
  return ruleset;
}

/** Load and apply a stylesheet. On failure the previous stylesheet stays and the status bar says why. */
async function loadStylesheet(url: string): Promise<void> {
  try {
    renderer.setRuleset(await loadRuleset(url));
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
async function loadData(): Promise<void> {
  if (view.zoom < MIN_DATA_ZOOM) { dataStatus(); return; }
  const views = viewBoxes().map(b => Box.fromBbox(b.west, b.south, b.east, b.north));
  if (graph.ways.size > MAX_WAYS) {
    const sel = renderer.selection.selected;
    const keep = new Set<Entity>([...(sel ? [sel] : []), ...undo.keeps()]);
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
  const boxes = views.flatMap(v => fetchSet.getBoxes(v, MAX_BBOXES));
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
    graph.loadJSON(await fetchEntity(type, id, server.api));
    renderer.invalidate();
    view.redraw();
  } catch (e) {
    loadError = `Load failed: ${(e as Error).message}`;
  } finally {
    pending--;
  }
  dataStatus();
}

/** Ask, and return objects to the server's version, except those deleted there (Potlatch 3 ControllerState.revertSelection). */
async function revert(entities: Entity[]): Promise<void> {
  const { answer } = await ask('Are you sure?', 'Revert selected items to the last saved version, discarding your changes?', ['Yes', 'Cancel']);
  if (answer !== 'Yes') return;
  status('Downloading...');
  try {
    const current: JsonElement[] = [];
    for (const type of ['node', 'way', 'relation'] as const) current.push(...await fetchMany<JsonElement>(type, entities.filter(e => e.type === type).map(e => e.id), server.api));
    const there = current.filter(e => e.visible !== false);
    const has = new Set(there.map(e => `${e.type}${e.id}`));
    const refs = new Set(there.flatMap(e => (e.nodes ?? []).filter(id => !has.has(`node${id}`))));
    const nodes = await fetchMany<JsonElement>('node', [...refs], server.api);
    const elements = [...nodes, ...there];
    // A node may be deleted after its way is downloaded, and changes may be saved during the download.
    if (elements.some(e => e.visible === false || e.version! < (graph.entity(e.type, e.id)?.version ?? 0))) throw new Error('it was changed on the server at the same time');
    if (there.length > 0) controller.revert(entities.filter(e => has.has(`${e.type}${e.id}`)), elements);
    status(there.length < current.length ? `Not reverted, since they were deleted on the server: ${current.length - there.length}` : '');
  } catch (e) {
    status(`Couldn't revert: ${(e as Error).message}`);
  }
}

/** Nodes that make up an entity, for zooming to it. */
function entityNodes(e: Entity): Node[] {
  if (e instanceof Node) return [e];
  if (e instanceof Way) return e.nodes;
  return (e as Relation).members.flatMap(m => {
    const member = m.type === 'relation' ? undefined : graph.entity(m.type, m.ref);
    return member ? entityNodes(member) : [];
  });
}

/**
 * Keep the background, selection and view in the address as iD does, as #background=id&id=r123&map=zoom/lat/lon
 * with the precision openstreetmap.org uses. The object and background parameters it replaces leave the query.
 */
function updateHash(): void {
  const c = view.center();
  const zoom = view.map.getZoom() + ZOOM_OFFSET;
  const precision = Math.max(0, Math.ceil(Math.log10(2 ** zoom)));
  const sel = renderer.selection.selected;
  const query = new URLSearchParams(location.search);
  for (const key of ['node', 'way', 'relation', 'id', 'bg', 'background']) query.delete(key);
  const search = query.size ? `?${query}` : location.pathname;
  history.replaceState(null, '', `${search}#background=${encodeURIComponent(backgroundId)}${sel ? `&id=${sel.type[0]}${sel.id}` : ''}&map=${Number(zoom.toFixed(2))}/${c.lat.toFixed(precision)}/${c.lon.toFixed(precision)}`);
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
    graph.loadJSON(await fetchMap(bbox, server.api));
    fetchSet.add(Box.fromBbox(bbox.west, bbox.south, bbox.east, bbox.north));
    renderer.invalidate();
    view.redraw();
  } catch (e) {
    loadError = `Load failed: ${(e as Error).message}`;
  } finally {
    pending--;
  }
  dataStatus();
}

/** Offer the backgrounds available at the view centre, keeping the current one. */
function listBackgrounds(): void {
  const list = availableBackgrounds(backgrounds, { ...view.center(), ...view.bounds() }, background);
  if (list.map(b => b.id).join() !== [...bgSelect.options].map(o => o.value).join()) {
    bgSelect.replaceChildren(...list.map(b => new Option(b.name, b.id)));
  }
  bgSelect.value = background.id;
}

/** Show a background and put it in the address. */
function setBackground(bg: Background, alignment?: { x: number; y: number }): void {
  if (view.hasStyle()) previous = { id: background.id, alignment: view.alignment };
  background = bg;
  backgroundId = bg.id;
  backgroundError = '';
  status(lastStatus);
  view.setBackground(bg, alignment);
  listBackgrounds();
  updateHash();
}

/** Load the imagery index, as Potlatch 3 does at startup, and switch to the background asked for if it is there. */
async function loadIndex(): Promise<void> {
  try {
    const response = await fetch(INDEX_URL);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    indexed = parseIndex(await response.json());
    backgrounds = [...backgrounds, ...indexed];
  } catch {
    return;
  }
  const wanted = backgrounds.find(b => b.id === backgroundId) ?? BACKGROUNDS[0];
  if (wanted !== background) setBackground(wanted);
  else listBackgrounds();
}

listBackgrounds();
bgSelect.onchange = () => {
  localStorage.setItem(BACKGROUND_STORE, bgSelect.value);
  setBackground(backgrounds.find(b => b.id === bgSelect.value)!);
};
for (const [button, id] of [['options', 'options-panel'], ['background-options', 'background-panel']]) {
  document.getElementById(button)!.onclick = () => {
    for (const panel of document.querySelectorAll<HTMLElement>('.panel')) panel.hidden = panel.id !== id || !panel.hidden;
  };
}
document.getElementById('my-backgrounds')!.onclick = () => editBackgrounds(ownBackgrounds(), own => {
  const added = own.find(bg => !backgrounds.some(b => b.own && b.name === bg.name));
  setOwnBackgrounds(own);
  backgrounds = [...BACKGROUNDS, ...ownBackgrounds(), ...indexed];
  const wanted = backgrounds.find(b => b.own && b.name === added?.name) ?? backgrounds.find(b => b.id === background.id) ?? BACKGROUNDS[0];
  if (wanted.id !== background.id) localStorage.setItem(BACKGROUND_STORE, wanted.id);
  if (wanted.id !== background.id || wanted.url !== background.url) return setBackground(wanted);
  background = wanted;
  listBackgrounds();
});
const layers = new Layers(url => loadRuleset(url, LAYER_CSS), () => {
  view.layers = layers.list.filter(l => l.visible).map(l => l.renderer).reverse();
  view.redrawLayers();
  const { selection } = controller.state;
  const shown = selection.filter(e => layers.layerOf(e)?.visible ?? graph.entity(e.type, e.id) === e);
  if (shown.length < selection.length) controller.select(shown);
});
/** Apply changes from a file, unless there are problems, and return those, or what was applied and its nodes. */
async function applyChanges(changes: Change[], progress: (left: number) => void): Promise<{ problems: Problem[]; applied: Change[]; nodes: Node[] }> {
  const current = await download(changes, server.api, progress);
  const problems = findProblems(changes, current, graph);
  const applied = problems.length > 0 ? [] : realChanges(changes, current);
  if (applied.length === 0) return { problems, applied, nodes: [] };
  const action = new ApplyChangesAction(graph, applied, current);
  controller.setState(new NoSelection());
  undo.addAction(action);
  renderer.invalidate();
  return { problems, applied, nodes: action.nodes };
}
document.getElementById('vector-file')!.onclick = () => showLayers(layers, LAYER_STYLESHEETS, {
  tolerance: () => controller.simplifyTolerance,
  show: nodes => view.fitBounds(extent(nodes), 20, 20 - ZOOM_OFFSET),
  apply: applyChanges,
  address: e => `${server.web}/${e.type}/${e.id}`
});
view.onStyleError(() => {
  const failed = background;
  const back = backgrounds.find(b => b.id === previous.id && b.id !== failed.id);
  if (back && localStorage.getItem(BACKGROUND_STORE) === failed.id) localStorage.setItem(BACKGROUND_STORE, back.id);
  setBackground(back ?? BACKGROUNDS[0], back && previous.alignment);
  backgroundError = `${failed.name} failed to load`;
  status(lastStatus);
});
for (const [inputId, keyName] of [['mapbox-key', 'mapbox_apikey'], ['thunderforest-key', 'thunderforest_apikey']]) {
  const input = document.getElementById(inputId) as HTMLInputElement;
  input.value = storedApiKey(keyName);
  if (defaultApiKey(keyName)) input.placeholder = 'Built-in key';
  input.onchange = () => {
    setApiKey(keyName, input.value.trim());
    if (apiKeyName(background.url) === keyName) view.setBackground(background);
    listBackgrounds();
  };
}
const serverSelect = document.getElementById('server') as HTMLSelectElement;
serverSelect.replaceChildren(...SERVERS.map(s => new Option(s.name, s.id)));
serverSelect.value = server.id;
serverSelect.onchange = () => {
  if (uploader.hasChanges() && !confirm('Changing the map data server discards your unsaved changes. Continue?')) {
    serverSelect.value = server.id;
    return;
  }
  localStorage.setItem(SERVER_STORE, serverSelect.value);
  window.removeEventListener('beforeunload', askToStay);
  location.reload();
};
const serverBadge = document.getElementById('server-badge')!;
serverBadge.textContent = server.name;
serverBadge.hidden = server === SERVERS[0];
const logoutButton = document.getElementById('logout') as HTMLButtonElement;
logoutButton.disabled = !storedToken(server);
logoutButton.onclick = () => {
  logout(server);
  logoutButton.disabled = true;
  status('Logged out');
};
document.getElementById('forget-answers')!.onclick = () => {
  localStorage.removeItem(AFAR_STORE);
  status('Remembered answers forgotten');
};
for (const s of STYLESHEETS) styleSelect.add(new Option(s.name, s.url, false, s.name === (params.get('style') ?? 'Potlatch')));
styleSelect.onchange = () => loadStylesheet(styleSelect.value);
dimBox.checked = params.get('dim') === '1' || localStorage.getItem(DIM_STORE) === 'true';
sharpenBox.checked = localStorage.getItem(SHARPEN_STORE) === 'true';
dimBox.onchange = () => {
  localStorage.setItem(DIM_STORE, String(dimBox.checked));
  view.setDimming(dimBox.checked);
};
sharpenBox.onchange = () => {
  localStorage.setItem(SHARPEN_STORE, String(sharpenBox.checked));
  view.setSharpening(sharpenBox.checked);
};
view.setDimming(dimBox.checked);
view.setSharpening(sharpenBox.checked);
const fullscreenButton = document.getElementById('fullscreen')!;
fullscreenButton.hidden = !document.fullscreenEnabled;
fullscreenButton.onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen());
document.getElementById('help')!.onclick = showHelp;
const controller = new EditController(graph, undo, renderer, {
  toLatLon: (x, y) => view.toLatLon(x, y),
  toPoint: (lat, lon) => view.toPoint(lat, lon),
  bounds: () => view.bounds(),
  isEditable: () => view.zoom >= MIN_DATA_ZOOM,
  panTo: (lat, lon) => view.panTo(lat, lon),
  redraw: () => view.redraw(),
  redrawDrag: () => view.redrawDrag(),
  ignorePress: () => view.ignorePress(),
  layerObjectAt: (x, y, all) => layers.objectAt(x, y, all),
  layerOf: entity => layers.layerOf(entity),
  redrawLayers: () => view.redrawLayers()
});
const tagViewer = new TagViewer(sidebar, undo, graph);
tagViewer.layerOf = entity => layers.layerOf(entity);
tagViewer.onSelect = sel => controller.select(sel);
tagViewer.loadRelation = id => loadEntity('relation', id);
tagViewer.onHistory = entity => controller.onHistory(entity);
tagViewer.web = server.web;
tagViewer.onShowTurns = (from, to) => {
  renderer.selection.restrictFrom = from;
  renderer.selection.restrictTo = to;
  view.redraw();
};
tagViewer.onDrop = (feature, x, y) => {
  const at = view.latLonAt(x, y);
  if (at && controller.map.isEditable()) controller.createPOI(Object.fromEntries(feature.tags.map(t => [t.k, t.v])), at.lat, at.lon);
};
loadMapFeatures('map_features.xml', fetchText).then(mapFeatures => tagViewer.setMapFeatures(mapFeatures), e => {
  featuresError = `Map features failed to load: ${(e as Error).message}`;
  status(lastStatus);
});
const toolboxBox = document.getElementById('show-toolbox') as HTMLInputElement;
const toolbox = new Toolbox(document.getElementById('map')!, controller, visible => { toolboxBox.checked = visible; });
toolboxBox.checked = !toolbox.element.hidden;
toolboxBox.onchange = () => toolbox.show(toolboxBox.checked);
const positionBox = document.getElementById('show-position') as HTMLInputElement;
const position = document.getElementById('position')!;
view.map.getContainer().append(position);
const showPosition = (show: boolean) => {
  positionBox.checked = show;
  position.hidden = !show;
};
showPosition(localStorage.getItem(POSITION_STORE) === 'true');
positionBox.onchange = () => {
  localStorage.setItem(POSITION_STORE, String(positionBox.checked));
  showPosition(positionBox.checked);
};
view.map.on('mousemove', e => {
  const { lat, lon } = view.toLatLon(e.point.x, e.point.y);
  position.textContent = `${new LngLat(lon, lat).wrap().lng.toFixed(5)}\n${lat.toFixed(5)}`;
});
const simplifySlider = document.getElementById('simplify') as HTMLInputElement;
simplifySlider.value = localStorage.getItem(SIMPLIFY_STORE) ?? '5';
controller.simplifyTolerance = Number(simplifySlider.value) * SIMPLIFY_STEP;
simplifySlider.oninput = () => {
  localStorage.setItem(SIMPLIFY_STORE, simplifySlider.value);
  controller.simplifyTolerance = Number(simplifySlider.value) * SIMPLIFY_STEP;
};
controller.onSelectionChange = sel => {
  toolbox.update();
  tagViewer.setEntity(sel);
  updateHash();
};
controller.onAlert = status;
controller.onRevert = revert;
controller.onHistory = entity => { showHistory(entity, server); };
const saveManager = new SaveManager({
  server: () => server,
  uploader: () => uploader,
  status,
  loginChanged: () => { logoutButton.disabled = !storedToken(server); },
  beforeSave: () => controller.setState(new NoSelection()),
  changed: () => {
    renderer.invalidate();
    undo.breakUndo();
  },
  select: entity => {
    const nodes = entityNodes(entity);
    if (nodes.length > 0) view.panTo(nodes[0].lat, nodes[0].lon);
    controller.select([entity]);
  },
  revert: async entity => graph.revertJSON(entity, await fetchEntity(entity.type, entity.id, server.api))
});
const saveButton = document.getElementById('save') as HTMLButtonElement;
const undoButton = document.getElementById('undo') as HTMLButtonElement;
const redoButton = document.getElementById('redo') as HTMLButtonElement;
const saveReminder = new SaveReminder(minutes => {
  saveButton.textContent = minutes < 5 ? 'Save' : `Save (${minutes}m)`;
}, minutes => status(`${minutes}m since last save - please save regularly`));
saveButton.onclick = () => saveManager.save();
undoButton.onclick = () => controller.undoEdit();
redoButton.onclick = () => controller.redoEdit();
window.addEventListener('beforeunload', askToStay);
controller.sourceTag = () => (background.id === 'none' ? null : background.own ? background.name : Object.keys(INDEX_IDS).find(k => INDEX_IDS[k] === background.id) ?? background.id);
document.getElementById('divider')!.onpointerdown = e => {
  const divider = e.currentTarget as HTMLElement;
  divider.setPointerCapture(e.pointerId);
  divider.onpointermove = m => { sidebar.style.width = `${Math.max(120, Math.min(m.clientX, window.innerWidth - 200))}px`; };
  divider.onpointerup = () => { divider.onpointermove = null; };
};
view.onMouse = (e, entity) => controller.mouseEvent(e, entity);
view.onHoverLayers = at => {
  const object = at && controller.usesLayers ? layers.objectAt(at.x, at.y, false) : null;
  layers.hover(object);
  return object !== null;
};
view.drawDrag = ctx => controller.state.drawDrag(ctx);
undo.onChange = action => {
  renderer.invalidateEdits();
  for (const layer of layers.list) {
    if (!action?.affects(e => layers.layerOf(e) === layer)) continue;
    layer.renderer.invalidateEdits();
    view.redrawLayers();
  }
  if (renderer.dragged.size > 0) view.redrawDrag();
  else view.redraw();
  queueMicrotask(() => {
    if (controller.state.selection.some(e => e.deleted)) controller.setState(new NoSelection());
  });
  setTimeout(() => tagViewer.refresh());
  if (!buttonsStale) setTimeout(updateButtons);
  buttonsStale = true;
};
updateButtons();
document.addEventListener('keydown', e => {
  if (document.querySelector('dialog[open]')) return;
  if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.target instanceof HTMLTextAreaElement) return;
  if (controller.keyEvent(e)) {
    e.preventDefault();
  } else if (e.ctrlKey || e.altKey || e.metaKey) {
    return;
  } else if (e.keyCode === 68) {
    view.toggleDataDimming();
  } else if (e.keyCode === 83) {
    e.preventDefault();
    saveManager.save();
  } else if (e.keyCode === 67) {
    e.preventDefault();
    saveManager.closeChangeset();
  } else if (e.keyCode === 84) {
    tagViewer.togglePanel();
  } else if (e.code === 'Equal' || e.code === 'NumpadAdd') {
    e.preventDefault();
    tagViewer.selectAdvancedPanel();
    tagViewer.addNewTag();
  }
});

/** Labels are drawn on a canvas, which does not wait for web fonts, so redraw once all DejaVu faces have loaded. */
const fonts = Promise.all(['', 'bold ', 'italic ', 'italic bold '].map(f => document.fonts.load(`${f}12px DejaVu`))).then(() => view.redraw());

const ready = (async () => {
  await fonts;
  const index = loadIndex();
  const fixture = params.get('fixture');
  const stylesheet = loadStylesheet(styleSelect.value);
  if (!fixture) view.onMoveEnd(loadData);
  view.onMoveEnd(updateHash);
  view.onMoveEnd(listBackgrounds);
  await stylesheet;
  if (targets.length > 0 && !fixture) {
    await Promise.all(targets.map(t => loadEntity(t.type, t.id)));
    const entities = targets.flatMap(t => graph.entity(t.type, t.id) ?? []);
    const entity = entities[0];
    if (!hashView && entities.flatMap(entityNodes).length > 0) {
      fitTo(entities);
    } else {
      await loadData();
    }
    controller.select(entity ? [entity] : []);
  } else if (fixture) {
    graph.loadJSON(await (await fetch(fixture)).json());
    renderer.invalidate();
    view.redraw();
    status(`${graph.ways.size} ways, ${graph.nodes.size} nodes loaded from fixture`);
  } else {
    await loadData();
  }
  // Only from here, so that a failed download of the objects in the address stays reported after fitting them.
  view.map.on('movestart', () => { loadError = ''; });
  await index;
  const select = params.get('select');
  if (select) {
    const [type, id] = select.split('/');
    const entity = graph.entity(type as 'way', Number(id));
    controller.select(entity ? [entity] : []);
  }
})();

/** Have the browser ask before the page is left with unsaved changes. */
function askToStay(e: BeforeUnloadEvent): void {
  if (uploader.hasChanges()) e.preventDefault();
}

/** Enable the toolbar's and the toolbox's buttons that have something to do, and name the actions to undo and redo. */
function updateButtons(): void {
  buttonsStale = false;
  const unsaved = uploader.hasChanges();
  saveButton.disabled = !unsaved;
  saveReminder.update(unsaved);
  undoButton.disabled = !undo.canUndo();
  undoButton.title = undo.lastAction ? `Undo ${undo.lastAction.name} (Z)` : 'Undo last action (Z)';
  redoButton.disabled = !undo.canRedo();
  redoButton.title = undo.nextRedo ? `Redo ${undo.nextRedo.name} (Shift+Z)` : 'Redo last action (Shift+Z)';
  toolbox.update();
}

/** Zoom to objects with a 20 px margin, as iD does. */
function fitTo(entities: Entity[]): void {
  const nodes = entities.flatMap(entityNodes);
  const lons = nodes.map(n => n.lon);
  const lats = nodes.map(n => n.lat);
  view.fitBounds({ west: Math.min(...lons), south: Math.min(...lats), east: Math.max(...lons), north: Math.max(...lats) }, 20, 20 - ZOOM_OFFSET);
}

/** Follow changes made to the address after loading, as iD does: the view, the background and the selection. */
window.addEventListener('hashchange', async () => {
  const hash = new URLSearchParams(location.hash.slice(1));
  const map = MAP_HASH.exec(hash.get('map') ?? '');
  if (map) view.jumpTo(Number(map[2]), Number(map[3]), Number(map[1]) - ZOOM_OFFSET);
  const bg = hash.get('background');
  const wanted = bg ? backgrounds.find(b => b.id === (INDEX_IDS[bg] ?? bg)) : undefined;
  if (wanted && wanted !== background) setBackground(wanted);
  const wantedIds = parseIds(hash.get('id') ?? '');
  await Promise.all(wantedIds.filter(t => !graph.entity(t.type, t.id)).map(t => loadEntity(t.type, t.id)));
  const entities = wantedIds.flatMap(t => graph.entity(t.type, t.id) ?? []);
  if (!map && entities.flatMap(entityNodes).length > 0) fitTo(entities);
  const key = (list: Entity[]) => list.map(e => `${e.type}${e.id}`).join();
  if (key(entities) !== key(controller.state.selection)) controller.select(entities);
});

/** Test hook: resolves when the stylesheet, data and pictures are loaded and the map is idle. */
(window as unknown as { p4: unknown }).p4 = {
  view, graph, renderer, undo, controller, tagViewer, uploader, saveManager, toolbox, layers,
  ready: () => ready.then(() => new Promise<void>(resolve => {
    const pictures = () => [...document.images, ...[renderer, ...layers.list.map(l => l.renderer)].flatMap(r => [...r.images.values()])];
    const check = () => (pending === 0 && view.map.loaded() && view.map.areTilesLoaded() && pictures().every(p => p.complete) && view.drawn ? resolve() : setTimeout(check, 100));
    check();
  }))
};
