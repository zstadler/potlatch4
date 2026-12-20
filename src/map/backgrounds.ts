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
  { id: 'maplibre-demo', name: 'MapLibre demo tiles (vector)', type: 'vector', url: 'https://demotiles.maplibre.org/style.json' }
];

const KEY_STORE = 'potlatch4.apikeys';

/** Name of the stored API key a URL needs, or null (Mapbox and Thunderforest, as in Potlatch 3). */
export function apiKeyName(url: string): string | null {
  if (url.includes('.mapbox.com/')) return 'mapbox_apikey';
  if (url.includes('.thunderforest.com/')) return 'thunderforest_apikey';
  return null;
}

/** Read a stored API key. */
export function getApiKey(name: string): string {
  const keys = JSON.parse(localStorage.getItem(KEY_STORE) || '{}') as Record<string, string>;
  return keys[name] || '';
}

/** Store an API key. */
export function setApiKey(name: string, value: string): void {
  const keys = JSON.parse(localStorage.getItem(KEY_STORE) || '{}') as Record<string, string>;
  keys[name] = value;
  localStorage.setItem(KEY_STORE, JSON.stringify(keys));
}

/** Expand a raster URL template into MapLibre tile URLs and scheme. */
export function rasterTiles(bg: Background, apiKey = ''): { tiles: string[]; scheme: 'xyz' | 'tms' } {
  let url = bg.url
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
