import { Map as MapLibreMap, AttributionControl, NavigationControl, ScaleControl, setWorkerUrl } from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import 'maplibre-gl/dist/maplibre-gl.css';
import type { Entity } from '../osm/model';
import { mercator, Renderer, type View } from '../render/renderer';
import { backgroundStyle, type Background } from './backgrounds';

setWorkerUrl(workerUrl);

/**
 * MapLibre zoom is defined for 512px tiles, Potlatch zoom ("scale") for 256px tiles, so Potlatch zoom is
 * MapLibre zoom + 1. MapCSS |z selectors use Potlatch zoom.
 */
export const ZOOM_OFFSET = 1;
/** Shift+arrow keys pan by half the screen in these directions. */
const HALF_PAN: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

/** The map: MapLibre draws the background (raster or vector) and owns the camera; OSM data is drawn on an overlay canvas. */
export class MapView {
  map: MapLibreMap;
  renderer: Renderer;
  onSelect: (entity: Entity | null) => void = () => {};
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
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
      pitchWithRotate: false,
      touchPitch: false,
      maxPitch: 0,
      attributionControl: false,
      canvasContextAttributes: { preserveDrawingBuffer: true }
    });
    this.map.touchZoomRotate.disableRotation();
    this.map.keyboard.disableRotation();
    this.map.addControl(new NavigationControl({ showCompass: false }));
    this.map.addControl(new ScaleControl());
    this.map.addControl(new AttributionControl({ compact: false, customAttribution: 'Data © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>' }));

    this.canvas = document.createElement('canvas');
    this.canvas.className = 'p4-overlay';
    this.map.getCanvasContainer().appendChild(this.canvas);
    this.ctx = this.canvas.getContext('2d')!;
    renderer.onImageLoad = () => this.redraw();

    this.map.on('render', () => this.drawIfChanged());
    this.map.on('resize', () => this.redraw());
    this.map.on('mousemove', e => {
      const hit = this.renderer.hitTest(e.point.x, e.point.y);
      this.map.getCanvas().style.cursor = hit ? 'pointer' : '';
      if (hit !== this.renderer.selection.hover) {
        this.renderer.selection.hover = hit;
        this.redraw();
      }
    });
    this.map.getCanvasContainer().addEventListener('keydown', e => {
      const dir = HALF_PAN[e.key];
      if (!dir || !e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
      e.preventDefault();
      const c = this.map.getContainer();
      this.map.panBy([dir[0] * c.clientWidth / 2, dir[1] * c.clientHeight / 2]);
    });
    this.map.on('click', e => {
      const hit = this.renderer.hitTest(e.point.x, e.point.y);
      this.select(hit);
    });
  }

  /** Current Potlatch zoom (integer, as used by MapCSS). */
  get zoom(): number {
    return Math.floor(this.map.getZoom() + ZOOM_OFFSET + 1e-6);
  }

  /** Select an entity (or nothing) and redraw. */
  select(entity: Entity | null): void {
    this.renderer.selection.selected = entity;
    this.redraw();
    this.onSelect(entity);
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
    const dpr = window.devicePixelRatio || 1;
    if (this.canvas.width !== Math.round(v.width * dpr) || this.canvas.height !== Math.round(v.height * dpr)) {
      this.canvas.width = Math.round(v.width * dpr);
      this.canvas.height = Math.round(v.height * dpr);
      this.canvas.style.width = `${v.width}px`;
      this.canvas.style.height = `${v.height}px`;
    }
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.renderer.draw(this.ctx, v);
  }
}
