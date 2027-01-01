import { Map as MapLibreMap, AttributionControl, LngLat, MercatorCoordinate, NavigationControl, ScaleControl, setWorkerUrl } from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import 'maplibre-gl/dist/maplibre-gl.css';
import type { MapMouseEvent } from '../edit/controller';
import type { Entity } from '../osm/model';
import { mercator, Renderer, type View } from '../render/renderer';
import { BACKGROUNDS, backgroundStyle, type Background } from './backgrounds';

setWorkerUrl(workerUrl);

/**
 * MapLibre zoom is defined for 512px tiles, Potlatch zoom ("scale") for 256px tiles, so Potlatch zoom is
 * MapLibre zoom + 1. MapCSS |z selectors use Potlatch zoom.
 */
export const ZOOM_OFFSET = 1;
/** Arrow keys pan by 100 pixels, as MapLibre's keyboard handler did, and with Shift by half the screen, in these directions. */
const HALF_PAN: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
/** A mouse that moves less than this many pixels while pressed clicks instead of dragging the map (MapLibre's clickTolerance). */
const CLICK_TOLERANCE = 3;

/** The map: MapLibre draws the background (raster or vector) and owns the camera; OSM data is drawn on an overlay canvas. */
export class MapView {
  map: MapLibreMap;
  renderer: Renderer;
  /** Mouse events for editing: presses and releases on the map, and moves while pressed or over the map. Returns whether the mouse now draws. */
  onMouse!: (event: MapMouseEvent, entity: Entity | null) => boolean;
  /** The mouse moved to a place without OSM data, or over an object (null). Returns whether an object of a layer is there. */
  onHoverLayers!: (at: { x: number; y: number } | null) => boolean;
  /** Draws on the layer above the data, such as the line being drawn. */
  drawDrag!: (ctx: CanvasRenderingContext2D) => void;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  /** The canvas of the layers below the data, which `D` does not dim. */
  private layerCanvas: HTMLCanvasElement;
  private layersDirty = false;
  /** Renderers of the layers to show below the data, the lowest one first. */
  layers: Renderer[] = [];
  private dragCanvas: HTMLCanvasElement;
  private dragCtx: CanvasRenderingContext2D;
  private dragPending = false;
  /** Where the mouse was pressed, and whether the press began on empty map, which MapLibre pans or box-zooms. */
  private press: { x: number; y: number; onMap: boolean; moved: boolean; ignored: boolean } | null = null;
  /** Where the mouse was last while it drags the background, with Space pressed. */
  private aligning: { x: number; y: number } | null = null;
  private spaceHeld = false;
  private hasBackground: boolean;
  /** How far the data is from the background, in Mercator units, so that they align (Potlatch 3 TileSet.offset_lon and offset_lat). */
  private offset = { x: 0, y: 0 };
  private lastViewKey = '';
  private dirty = true;

  /** Create the map in `container` at lat/lon and Potlatch zoom. */
  constructor(container: HTMLElement, renderer: Renderer, center: { lat: number; lon: number; zoom: number }, background: Background) {
    this.renderer = renderer;
    this.hasBackground = background.type !== 'none';
    this.map = new MapLibreMap({
      container,
      style: backgroundStyle(background),
      center: [center.lon, center.lat],
      zoom: center.zoom - ZOOM_OFFSET,
      maxZoom: 23 - ZOOM_OFFSET,
      dragRotate: false,
      doubleClickZoom: false,
      keyboard: false,
      pitchWithRotate: false,
      touchPitch: false,
      maxPitch: 0,
      attributionControl: false,
      canvasContextAttributes: { preserveDrawingBuffer: true }
    });
    this.map.touchZoomRotate.disableRotation();
    this.map.addControl(new NavigationControl({ showCompass: false }));
    this.map.addControl(new ScaleControl());
    this.map.addControl(new AttributionControl({ compact: false, customAttribution: 'Data © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>' }));

    this.layerCanvas = document.createElement('canvas');
    this.layerCanvas.className = 'p4-overlay';
    this.map.getCanvasContainer().appendChild(this.layerCanvas);
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'p4-overlay';
    this.map.getCanvasContainer().appendChild(this.canvas);
    this.ctx = this.canvas.getContext('2d')!;
    this.dragCanvas = document.createElement('canvas');
    this.dragCanvas.className = 'p4-overlay';
    this.map.getCanvasContainer().appendChild(this.dragCanvas);
    this.dragCtx = this.dragCanvas.getContext('2d')!;
    renderer.onImageLoad = () => this.redraw();

    this.map.on('render', () => this.drawIfChanged());
    this.map.on('resize', () => this.redraw());
    this.map.on('mousemove', e => {
      if (this.press) return;
      const hit = this.renderer.hitTest(e.point.x, e.point.y);
      this.map.getCanvas().style.cursor = this.onHoverLayers(hit ? null : e.point) || hit ? 'pointer' : '';
      if (hit !== this.renderer.selection.hover) {
        this.renderer.selection.hover = hit;
        this.redraw();
      }
    });
    document.addEventListener('keydown', e => {
      if (e.ctrlKey || e.altKey || e.metaKey || document.querySelector('dialog[open]')) return;
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.target instanceof HTMLTextAreaElement) return;
      const dir = HALF_PAN[e.key];
      if (dir) {
        e.preventDefault();
        const c = this.map.getContainer();
        this.map.panBy(e.shiftKey ? [dir[0] * c.clientWidth / 2, dir[1] * c.clientHeight / 2] : [dir[0] * 100, dir[1] * 100]);
      } else if (e.key === 'PageUp' || e.key === 'PageDown') {
        e.preventDefault();
        if (e.key === 'PageUp') this.map.zoomIn();
        else this.map.zoomOut();
      }
    });
    document.addEventListener('keydown', e => {
      const typing = e.target instanceof HTMLInputElement && e.target.type === 'text' || e.target instanceof HTMLTextAreaElement;
      if (e.code === 'Space' && !typing && !document.querySelector('dialog[open]')) this.spaceHeld = true;
    });
    document.addEventListener('keyup', e => { if (e.code === 'Space') this.spaceHeld = false; });
    window.addEventListener('blur', () => { this.spaceHeld = false; });
    new ResizeObserver(() => {
      this.map.resize();
      this.redraw();
    }).observe(container);
    const canvasContainer = this.map.getCanvasContainer();
    canvasContainer.addEventListener('mouseenter', () => {
      if (document.activeElement instanceof HTMLSelectElement) document.activeElement.blur();
    });
    canvasContainer.addEventListener('mousedown', e => {
      if (e.button !== 0) return;
      const p = this.point(e);
      if (this.spaceHeld) {
        this.aligning = p;
        this.map.dragPan.disable();
        this.map.boxZoom.disable();
        return;
      }
      const hit = this.renderer.hitTest(p.x, p.y);
      const draws = this.mouse('down', e, hit);
      this.press = { ...p, onMap: !hit && !draws, moved: false, ignored: false };
      if (!this.press.onMap) this.map.dragPan.disable();
      if (draws) this.map.boxZoom.disable();
    }, true);
    window.addEventListener('mousemove', e => {
      if (this.aligning) {
        if ((e.buttons & 1) === 0) this.endAlign();
        else this.align(this.point(e));
        return;
      }
      if (this.press && (e.buttons & 1) === 0) {
        this.release(e);
        return;
      }
      const p = this.point(e);
      if (this.press && (Math.abs(p.x - this.press.x) > CLICK_TOLERANCE || Math.abs(p.y - this.press.y) > CLICK_TOLERANCE)) this.press.moved = true;
      if (this.press?.onMap && this.press.moved) return;
      if (!this.press && !canvasContainer.contains(e.target as globalThis.Node)) return;
      this.mouse('move', e, this.renderer.hitTest(p.x, p.y));
    });
    window.addEventListener('mouseup', e => {
      if (e.button !== 0) return;
      if (this.aligning) this.endAlign();
      else if (this.press) this.release(e);
    });
  }

  /** Move the background with the mouse, below the data (Potlatch 3 DragBackground). */
  private align(p: { x: number; y: number }): void {
    const from = this.aligning!;
    this.aligning = p;
    if (!this.hasBackground) return;
    const { centerX, centerY } = this.view();
    const c = this.map.project(this.map.getCenter());
    this.map.setCenter(this.map.unproject([c.x - p.x + from.x, c.y - p.y + from.y]), { aligning: true });
    const now = MercatorCoordinate.fromLngLat(this.map.getCenter());
    this.offset = { x: centerX - now.x, y: centerY - now.y };
  }

  /** Stop moving the background. */
  private endAlign(): void {
    this.aligning = null;
    this.map.dragPan.enable();
    this.map.boxZoom.enable();
  }

  /** A position of the data as one of the background, which MapLibre knows, or with `sign` 1 the other way. */
  private shift(p: LngLat, sign: 1 | -1): LngLat {
    const { x, y } = this.offset;
    if (x === 0 && y === 0) return p;
    const m = MercatorCoordinate.fromLngLat(p);
    return new MercatorCoordinate(m.x + sign * x, m.y + sign * y).toLngLat();
  }

  /** The lat/lon at map pixels. */
  toLatLon(x: number, y: number): { lat: number; lon: number } {
    const { lat, lng } = this.shift(this.map.unproject([x, y]), 1);
    return { lat, lon: lng };
  }

  /** Map pixels of a lat/lon. */
  toPoint(lat: number, lon: number): { x: number; y: number } {
    return this.map.project(this.shift(new LngLat(lon, lat), -1));
  }

  /** The lat/lon at the middle of the map. */
  center(): { lat: number; lon: number } {
    const { lat, lng } = this.shift(this.map.getCenter(), 1);
    return { lat, lon: lng };
  }

  /** Move the map to a lat/lon. */
  panTo(lat: number, lon: number): void {
    this.map.panTo(this.shift(new LngLat(lon, lat), -1));
  }

  /** Show a lat/lon at a MapLibre zoom. */
  jumpTo(lat: number, lon: number, zoom: number): void {
    this.map.jumpTo({ center: this.shift(new LngLat(lon, lat), -1), zoom });
  }

  /** Show an area, with a margin in pixels, up to a MapLibre zoom. */
  fitBounds(area: { west: number; south: number; east: number; north: number }, padding: number, maxZoom: number): void {
    const [sw, ne] = [new LngLat(area.west, area.south), new LngLat(area.east, area.north)].map(p => this.shift(p, -1));
    this.map.fitBounds([sw, ne], { padding, maxZoom, duration: 0 });
  }

  /** Call `listener` after the map moved, but not while only the background does. */
  onMoveEnd(listener: () => void): void {
    this.map.on('moveend', e => { if (!('aligning' in e)) listener(); });
  }

  /** Call `listener` when a MapLibre style fails to load, but not for errors of its tiles or icons. */
  onStyleError(listener: () => void): void {
    this.map.on('error', e => {
      console.error(e.error);
      if (!this.hasStyle()) listener();
    });
  }

  /**
   * End a press where the button was released, or where the mouse first moved with no button pressed, as when the
   * window lost focus before the release.
   */
  private release(e: MouseEvent): void {
    const press = this.press!;
    this.press = null;
    this.map.dragPan.enable();
    this.map.boxZoom.enable();
    if (press.ignored || (press.onMap && press.moved)) return;
    const p = this.point(e);
    this.mouse('up', e, this.renderer.hitTest(p.x, p.y));
  }

  /** Do not pass on the release of a mouse button that is pressed now. */
  ignorePress(): void {
    if (this.press) this.press.ignored = true;
  }

  /** Map pixels of a mouse event. */
  private point(e: MouseEvent): { x: number; y: number } {
    const r = this.map.getCanvasContainer().getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  /** The lat/lon at a position in the window, or null where the map is not, or is covered. */
  latLonAt(x: number, y: number): { lat: number; lon: number } | null {
    const container = this.map.getCanvasContainer();
    if (!container.contains(document.elementFromPoint(x, y))) return null;
    const r = container.getBoundingClientRect();
    return this.toLatLon(x - r.left, y - r.top);
  }

  /** Pass a mouse event on to editing, with its lat/lon. Returns whether the mouse now draws. */
  private mouse(type: MapMouseEvent['type'], e: MouseEvent, entity: Entity | null): boolean {
    const { x, y } = this.point(e);
    return this.onMouse({ type, x, y, ...this.toLatLon(x, y), shiftKey: e.shiftKey, ctrlKey: e.ctrlKey || e.metaKey, altKey: e.altKey }, entity);
  }

  /** Current Potlatch zoom (integer, as used by MapCSS). */
  get zoom(): number {
    return Math.floor(this.map.getZoom() + ZOOM_OFFSET + 1e-6);
  }

  /** How far the data is from the background, to give back to `setBackground`. */
  get alignment(): { x: number; y: number } {
    return this.offset;
  }

  /** Whether the background is there: at once for map images, and after loading its file for a MapLibre style. */
  hasStyle(): boolean {
    return !this.hasBackground || Object.keys(this.map.getStyle()?.sources ?? {}).length > 0;
  }

  /** Switch background, which starts unaligned as in Potlatch 3. MapLibre replaces the style; the overlay is unaffected. */
  setBackground(bg: Background, alignment = { x: 0, y: 0 }): void {
    if (this.offset.x !== alignment.x || this.offset.y !== alignment.y) {
      const { lat, lon } = this.center();
      this.offset = alignment;
      this.map.setCenter(this.shift(new LngLat(lon, lat), -1), { aligning: true });
    }
    this.hasBackground = bg.type !== 'none';
    // Without this, hasStyle would find the previous background, which MapLibre keeps until the new one is there
    if (bg.type === 'vector') this.map.setStyle(backgroundStyle(BACKGROUNDS[0]));
    this.map.setStyle(backgroundStyle(bg));
  }

  /** Sharpen the background, as Potlatch 3's "sharpen" option did, with the filter in index.html. */
  setSharpening(sharpen: boolean): void {
    this.map.getCanvas().style.filter = sharpen ? 'url(#sharpen)' : '';
  }

  /** Dim the background, as Potlatch 3's "dim" option did. */
  setDimming(dim: boolean): void {
    this.map.getCanvas().style.opacity = dim ? '0.5' : '';
  }

  /** Request a redraw of the overlay on the next frame. */
  redraw(): void {
    this.dirty = true;
    this.map.triggerRepaint();
  }

  /** Request a redraw of the layers below the data on the next frame. */
  redrawLayers(): void {
    this.layersDirty = true;
    this.map.triggerRepaint();
  }

  /** Redraw the layer above the data on the next frame. */
  redrawDrag(): void {
    if (this.dragPending) return;
    this.dragPending = true;
    requestAnimationFrame(() => {
      this.dragPending = false;
      this.paintDrag();
    });
  }

  /** Dim the data, as Potlatch 3's D key does. */
  toggleDataDimming(): void {
    this.canvas.style.opacity = this.canvas.style.opacity ? '' : '0.3';
  }

  /** Draw the layer above the data now. */
  private paintDrag(): void {
    const v = this.view();
    const dpr = window.devicePixelRatio;
    this.sizeCanvas(this.dragCanvas, v.width, v.height, dpr);
    this.dragCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.dragCtx.clearRect(0, 0, v.width, v.height);
    for (const renderer of [...this.layers, this.renderer]) {
      if (renderer.dragged.size === 0) continue;
      this.dragCtx.translate(renderer.dragOffset.x, renderer.dragOffset.y);
      renderer.draw(this.dragCtx, v, true);
      this.dragCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    this.drawDrag(this.dragCtx);
  }

  /** Give a canvas the size of the view at the screen's pixel density. */
  private sizeCanvas(canvas: HTMLCanvasElement, width: number, height: number, dpr: number): void {
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    }
  }

  /** Whether the overlay has been drawn since the last redraw request. */
  get drawn(): boolean {
    return !this.dirty && !this.layersDirty;
  }

  /** The current screen transform. */
  view(): View {
    const c = this.map.getCenter();
    const [cx, cy] = mercator(c.lng, c.lat);
    const container = this.map.getContainer();
    return {
      width: container.clientWidth,
      height: container.clientHeight,
      centerX: cx + this.offset.x,
      centerY: cy + this.offset.y,
      worldSize: 512 * Math.pow(2, this.map.getZoom()),
      zoom: this.zoom
    };
  }

  /** Visible bounds in degrees. */
  bounds(): { west: number; south: number; east: number; north: number } {
    const b = this.map.getBounds();
    const [sw, ne] = [b.getSouthWest(), b.getNorthEast()].map(p => this.shift(p, 1));
    return { west: sw.lng, south: sw.lat, east: ne.lng, north: ne.lat };
  }

  /** Redraw the overlay in MapLibre's render frame when the camera moved or something changed. */
  private drawIfChanged(): void {
    const v = this.view();
    const key = `${v.width}x${v.height}@${v.centerX.toFixed(12)},${v.centerY.toFixed(12)},${v.worldSize}`;
    if (this.layersDirty || key !== this.lastViewKey) this.drawLayers(v);
    if (!this.dirty && key === this.lastViewKey) return;
    this.lastViewKey = key;
    this.dirty = false;
    const dpr = window.devicePixelRatio;
    this.sizeCanvas(this.canvas, v.width, v.height, dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.ctx.clearRect(0, 0, v.width, v.height);
    this.renderer.draw(this.ctx, v);
    this.paintDrag();
  }

  /** Draw the layers below the data. */
  private drawLayers(v: View): void {
    this.layersDirty = false;
    this.layerCanvas.hidden = this.layers.length === 0;
    if (this.layerCanvas.hidden) return;
    const dpr = window.devicePixelRatio;
    this.sizeCanvas(this.layerCanvas, v.width, v.height, dpr);
    const ctx = this.layerCanvas.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, v.width, v.height);
    for (const layer of this.layers) layer.draw(ctx, v);
  }
}
