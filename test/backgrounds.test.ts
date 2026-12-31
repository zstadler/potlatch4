import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { availableBackgrounds, BACKGROUNDS, backgroundStyle, getApiKey, isBackgroundUrl, ownBackgrounds, parseIndex, pointInPolygon, rasterTiles, setApiKey, setOwnBackgrounds } from '../src/map/backgrounds';

/** Entries copied from the editor-layer-index. */
const index = JSON.parse(readFileSync(new URL('fixtures/imagery-index.json', import.meta.url), 'utf8'));
const store = new Map<string, string>();
(globalThis as unknown as { localStorage: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => store.set(k, v)
};
/** Views around Jerusalem and Cotonou, which the imagico.de Cotonou entry covers. */
const jerusalem = { lon: 35.2165, lat: 31.777, west: 35.2, south: 31.77, east: 35.23, north: 31.78 };
const cotonou = { lon: 2.4, lat: 6.4, west: 2.39, south: 6.39, east: 2.41, north: 6.41 };
const ids = (view: typeof jerusalem) => availableBackgrounds([...BACKGROUNDS, ...parseIndex(index)], view).map(b => b.id);

describe('imagery index', () => {
  beforeEach(() => store.clear());
  afterEach(() => vi.unstubAllEnvs());

  it('skips WMS, WMTS and the entries that are built in', () => {
    const parsed = parseIndex(index).map(b => b.id);
    expect(parsed).not.toContain('EOXAT2024CLOUDLESS');
    expect(parsed).not.toContain('Bern-AmtlicheVermessung');
    expect(parsed).not.toContain('Bing');
    expect(parsed).not.toContain('MAPNIK');
    expect(parsed).toContain('OpenTopoMap');
  });

  it('keeps zoom limits and attribution', () => {
    const esri = parseIndex(index).find(b => b.id === 'EsriWorldImagery')!;
    expect(esri.maxZoom).toBe(22);
    expect(esri.attribution).toBe('<a href="https://wiki.openstreetmap.org/wiki/Esri">Terms &#38; Feedback</a>');
  });

  it('leaves out overlays and attribution links that are not http(s)', () => {
    const tile = { type: 'tms', url: 'https://example.com/{zoom}/{x}/{y}.png' };
    const parsed = parseIndex([
      { ...tile, id: 'overlay', name: 'Overlay', overlay: true },
      { ...tile, id: 'script', name: 'Script', attribution: { text: 'Credit', url: 'javascript:alert(1)' } },
      { ...tile, id: 'web', name: 'Web', attribution: { text: 'Credit', url: 'HTTP://example.com/' } }
    ]);
    expect(parsed.map(b => b.id)).toEqual(['script', 'web']);
    expect(parsed[0].attribution).toBe('Credit');
    expect(parsed[1].attribution).toBe('<a href="HTTP://example.com/">Credit</a>');
  });

  it('offers None first, then built-in and default worldwide sources by name, as Potlatch 3 does', () => {
    const list = ids(jerusalem);
    expect(list[0]).toBe('none');
    expect(list).toContain('bing');
    expect(list).toContain('osm');
    expect(list).toContain('EsriWorldImagery');
    expect(list).toContain('ofm-liberty');
    expect(list).not.toContain('OpenTopoMap');
    const names = availableBackgrounds([...BACKGROUNDS, ...parseIndex(index)], jerusalem).slice(1).map(b => b.name);
    expect(names).toEqual([...names].sort());
  });

  it('offers local imagery only where its outline covers the view centre', () => {
    const cotonouId = 'osmim-imagicode-S2A_R022_N06_20151221T103009';
    expect(ids(cotonou)).toContain(cotonouId);
    expect(ids(jerusalem)).not.toContain(cotonouId);
    const ring = [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]];
    expect(pointInPolygon(5, 5, ring)).toBe(true);
    expect(pointInPolygon(15, 5, ring)).toBe(false);
  });

  it('offers Mapbox and Thunderforest only once their key is set', () => {
    expect(ids(jerusalem)).not.toContain('Mapbox');
    expect(ids(jerusalem)).not.toContain('tf-cycle');
    setApiKey('mapbox_apikey', 'pk.test');
    expect(ids(jerusalem)).toContain('Mapbox');
    expect(ids(jerusalem)).not.toContain('tf-cycle');
    setApiKey('thunderforest_apikey', 'tf-test');
    expect(ids(jerusalem)).toContain('tf-cycle');
    const tf = parseIndex(index).find(b => b.id === 'tf-cycle')!;
    expect(rasterTiles(tf, 'tf-test').tiles[0]).toBe('https://a.tile.thunderforest.com/cycle/{z}/{x}/{y}.png?apikey=tf-test');
  });

  it('uses the built-in Mapbox token until the user sets a key', () => {
    vi.stubEnv('VITE_MAPBOX_TOKEN', 'pk.builtin');
    expect(ids(jerusalem)).toContain('Mapbox');
    expect(getApiKey('mapbox_apikey')).toBe('pk.builtin');
    expect(getApiKey('thunderforest_apikey')).toBe('');
    setApiKey('mapbox_apikey', 'pk.user');
    expect(getApiKey('mapbox_apikey')).toBe('pk.user');
    setApiKey('mapbox_apikey', '');
    expect(getApiKey('mapbox_apikey')).toBe('pk.builtin');
  });

  it('always offers the current background', () => {
    const topo = parseIndex(index).find(b => b.id === 'OpenTopoMap')!;
    expect(availableBackgrounds([...BACKGROUNDS, topo], jerusalem, topo)).toContain(topo);
  });

  it('offers imagery with a box only where the box overlaps the view, and keeps the order of sources of one name', () => {
    const box = (id: string, west: number) => ({ id, name: 'Same', type: 'tms' as const, url: '', bbox: { min_lon: west, max_lon: west + 1, min_lat: 31, max_lat: 32 } });
    expect(availableBackgrounds([box('b', 35), box('far', 40), box('a', 34.5), BACKGROUNDS[0]], jerusalem).map(b => b.id)).toEqual(['none', 'b', 'a']);
  });

  it('gives a vector source\'s style address, an empty style for None, and a raster style with its key and zoom limits', () => {
    expect(backgroundStyle(BACKGROUNDS.find(b => b.id === 'ofm-liberty')!)).toBe('https://tiles.openfreemap.org/styles/liberty');
    expect(backgroundStyle(BACKGROUNDS[0])).toMatchObject({ sources: {}, layers: [{ id: 'background' }] });
    setApiKey('thunderforest_apikey', 'tf-test');
    const tf = parseIndex(index).find(b => b.id === 'tf-cycle')!;
    expect(backgroundStyle({ ...tf, minZoom: undefined, maxZoom: undefined })).toMatchObject({ sources: { imagery: { tiles: [expect.stringContaining('apikey=tf-test'), expect.anything(), expect.anything()], minzoom: 0, maxzoom: 22 } } });
    expect(backgroundStyle({ id: 'x', name: 'X', type: 'tms', url: 'https://example.org/{zoom}/{x}/{y}.png', minZoom: 3, maxZoom: 9 })).toMatchObject({ sources: { imagery: { minzoom: 3, maxzoom: 9 } } });
  });

  it('serves a {-y} template as TMS, with a tile URL for each {switch:} server', () => {
    const bg = { id: 'x', name: 'X', type: 'tms' as const, url: 'https://{switch:a,b}.example.org/{zoom}/{x}/{-y}.png' };
    expect(rasterTiles(bg)).toEqual({ tiles: ['https://a.example.org/{z}/{x}/{y}.png', 'https://b.example.org/{z}/{x}/{y}.png'], scheme: 'tms' });
  });
});

describe('own backgrounds (Potlatch 3 custom_imagery)', () => {
  beforeEach(() => store.clear());

  it('are kept with their name and URL, and offered everywhere', () => {
    expect(ownBackgrounds()).toEqual([]);
    setOwnBackgrounds([{ name: 'Tiles', url: 'https://example.org/{z}/{x}/{y}.png' }, { name: 'WMS', url: 'https://example.org/wms?crs={proj}&bbox={bbox}' }, { name: 'Style', url: 'https://example.org/style.json' }]);
    const own = ownBackgrounds();
    expect(own.map(b => [b.id, b.type, b.own])).toEqual([['own:Tiles', 'tms', true], ['own:WMS', 'tms', true], ['own:Style', 'vector', true]]);
    expect(availableBackgrounds([...BACKGROUNDS, ...own], jerusalem)).toEqual(expect.arrayContaining(own));
    expect(backgroundStyle(own[2])).toBe('https://example.org/style.json');
    expect(rasterTiles(own[1]).tiles[0]).toBe('https://example.org/wms?crs=EPSG:3857&bbox={bbox-epsg-3857}');
  });

  it('can have the $z/$x/$y form of Potlatch 3', () => {
    setOwnBackgrounds([{ name: 'Old', url: 'https://example.org/$z/$x/$-y.png' }]);
    expect(rasterTiles(ownBackgrounds()[0])).toEqual({ tiles: ['https://example.org/{z}/{x}/{y}.png'], scheme: 'tms' });
  });

  it('can have the !/!/! form of Potlatch 3, for zoom, x and y', () => {
    const urls = ['https://example.org/!/!/!.png', 'https://example.org/!/{z}/{x}/{y}.png?a=!!', 'https://example.org/!/!/style.json'];
    setOwnBackgrounds(urls.map((url, i) => ({ name: String(i), url })));
    const own = ownBackgrounds();
    expect(own.map(b => [b.type, b.url])).toEqual([['tms', urls[0]], ['tms', urls[1]], ['vector', urls[2]]]);
    expect(rasterTiles(own[0])).toEqual({ tiles: ['https://example.org/{z}/{x}/{y}.png'], scheme: 'xyz' });
    expect(rasterTiles(own[1]).tiles).toEqual([urls[1]]);
  });

  it('need a web address', () => {
    expect(['https://example.org/{x}', 'HTTP://a', 'example.org', 'javascript:alert(1)', 'https://', ''].map(isBackgroundUrl)).toEqual([true, true, false, false, false, false]);
  });
});
