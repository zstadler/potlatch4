# potlatch4
Potlatch 4: a TypeScript web rewrite of the Potlatch 3 OpenStreetMap editor, with a Tauri desktop shell

Try the latest version of `main` at https://zstadler.github.io/potlatch4/

## Architecture

- **Map engine: [MapLibre GL JS](https://maplibre.org/).** MapLibre owns the camera (pan and zoom) and draws the background. Raster imagery (TMS, Bing `{quadkey}`, WMS `{bbox-epsg-3857}`) and vector styles (any MapLibre style JSON, for example OpenFreeMap) are interchangeable backgrounds. See `src/map/backgrounds.ts`.
- **OSM data rendering: Potlatch's own MapCSS.** `src/mapcss/` is a port of Potlatch 3's Halcyon style parser (selectors, cascade, subparts, `set`, `eval`), so the Potlatch 3 stylesheets in `public/stylesheets/` work unchanged. `src/render/renderer.ts` draws the data on a 2D canvas above the MapLibre canvas, in Potlatch 3's order (OSM layer, then fill, casing, stroke and names, each sorted by `z-index`).
- **Zoom.** MapLibre zoom is defined for 512 px tiles and Potlatch zoom for 256 px tiles, so Potlatch zoom (used by MapCSS `|z` selectors and the `zoom` URL parameter) is MapLibre zoom + 1. Data loads from zoom 15, as in Potlatch 3.
- **Desktop shell: [Tauri 2](https://tauri.app/)** in `src-tauri/`.

## Development

```sh
npm install
npm run dev          # http://localhost:1420
npm test             # unit tests (MapCSS parser and cascade)
npm run e2e          # headless Chrome: select, pan, zoom, deselect, node=/way=/relation=, #map=, recorded data
npm run visual       # headless Chrome: compare views with test/baselines (--update to approve new output)
npm run coverage     # unit tests and browser checks with code coverage, merged into coverage/report/index.html
npm run screenshot   # headless Chrome screenshots into screenshots/
npm run tauri dev    # desktop window
npm run tauri build  # desktop build
```

URL parameters: `lat`, `lon`, `zoom` (Potlatch zoom), `bg` (background id), `style` (stylesheet name), `dim=1`, `select=way/123`, `fixture=<url of an OSM API JSON file>`. iD's `id=r123,w456` (or `id=relation/123`) and openstreetmap.org's `node=`, `way=` or `relation=` download those objects, zoom to them and select the first. As in iD, the address keeps the background, selection and view as `#background=none&id=r123&map=zoom/lat/lon`, which also sets them when given; `background=` accepts iD's `MAPNIK` and `Bing` too.

The headless scripts use Chrome at `/usr/bin/google-chrome` (override with `CHROME_PATH`) with SwiftShader for WebGL2, which MapLibre 6 requires.

## Licence

MIT (see [LICENSE](LICENSE)). Third-party assets keep their own licences, listed below.

## Credits

- `src/osm/multipolygon.ts` is adapted from [iD](https://github.com/openstreetmap/iD) (ISC, © iD Contributors); its notice is kept in the file.
- Stylesheets, icons and the DejaVu-based label font setup come from [Potlatch 3](https://github.com/systemed/potlatch3) (WTFPL). Most POI icons are from the SJJB Map Icons (CC0). DejaVu fonts are under the Bitstream Vera / DejaVu licence.
- `test/fixtures/jerusalem.json` is OpenStreetMap data, © OpenStreetMap contributors, ODbL.
