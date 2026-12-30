import { Map as MapLibreMap, AttributionControl, NavigationControl, ScaleControl, setWorkerUrl } from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import 'maplibre-gl/dist/maplibre-gl.css';
import type { MapMouseEvent } from '../edit/controller';
import type { Entity } from '../osm/model';
import { mercator, Renderer, type View } from '../render/renderer';
import { backgroundStyle, type Background } from './backgrounds';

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
  /** Draws on the layer above the data, such as the line being drawn. */
  drawDrag!: (ctx: CanvasRenderingContext2D) => void;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private dragCanvas: HTMLCanvasElement;
  private dragCtx: CanvasRenderingContext2D;
  private dragPending = false;
  /** Where the mouse was pressed, and whether the press began on empty map, which MapLibre pans or box-zooms. */
  private press: { x: number; y: number; onMap: boolean; moved: boolean; ignored: boolean } | null = null;
  private lastViewKey = '';
  private dirty = true;

  /** Create the map in `container` at lat/lon and Potlatch zoom. */
  constructor(container: HTMLElement, renderer: Renderer, center: { lat: number; lon: number; zoom: number }, background: Background) {
    this.renderer = renderer;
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
      this.map.getCanvas().style.cursor = hit ? 'pointer' : '';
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
    new ResizeObserver(() => {
      this.map.resize();
      this.redraw();
    }).observe(container);
    const canvasContainer = this.map.getCanvasContainer();
    canvasContainer.addEventListener('mousedown', e => {
      if (e.button !== 0) return;
      const p = this.point(e);
      const hit = this.renderer.hitTest(p.x, p.y);
      const draws = this.mouse('down', e, hit);
      this.press = { ...p, onMap: !hit && !draws, moved: false, ignored: false };
      if (!this.press.onMap) this.map.dragPan.disable();
      if (draws) this.map.boxZoom.disable();
    }, true);
    window.addEventListener('mousemove', e => {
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
      if (e.button === 0 && this.press) this.release(e);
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
    const ll = this.map.unproject([x - r.left, y - r.top]);
    return { lat: ll.lat, lon: ll.lng };
  }

  /** Pass a mouse event on to editing, with its lat/lon. Returns whether the mouse now draws. */
  private mouse(type: MapMouseEvent['type'], e: MouseEvent, entity: Entity | null): boolean {
    const { x, y } = this.point(e);
    const ll = this.map.unproject([x, y]);
    return this.onMouse({ type, x, y, lat: ll.lat, lon: ll.lng, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey || e.metaKey, altKey: e.altKey }, entity);
  }

  /** Current Potlatch zoom (integer, as used by MapCSS). */
  get zoom(): number {
    return Math.floor(this.map.getZoom() + ZOOM_OFFSET + 1e-6);
  }

  /** Switch background. MapLibre replaces the style; the overlay is unaffected. */
  setBackground(bg: Background): void {
    this.map.setStyle(backgroundStyle(bg));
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
    if (this.renderer.dragged.size > 0) {
      this.dragCtx.translate(this.renderer.dragOffset.x, this.renderer.dragOffset.y);
      this.renderer.draw(this.dragCtx, v, true);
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
    return !this.dirty;
  }

  /** The current screen transform. */
  view(): View {
    const c = this.map.getCenter();
    const [cx, cy] = mercator(c.lng, c.lat);
    const container = this.map.getContainer();
    return {
      width: container.clientWidth,
      height: container.clientHeight,
      centerX: cx,
      centerY: cy,
      worldSize: 512 * Math.pow(2, this.map.getZoom()),
      zoom: this.zoom
    };
  }

  /** Visible bounds in degrees. */
  bounds(): { west: number; south: number; east: number; north: number } {
    const b = this.map.getBounds();
    return { west: b.getWest(), south: b.getSouth(), east: b.getEast(), north: b.getNorth() };
  }

  /** Redraw the overlay in MapLibre's render frame when the camera moved or something changed. */
  private drawIfChanged(): void {
    const v = this.view();
    const key = `${v.width}x${v.height}@${v.centerX},${v.centerY},${v.worldSize}`;
    if (!this.dirty && key === this.lastViewKey) return;
    this.lastViewKey = key;
    this.dirty = false;
    const dpr = window.devicePixelRatio;
    this.sizeCanvas(this.canvas, v.width, v.height, dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.renderer.draw(this.ctx, v);
    this.paintDrag();
  }
}
