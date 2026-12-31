import type { StyleSpecification } from 'maplibre-gl';

/**
 * A background entry. Raster entries use the editor-layer-index / Potlatch 3 URL templates
 * ({zoom}, {x}, {y}, {-y}, {switch:a,b,c}, {quadkey}, {apikey}, WMS {proj}/{bbox}/{width}/{height}).
 * Vector entries point to a MapLibre style JSON.
 */
export interface Background {
  id: string;
  name: string;
  type: 'none' | 'tms' | 'bing' | 'wms' | 'vector';
  url: string;
  minZoom?: number;
  maxZoom?: number;
  attribution?: string;
  /** Coverage outlines from the imagery index, each a ring of [lon, lat]. */
  polygons?: number[][][];
  /** Coverage box from the imagery index. */
  bbox?: { min_lon: number; max_lon: number; min_lat: number; max_lat: number };
  /** Whether the imagery index lists a worldwide source as a default. */
  default?: boolean;
  /** Whether the user added it. */
  own?: boolean;
}

/** A background that the user added. */
export interface OwnBackground {
  name: string;
  url: string;
}

/** Built-in backgrounds. The full imagery index can be added from the editor-layer-index at runtime. */
export const BACKGROUNDS: Background[] = [
  { id: 'none', name: 'None', type: 'none', url: '' },
  {
    id: 'bing', name: 'Bing aerial imagery', type: 'bing', maxZoom: 20,
    url: 'https://ecn.t{switch:0,1,2,3}.tiles.virtualearth.net/tiles/a{quadkey}.jpeg?g=587&mkt=en-gb&n=z',
    attribution: '© Microsoft'
  },
  {
    id: 'osm', name: 'OpenStreetMap (Standard)', type: 'tms', maxZoom: 19,
    url: 'https://tile.openstreetmap.org/{zoom}/{x}/{y}.png',
    attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>'
  },
  { id: 'ofm-liberty', name: 'OpenFreeMap Liberty (vector)', type: 'vector', url: 'https://tiles.openfreemap.org/styles/liberty' },
  { id: 'ofm-bright', name: 'OpenFreeMap Bright (vector)', type: 'vector', url: 'https://tiles.openfreemap.org/styles/bright' },
  { id: 'ofm-positron', name: 'OpenFreeMap Positron (vector)', type: 'vector', url: 'https://tiles.openfreemap.org/styles/positron' },
  { id: 'maplibre-demo', name: 'MapLibre demo tiles (vector)', type: 'vector', url: 'https://demotiles.maplibre.org/style.json' },
  { id: 'mapeak-hike', name: 'Mapeak Hike (vector)', type: 'vector', url: 'https://mapeak.com/styles/mapeak-hike.json' }
];

/** The editor-layer-index, which Potlatch 3 loads at startup (Imagery.INDEX_URL). */
export const INDEX_URL = 'https://osmlab.github.io/editor-layer-index/imagery.json';
/** Imagery index ids (also used by iD) of the built-in backgrounds. */
export const INDEX_IDS: Record<string, string> = { MAPNIK: 'osm', Bing: 'bing' };

/** An entry of the editor-layer-index. */
interface IndexEntry {
  id: string;
  name: string;
  type: string;
  url: string;
  default?: boolean;
  overlay?: boolean;
  attribution?: { text?: string; url?: string };
  extent?: { min_zoom?: number; max_zoom?: number; polygon?: number[][][]; bbox?: Background['bbox'] };
}

/**
 * Backgrounds from the editor-layer-index. Potlatch 3 skips WMS; WMS endpoints and WMTS are skipped too, as their
 * URLs are not tile templates. Entries that duplicate a built-in background are left out, and so are overlays,
 * which cannot yet be shown on top of a background. Attribution links are kept only for http(s) addresses, so that
 * an index entry cannot run a script on the page.
 */
export function parseIndex(entries: IndexEntry[]): Background[] {
  const escape = (s: string) => s.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
  return entries.filter(e => (e.type === 'tms' || e.type === 'bing') && !INDEX_IDS[e.id] && !e.overlay).map(e => {
    const text = e.attribution?.text ? escape(e.attribution.text) : undefined;
    return {
      id: e.id, name: e.name, type: e.type as 'tms', url: e.url,
      minZoom: e.extent?.min_zoom, maxZoom: e.extent?.max_zoom,
      attribution: text && /^https?:\/\//i.test(e.attribution?.url ?? '') ? `<a href="${escape(e.attribution!.url!)}">${text}</a>` : text,
      polygons: e.extent?.polygon, bbox: e.extent?.bbox, default: e.default ?? false
    };
  });
}

/** Whether lon/lat is inside a ring of [lon, lat] (even-odd rule). */
export function pointInPolygon(lon: number, lat: number, ring: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if ((yi > lat) !== (yj > lat) && lon < (xj - xi) * (lat - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * Backgrounds to offer for a view, as Potlatch 3's Imagery.getAvailableImagery: sources whose outline contains the
 * view centre or whose box overlaps the view, and worldwide sources that are defaults or built in. Sources that need
 * a Mapbox or Thunderforest key are offered only once the key is set. `current` is always offered. None comes first,
 * the rest by name.
 */
export function availableBackgrounds(all: Background[], view: { lon: number; lat: number; west: number; south: number; east: number; north: number }, current?: Background): Background[] {
  return all.filter(bg => {
    if (bg === current || bg.type === 'none' || bg.type === 'vector') return true;
    const keyName = apiKeyName(bg.url);
    const needsKey = !!keyName && bg.url.includes('{apikey}');
    if (needsKey && !getApiKey(keyName)) return false;
    if (bg.polygons) return bg.polygons.some(ring => pointInPolygon(view.lon, view.lat, ring));
    if (bg.bbox) return view.west < bg.bbox.max_lon && view.east > bg.bbox.min_lon && view.south < bg.bbox.max_lat && view.north > bg.bbox.min_lat;
    return needsKey || (bg.default ?? true);
  }).sort((a, b) => (a.type === 'none' ? -1 : b.type === 'none' ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Where the user's own backgrounds are kept, as Potlatch 3 keeps custom_imagery. */
const OWN_STORE = 'potlatch4.backgrounds';

/** Where a URL of map images says which image. */
const IMAGE_PLACE = /\{(x|quadkey|bbox.*)\}|\$x/;

/** The user's own backgrounds. A URL that is not of map images is of a MapLibre style. */
export function ownBackgrounds(): Background[] {
  const own = JSON.parse(localStorage.getItem(OWN_STORE) || '[]') as OwnBackground[];
  return own.map(({ name, url }) => ({ id: `own:${name}`, name, url, own: true, type: IMAGE_PLACE.test(url) || /!.*!.*!/.test(url) ? 'tms' : 'vector' }));
}

/** Store the user's own backgrounds. */
export function setOwnBackgrounds(own: OwnBackground[]): void {
  localStorage.setItem(OWN_STORE, JSON.stringify(own));
}

/** Whether a URL can be of a background. */
export function isBackgroundUrl(url: string): boolean {
  return /^https?:\/\/./i.test(url);
}

const KEY_STORE = 'potlatch4.apikeys';

/** Name of the stored API key a URL needs, or null (Mapbox and Thunderforest, as in Potlatch 3). */
export function apiKeyName(url: string): string | null {
  if (url.includes('.mapbox.com/')) return 'mapbox_apikey';
  if (url.includes('.thunderforest.com/')) return 'thunderforest_apikey';
  return null;
}

/** A key built in from the repository secret MAPBOX_TOKEN, used until the user sets their own. */
export function defaultApiKey(name: string): string {
  return (name === 'mapbox_apikey' && import.meta.env.VITE_MAPBOX_TOKEN) || '';
}

/** Read the API key the user stored. */
export function storedApiKey(name: string): string {
  const keys = JSON.parse(localStorage.getItem(KEY_STORE) || '{}') as Record<string, string>;
  return keys[name] || '';
}

/** Read the API key the user stored, or the built-in one. */
export function getApiKey(name: string): string {
  return storedApiKey(name) || defaultApiKey(name);
}

/** Store an API key. */
export function setApiKey(name: string, value: string): void {
  const keys = JSON.parse(localStorage.getItem(KEY_STORE) || '{}') as Record<string, string>;
  keys[name] = value;
  localStorage.setItem(KEY_STORE, JSON.stringify(keys));
}

/** Expand a raster URL template into MapLibre tile URLs and scheme. */
export function rasterTiles(bg: Background, apiKey = ''): { tiles: string[]; scheme: 'xyz' | 'tms' } {
  let url = IMAGE_PLACE.test(bg.url) ? bg.url : bg.url.replace('!', '{z}').replace('!', '{x}').replace('!', '{y}');
  url = url
    .replace(/\$(z|x|y|-y)(?![a-z])/g, '{$1}')
    .replace(/\{zoom\}/g, '{z}')
    .replace(/\{apikey\}/g, encodeURIComponent(apiKey))
    .replace(/\{proj\}/g, 'EPSG:3857')
    .replace(/\{bbox\}/g, '{bbox-epsg-3857}')
    .replace(/\{width\}|\{height\}/g, '256');
  let scheme: 'xyz' | 'tms' = 'xyz';
  if (url.includes('{-y}')) {
    url = url.replace(/\{-y\}/g, '{y}');
    scheme = 'tms';
  }
  const sw = /\{switch:([^}]+)\}/.exec(url);
  const tiles = sw ? sw[1].split(',').map(s => url.replace(sw[0], s.trim())) : [url];
  return { tiles, scheme };
}

/** MapLibre style (or style URL) for a background. */
export function backgroundStyle(bg: Background): StyleSpecification | string {
  if (bg.type === 'vector') return bg.url;
  const style: StyleSpecification = {
    version: 8,
    sources: {},
    // Potlatch 3's map backdrop colour
    layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#ffffea' } }]
  };
  if (bg.type === 'none') return style;
  const keyName = apiKeyName(bg.url);
  const { tiles, scheme } = rasterTiles(bg, keyName ? getApiKey(keyName) : '');
  style.sources.imagery = {
    type: 'raster', tiles, scheme, tileSize: 256,
    minzoom: bg.minZoom ?? 0, maxzoom: bg.maxZoom ?? 22, attribution: bg.attribution
  };
  style.layers.push({ id: 'imagery', type: 'raster', source: 'imagery' });
  return style;
}
