import { Entity, Graph, Node, Relation, Way } from '../osm/model';
import { multipolygonRings, type Polygon } from '../osm/multipolygon';
import type { RuleSet, StyleTags } from '../mapcss/ruleset';
import type { Style, StyleList } from '../mapcss/styles';

/** Lowest and highest OSM layer drawn, as in Potlatch 3 (MapPaint minlayer/maxlayer). */
const MIN_LAYER = -5;
const MAX_LAYER = 5;
/** Minimum hit zone width in pixels (Potlatch 3 WayUI/NodeUI maxwidth). */
const MIN_HIT = 4;
/** Hebrew, Arabic and other right-to-left scripts. */
const RTL = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;

/** Screen transform: Web Mercator x/y in 0..1 to CSS pixels. */
export interface View {
  width: number;
  height: number;
  centerX: number;
  centerY: number;
  worldSize: number;
  zoom: number;
}

/** Interaction state that becomes MapCSS state classes. */
export interface Selection {
  selected: Entity | null;
  hover: Entity | null;
  /** Further entities selected together with `selected`. */
  multiple?: Entity[];
  /** The way whose nodes are shown as its vertices, if any; without it, a selected way's nodes are shown. */
  way?: Way | null;
  /** A way that drawing hovers over, whose nodes are shown (Potlatch 3 hoverway). */
  hoverWay?: Way | null;
  /** The from and to ways of the turn restrictions being shown (Potlatch 3 restrictfrom and restrictto). */
  restrictFrom?: Way[];
  restrictTo?: Way[];
}

type Op = (ctx: CanvasRenderingContext2D) => void;

interface LayerBucket {
  fill: Map<number, Op[]>;
  casing: Op[];
  stroke: Map<number, Op[]>;
  names: Op[];
  wayHits: Hit[];
  nodeHits: Hit[];
}

interface Hit {
  entity: Entity;
  width: number;
  points: [number, number][];
}

/** Web Mercator projection of lon/lat to 0..1. */
export function mercator(lon: number, lat: number): [number, number] {
  const x = (lon + 180) / 360;
  const s = Math.sin(lat * Math.PI / 180);
  const y = 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
  return [x, y];
}

/** Convert a Potlatch colour integer and opacity to a CSS colour. */
function rgba(color: number, opacity: number): string {
  const c = isNaN(color) ? 0 : color;
  return `rgba(${(c >> 16) & 255},${(c >> 8) & 255},${c & 255},${opacity})`;
}

/** Flash treats an unset or zero opacity as 1. */
function opacityOr1(v: number): number {
  return v ? v : 1;
}

/** Flash line cap names to canvas names. */
function lineCap(v: string | null): CanvasLineCap {
  return v === 'round' ? 'round' : v === 'square' ? 'square' : 'butt';
}

/** Flash line join names to canvas names (Potlatch's default is round). */
function lineJoin(v: string | null): CanvasLineJoin {
  return v === 'miter' ? 'miter' : v === 'bevel' ? 'bevel' : 'round';
}

/** Draws OSM data with a Potlatch MapCSS ruleset on a 2D canvas, in Potlatch 3's layer order. */
export class Renderer {
  graph: Graph;
  ruleset: RuleSet | null = null;
  selection: Selection = { selected: null, hover: null };
  images = new Map<string, HTMLImageElement>();
  onImageLoad: () => void = () => {};
  /** Ways and nodes being dragged: `draw` leaves them out, and draws only them when asked, on the drag layer. */
  dragged = new Set<Entity>();
  /** Ways and nodes that the file of a layer deletes, which get the MapCSS class `:deleted`. */
  deleted: Set<Entity> | null = null;
  /** How far the dragged entities are drawn from their places, in pixels. */
  dragOffset = { x: 0, y: 0 };
  private projected = new Map<Node, [number, number, number, number]>();
  private styleCache = new Map<Entity, { key: string; sl: StyleList; tags: StyleTags }>();
  private areaStyleCache = new Map<Entity, { key: string; sl: StyleList; tags: StyleTags }>();
  private rings = new Map<Relation, Polygon[]>();
  private hits: Hit[] = [];
  /** Nodes with another node at the same place, which get the MapCSS class `:dupe`; null once nodes may have changed. */
  private dupes: Set<Node> | null = null;

  /** Create a renderer for `graph`. */
  constructor(graph: Graph) {
    this.graph = graph;
  }

  /** Use a new ruleset and drop cached styles. */
  setRuleset(ruleset: RuleSet): void {
    this.ruleset = ruleset;
    this.styleCache.clear();
    for (const f of ruleset.imageFiles()) this.loadImage(f);
  }

  /** Forget cached projections and styles after the graph changed. */
  invalidate(): void {
    this.styleCache.clear();
    this.areaStyleCache.clear();
    this.projected.clear();
    this.rings.clear();
    this.dupes = null;
  }

  /** Forget what an edit may have changed: projections and styles check their node's position and tags themselves. */
  invalidateEdits(): void {
    this.rings.clear();
    this.dupes = null;
  }

  /** Start loading an icon or fill image referenced by the stylesheet. */
  private loadImage(file: string): void {
    if (this.images.has(file)) return;
    const img = new Image();
    img.onload = () => this.onImageLoad();
    img.src = file;
    this.images.set(file, img);
  }

  /** Projected position of a node, cached while the node stays in place. */
  private project(n: Node): [number, number] {
    const p = this.projected.get(n);
    if (p && p[2] === n.lat && p[3] === n.lon) return [p[0], p[1]];
    const [x, y] = mercator(n.lon, n.lat);
    this.projected.set(n, [x, y, n.lat, n.lon]);
    this.dupes = null;
    return [x, y];
  }

  /** Mercator x of a node relative to the view centre, wrapped across the antimeridian. */
  private relX(x: number, view: View): number {
    const dx = x - view.centerX;
    return dx - Math.round(dx);
  }

  /** Screen position of a node in `view`. */
  private screen(n: Node, view: View): [number, number] {
    const [x, y] = this.project(n);
    return [this.relX(x, view) * view.worldSize + view.width / 2, (y - view.centerY) * view.worldSize + view.height / 2];
  }

  /** Whether any of `nodes` could be on screen, by their bounding box. */
  private visible(nodes: Node[], view: View): boolean {
    const halfW = view.width / 2 / view.worldSize;
    const halfH = view.height / 2 / view.worldSize;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const n of nodes) {
      const [px, py] = this.project(n);
      const x = this.relX(px, view);
      const y = py - view.centerY;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    return !(x1 < -halfW || x0 > halfW || y1 < -halfH || y0 > halfH);
  }

  /** StyleList for an entity with its state classes, cached per zoom, state and tags. */
  private styles(entity: Entity, baseTags: StyleTags, classes: string[], zoom: number, styleUntagged = true, cache: Map<Entity, { key: string; sl: StyleList; tags: StyleTags }> = this.styleCache, cacheKey: Entity = entity): { sl: StyleList; tags: StyleTags } {
    const key = `${zoom}|${classes.join(',')}|${JSON.stringify(baseTags)}`;
    const cached = cache.get(cacheKey);
    if (cached && cached.key === key) return cached;
    const tags: StyleTags = { ...baseTags };
    for (const c of classes) tags[`:${c}`] = 'yes';
    const sl = this.ruleset!.getStyles(entity, tags, zoom, styleUntagged);
    const entry = { key, sl, tags };
    cache.set(cacheKey, entry);
    return entry;
  }

  /** Draw everything visible in `view` onto `ctx` except the dragged entities, or with `dragged`, only those. */
  draw(ctx: CanvasRenderingContext2D, view: View, dragged = false): void {
    if (!dragged) this.hits = [];
    if (!this.ruleset) return;
    const buckets: LayerBucket[] = [];
    for (let l = MIN_LAYER; l <= MAX_LAYER; l++) buckets.push({ fill: new Map(), casing: [], stroke: new Map(), names: [], wayHits: [], nodeHits: [] });
    const bucket = (layer: number) => buckets[Math.min(Math.max(Math.round(layer) || 0, MIN_LAYER), MAX_LAYER) - MIN_LAYER];
    const selectedWay = this.selection.way !== undefined ? this.selection.way : this.selection.selected instanceof Way ? this.selection.selected : null;
    const hoverWay = this.selection.hoverWay ?? null;
    const vertexLayers = new Map<Node, number>();

    if (!dragged) {
      for (const rel of this.graph.relations.values()) {
        if (rel.tags.type === 'multipolygon' && !rel.deleted) this.drawMultipolygon(rel, view, bucket);
      }
    }

    const ways = dragged ? [...this.dragged].filter(e => e instanceof Way) : this.graph.ways.values();
    for (const way of ways) {
      if (way.nodes.length === 0 || this.dragged.has(way) !== dragged || !this.visible(way.nodes, view)) continue;
      const layer = this.drawWay(way, view, bucket);
      for (const n of way.nodes) if (!vertexLayers.has(n)) vertexLayers.set(n, layer);
    }

    const dupes = this.dupes ??= new Set(Graph.samePlace(this.graph.nodes.values()).flat());
    const nodes = dragged ? [...this.dragged].filter(e => e instanceof Node) : this.graph.nodes.values();
    for (const node of nodes) {
      if (node.deleted || this.dragged.has(node) !== dragged || !this.visible([node], view)) continue;
      const inWay = node.hasParentWays;
      if (inWay && !vertexLayers.has(node)) continue;
      const classes: string[] = [];
      if (!inWay) classes.push('poi');
      if (node.numParentWays > 1) classes.push('junction');
      if (node.hasInterestingTags()) classes.push('hasTags');
      if (dupes.has(node)) classes.push('dupe');
      if (selectedWay && node.parents.has(selectedWay)) classes.push('selectedway');
      if (hoverWay && node.parents.has(hoverWay)) classes.push('hoverway');
      if (this.isSelected(node)) classes.push('selected');
      if (this.selection.hover === node) classes.push('hover');
      if (this.deleted?.has(node)) classes.push('deleted');
      if (inWay && !node.hasTags() && !classes.includes('dupe') && !classes.includes('selectedway') && !classes.includes('hoverway') && !classes.includes('selected')) continue;
      const layer = inWay ? vertexLayers.get(node)! : MAX_LAYER;
      this.drawNode(node, classes, view, layer, bucket);
    }

    for (const b of buckets) {
      for (const k of [...b.fill.keys()].sort((p, q) => p - q)) for (const op of b.fill.get(k)!) op(ctx);
      for (const op of b.casing) op(ctx);
      for (const k of [...b.stroke.keys()].sort((p, q) => p - q)) for (const op of b.stroke.get(k)!) op(ctx);
      for (const op of b.names) op(ctx);
    }
    if (!dragged) for (const b of buckets) this.hits.push(...b.wayHits, ...b.nodeHits);
  }

  /** Add one way's drawing operations to the layer buckets; returns its OSM layer. */
  private drawWay(way: Way, view: View, bucket: (layer: number) => LayerBucket): number {
    const multis = way.findParentRelationsOfType('multipolygon', 'outer');
    let isArea = way.isArea();
    let baseTags = way.tags;
    // An untagged outer way is styled with its multipolygon's tags, as in Potlatch 3, but its fill is
    // drawn once for the whole relation by drawMultipolygon, and so is its label once the rings close.
    const useRelationTags = !way.hasInterestingTags() && multis.length > 0;
    const labelledByRelation = useRelationTags && (this.rings.get(multis[0])?.length ?? 0) > 0;
    if (useRelationTags) {
      baseTags = multis[0].tags;
      isArea = true;
    }
    const classes: string[] = [];
    if (isArea) classes.push('area');
    if (this.isSelected(way) || this.isMemberOf(way, this.selection.selected)) classes.push('selected');
    if (this.selection.hover === way || this.isMemberOf(way, this.selection.hover)) classes.push('hover');
    if (this.selection.restrictFrom?.includes(way)) classes.push('restrictfrom');
    if (this.selection.restrictTo?.includes(way)) classes.push('restrictto');
    if (this.deleted?.has(way)) classes.push('deleted');
    const { sl, tags } = this.styles(way, baseTags, classes, view.zoom);
    let layer = sl.layerOverride();
    if (isNaN(layer)) layer = tags.layer ? Math.min(Math.max(Number(tags.layer) || 0, MIN_LAYER), MAX_LAYER) : 0;
    const b = bucket(layer);

    const points = way.nodes.map(n => this.screen(n, view));
    const path = () => {
      const p = new Path2D();
      points.forEach(([x, y], i) => (i === 0 ? p.moveTo(x, y) : p.lineTo(x, y)));
      if (way.isArea()) p.closePath();
      return p;
    };
    // As in Potlatch 3 (WayUI.solidLines), an outer way's solid strokes and casings, including the selection
    // highlight, also run along its multipolygons' inner ways.
    const inners = multis.flatMap(m => m.findMembersByRole('inner'));
    const innerPoints = inners.map(w => w.nodes.map(n => this.screen(n, view)));
    const solidPath = () => {
      const p = path();
      innerPoints.forEach((ring, r) => {
        ring.forEach(([x, y], i) => (i === 0 ? p.moveTo(x, y) : p.lineTo(x, y)));
        if (inners[r].isArea()) p.closePath();
      });
      return p;
    };
    const push = (m: Map<number, Op[]>, sub: number, op: Op) => {
      if (!m.has(sub)) m.set(sub, []);
      m.get(sub)!.push(op);
    };

    let maxwidth = MIN_HIT;
    let interactive = false;
    let drawn = false;
    for (const subpart of sl.subparts) {
      const s = sl.shapeStyles[subpart];
      if (s) {
        interactive ||= s.interactive;
        if (s.num('width')) {
          const dashes = s.arr('dashes');
          push(b.stroke, s.sublayer, ctx => {
            ctx.save();
            ctx.lineWidth = s.num('width');
            ctx.strokeStyle = rgba(s.num('color'), opacityOr1(s.num('opacity')));
            ctx.lineCap = lineCap(s.str('linecap'));
            ctx.lineJoin = lineJoin(s.str('linejoin'));
            ctx.setLineDash(dashes);
            ctx.stroke(dashes.length > 0 ? path() : solidPath());
            ctx.restore();
            if (dashes.length > 0 && s.str('line_style')) this.lineDecoration(ctx, s, points);
          });
          drawn = true;
          if (s.interactive) maxwidth = Math.max(maxwidth, s.num('width'));
        }
        if ((!isNaN(s.num('fill_color')) || s.str('fill_image')) && !useRelationTags) {
          push(b.fill, s.sublayer, ctx => {
            ctx.save();
            const img = s.str('fill_image') ? this.images.get(s.str('fill_image')!) : undefined;
            ctx.fillStyle = img && img.complete && img.naturalWidth ? ctx.createPattern(img, 'repeat')! : rgba(s.num('fill_color'), opacityOr1(s.num('fill_opacity')));
            ctx.fill(path(), 'evenodd');
            ctx.restore();
          });
          drawn = true;
        }
        if (s.num('casing_width')) {
          const dashes = s.arr('casing_dashes');
          b.casing.push(ctx => {
            ctx.save();
            ctx.lineWidth = (s.num('width') || 0) + s.num('casing_width');
            ctx.strokeStyle = rgba(s.num('casing_color'), opacityOr1(s.num('casing_opacity')));
            ctx.lineCap = lineCap(s.str('linecap'));
            ctx.lineJoin = lineJoin(s.str('linejoin'));
            ctx.setLineDash(dashes);
            ctx.stroke(dashes.length > 0 ? path() : solidPath());
            ctx.restore();
          });
          drawn = true;
          if (s.interactive) maxwidth = Math.max(maxwidth, s.num('casing_width'));
        }
      }
      const t = sl.textStyles[subpart];
      if (t && !labelledByRelation) {
        interactive ||= t.interactive;
        const text = t.str('text') ? tags[t.str('text')!] : undefined;
        if (text) {
          b.names.push(ctx => {
            const label = t.bool('font_caps') ? text.toUpperCase() : text;
            if (t.bool('text_center')) {
              const c = this.centroid(points, isArea)!;
              this.writeLabel(ctx, t, label, c[0], c[1]);
            } else {
              this.writeNameOnPath(ctx, t, label, points, t.num('text_offset') || 0);
            }
          });
        }
      }
    }
    if (drawn && interactive) b.wayHits.push({ entity: way, width: maxwidth, points });
    return layer;
  }

  /**
   * Fill a multipolygon relation once, as polygons of closed outer rings with their holes. It is styled
   * with the relation's tags and the :area class, matched as its first outer way so that the Potlatch 3
   * stylesheets' way selectors apply. Strokes stay with the member ways; the label is written once, on the
   * largest polygon as clipped to the view.
   */
  private drawMultipolygon(rel: Relation, view: View, bucket: (layer: number) => LayerBucket): void {
    let polygons = this.rings.get(rel);
    if (!polygons) {
      polygons = multipolygonRings(rel);
      this.rings.set(rel, polygons);
    }
    const visible = polygons.filter(p => this.visible(p.outer, view));
    if (visible.length === 0) return;
    const proxy = rel.findMembersByRole('outer')[0] ?? rel.findMembersByRole('')[0];
    const { sl, tags } = this.styles(proxy, rel.tags, ['area'], view.zoom, true, this.areaStyleCache, rel);
    let layer = sl.layerOverride();
    if (isNaN(layer)) layer = tags.layer ? Math.min(Math.max(Number(tags.layer) || 0, MIN_LAYER), MAX_LAYER) : 0;
    const b = bucket(layer);
    const path = () => {
      const p = new Path2D();
      for (const poly of visible) {
        for (const ring of [poly.outer, ...poly.inners]) {
          ring.forEach((n, i) => {
            const [x, y] = this.screen(n, view);
            if (i === 0) p.moveTo(x, y);
            else p.lineTo(x, y);
          });
          p.closePath();
        }
      }
      return p;
    };
    for (const subpart of sl.subparts) {
      const s = sl.shapeStyles[subpart];
      if (!s || (isNaN(s.num('fill_color')) && !s.str('fill_image'))) continue;
      if (!b.fill.has(s.sublayer)) b.fill.set(s.sublayer, []);
      b.fill.get(s.sublayer)!.push(ctx => {
        ctx.save();
        const img = s.str('fill_image') ? this.images.get(s.str('fill_image')!) : undefined;
        ctx.fillStyle = img && img.complete && img.naturalWidth ? ctx.createPattern(img, 'repeat')! : rgba(s.num('fill_color'), opacityOr1(s.num('fill_opacity')));
        ctx.fill(path(), 'evenodd');
        ctx.restore();
      });
    }
    const area = (pts: [number, number][]) => Math.abs(pts.reduce((a, [x0, y0], i) => a + x0 * pts[(i + 1) % pts.length][1] - pts[(i + 1) % pts.length][0] * y0, 0));
    for (const subpart of sl.subparts) {
      const t = sl.textStyles[subpart];
      const text = t && t.str('text') ? tags[t.str('text')!] : undefined;
      if (!text) continue;
      b.names.push(ctx => {
        const rings = visible.map(p => clipToRect(p.outer.map(n => this.screen(n, view)), view.width, view.height));
        const points = rings.reduce((m, r) => (area(r) > area(m) ? r : m));
        const label = t.bool('font_caps') ? text.toUpperCase() : text;
        if (t.bool('text_center')) {
          const c = this.centroid(points, true);
          if (c) this.writeLabel(ctx, t, label, c[0], c[1]);
        } else {
          this.writeNameOnPath(ctx, t, label, points, t.num('text_offset') || 0);
        }
      });
    }
  }

  /** Whether `way` is drawn as part of `entity`, a multipolygon relation selected or hovered as a whole. */
  private isMemberOf(way: Way, entity: Entity | null): boolean {
    return entity instanceof Relation && way.parents.has(entity);
  }

  /** Whether the stylesheet fills multipolygon `rel` at `zoom`, styled from a loaded outer way as in drawMultipolygon. */
  fillsArea(rel: Relation, zoom: number): boolean {
    const proxy = rel.findMembersByRole('outer')[0] ?? rel.findMembersByRole('')[0];
    if (!proxy || !this.ruleset) return false;
    const { sl } = this.styles(proxy, rel.tags, ['area'], zoom, true, this.areaStyleCache, rel);
    return sl.subparts.some(subpart => {
      const s = sl.shapeStyles[subpart];
      return !!s && (!isNaN(s.num('fill_color')) || !!s.str('fill_image'));
    });
  }

  /** Add one node's drawing operations (icon, shape, label) to the layer buckets. */
  private drawNode(node: Node, classes: string[], view: View, layer: number, bucket: (layer: number) => LayerBucket): void {
    const { sl, tags } = this.styles(node, node.tags, classes, view.zoom, !node.hasParentWays);
    if (!sl.hasStyles()) return;
    const b = bucket(isNaN(sl.layerOverride()) ? layer : sl.layerOverride());
    const [x, y] = this.screen(node, view);
    let maxwidth = MIN_HIT;
    let interactive = false;
    let drawn = false;
    for (const subpart of sl.subparts) {
      const ps = sl.pointStyles[subpart];
      if (ps) {
        interactive ||= ps.interactive;
        drawn = true;
        const icon = ps.str('icon_image');
        const shape = sl.shapeStyles[subpart];
        const w = ps.num('icon_width');
        const op: Op = ctx => {
          ctx.save();
          ctx.translate(x, y);
          if (ps.num('rotation')) ctx.rotate(ps.num('rotation') * Math.PI / 180);
          if (icon === 'square' || icon === 'circle' || icon === 'cross') {
            this.drawShapeIcon(ctx, icon, w, shape);
          } else if (icon) {
            const img = this.images.get(icon);
            if (img && img.complete && img.naturalWidth) ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
          }
          ctx.restore();
        };
        if (!b.stroke.has(ps.sublayer)) b.stroke.set(ps.sublayer, []);
        b.stroke.get(ps.sublayer)!.push(op);
        if (ps.interactive) {
          const img = icon ? this.images.get(icon) : undefined;
          maxwidth = Math.max(maxwidth, w || (img ? img.naturalWidth : 0));
        }
      }
      const t = sl.textStyles[subpart];
      if (t) {
        interactive ||= t.interactive;
        const text = t.str('text') ? tags[t.str('text')!] : undefined;
        if (text) b.names.push(ctx => this.writeLabel(ctx, t, t.bool('font_caps') ? text.toUpperCase() : text, x, y));
      }
    }
    if (drawn && interactive) b.nodeHits.push({ entity: node, width: maxwidth, points: [[x, y]] });
  }

  /** Draw a square, circle or cross icon coloured by the subpart's shape style (Potlatch 3 NodeUI.styleIcon). */
  private drawShapeIcon(ctx: CanvasRenderingContext2D, icon: string, w: number, s: Style | undefined): void {
    const hasFill = s && !isNaN(s.num('color'));
    const hasCasing = s && (s.num('casing_width') || !isNaN(s.num('casing_color')));
    const p = new Path2D();
    if (icon === 'square') p.rect(-w / 2, -w / 2, w, w);
    else if (icon === 'circle') p.arc(0, 0, w / 2, 0, Math.PI * 2);
    else {
      p.moveTo(-w / 2, -w / 2); p.lineTo(w / 2, w / 2);
      p.moveTo(-w / 2, w / 2); p.lineTo(w / 2, -w / 2);
    }
    if (icon === 'cross') {
      ctx.lineWidth = s?.num('width') || 1;
      ctx.strokeStyle = rgba(s ? s.num('color') : 0, opacityOr1(s ? s.num('opacity') : 1));
      ctx.stroke(p);
      return;
    }
    if (hasFill) {
      ctx.fillStyle = rgba(s!.num('color'), opacityOr1(s!.num('opacity')));
      ctx.fill(p);
    }
    if (hasCasing) {
      ctx.lineWidth = s!.num('casing_width') || 1;
      ctx.strokeStyle = rgba(s!.num('casing_color') || 0, opacityOr1(s!.num('casing_opacity')));
      ctx.stroke(p);
    }
  }

  /** Canvas font string for a text style (Potlatch's defaults are DejaVu 8). */
  private font(t: Style): string {
    return `${t.bool('font_italic') ? 'italic ' : ''}${t.bool('font_bold') ? 'bold ' : ''}${t.num('font_size') || 8}px ${t.str('font_family') || 'DejaVu'}, DejaVu, sans-serif`;
  }

  /** Draw text with an optional halo. */
  private fillText(ctx: CanvasRenderingContext2D, t: Style, text: string, x: number, y: number): void {
    const halo = t.num('text_halo_radius');
    if (halo > 0) {
      ctx.lineWidth = halo * 2;
      ctx.lineJoin = 'round';
      ctx.strokeStyle = rgba(t.num('text_halo_color') || 0xffffff, 1);
      ctx.strokeText(text, x, y);
    }
    ctx.fillStyle = rgba(t.num('text_color'), 1);
    ctx.fillText(text, x, y);
  }

  /** Centred label at x/y, moved down by text-offset (Potlatch 3 TextStyle.writeNameLabel). */
  private writeLabel(ctx: CanvasRenderingContext2D, t: Style, text: string, x: number, y: number): void {
    ctx.save();
    ctx.font = this.font(t);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    this.fillText(ctx, t, text, x, y + (t.num('text_offset') || 0));
    ctx.restore();
  }

  /** Letters placed along the middle of the path, kept upright (Potlatch 3 WayUI.writeNameOnPath). */
  private writeNameOnPath(ctx: CanvasRenderingContext2D, t: Style, text: string, points: [number, number][], offset: number): void {
    const lengths = [0];
    for (let i = 1; i < points.length; i++) lengths.push(lengths[i - 1] + Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]));
    const pathlength = lengths[lengths.length - 1];
    const size = t.num('font_size') || 8;
    if (text.length * size * 0.6 > pathlength) return;
    ctx.save();
    ctx.font = this.font(t);
    const width = ctx.measureText(text).width + 4;
    if (pathlength < width) { ctx.restore(); return; }
    const pointAt = (d: number): [number, number, number] => {
      let i = 1;
      while (i < lengths.length - 1 && lengths[i] < d) i++;
      const [x0, y0] = points[i - 1];
      const [x1, y1] = points[i];
      const seg = lengths[i] - lengths[i - 1] || 1;
      const f = (d - lengths[i - 1]) / seg;
      return [x0 + (x1 - x0) * f, y0 + (y1 - y0) * f, Math.atan2(y1 - y0, x1 - x0)];
    };
    const p1 = pointAt(pathlength / 2 - width / 2);
    const p2 = pointAt(pathlength / 2 + width / 2);
    const forward = p1[0] < p2[0] && p1[2] < Math.PI / 2 && p1[2] > -Math.PI / 2;
    const angleOffset = forward ? 0 : Math.PI;
    const sign = forward ? 1 : -1;
    const start = forward ? pathlength / 2 - width / 2 : pathlength / 2 + width / 2;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    if (RTL.test(text)) {
      // Letter-by-letter placement would break bidi ordering and Arabic shaping, so right-to-left
      // labels are drawn whole along the chord of the labelled stretch.
      const angle = Math.atan2(p2[1] - p1[1], p2[0] - p1[0]);
      ctx.translate((p1[0] + p2[0]) / 2, (p1[1] + p2[1]) / 2);
      ctx.rotate(Math.abs(angle) > Math.PI / 2 ? angle + Math.PI : angle);
      this.fillText(ctx, t, text, 0, -offset);
      ctx.restore();
      return;
    }
    let advance = 2;
    for (const ch of text) {
      const w = ctx.measureText(ch).width;
      const [x, y, a] = pointAt(start + sign * (advance + w / 2));
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(a + angleOffset);
      this.fillText(ctx, t, ch, 0, -offset);
      ctx.restore();
      advance += w;
    }
    ctx.restore();
  }

  /** Area-weighted centroid for closed ways, otherwise the path's midpoint. */
  private centroid(points: [number, number][], isArea: boolean): [number, number] | null {
    if (isArea && points.length > 2) {
      let a = 0, cx = 0, cy = 0;
      for (let i = 0; i < points.length - 1; i++) {
        const [x0, y0] = points[i];
        const [x1, y1] = points[i + 1];
        const f = x0 * y1 - x1 * y0;
        a += f;
        cx += (x0 + x1) * f;
        cy += (y0 + y1) * f;
      }
      if (a !== 0) return [cx / (3 * a), cy / (3 * a)];
    }
    if (points.length === 0) return null;
    return points[Math.floor(points.length / 2)];
  }

  /** Arrowheads at the end (or start, if reversed) of each dash (Potlatch 3 WayUI.lineDecoration). */
  private lineDecoration(ctx: CanvasRenderingContext2D, s: Style, points: [number, number][]): void {
    const style = s.str('line_style')!.toLowerCase();
    if (style !== 'arrows' && style !== 'arrows-reversed') return;
    const dashes = s.arr('dashes');
    const w = s.num('width') * 1.5;
    const l = s.num('width') * 2;
    ctx.save();
    ctx.fillStyle = ctx.strokeStyle = rgba(s.num('color'), 1);
    ctx.lineWidth = 1;
    ctx.setLineDash([]);
    let di = 0;
    let left = dashes[0];
    let draw = true;
    let start: [number, number, number, number] | null = null;
    const arrow = (x: number, y: number, dx: number, dy: number, reversed: boolean) => {
      ctx.beginPath();
      if (reversed) {
        ctx.moveTo(x - l * dx, y - l * dy);
      } else {
        ctx.moveTo(x + l * dx, y + l * dy);
      }
      ctx.lineTo(x - w * dy, y + w * dx);
      ctx.lineTo(x + w * dy, y - w * dx);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    };
    for (let i = 1; i < points.length; i++) {
      let [x, y] = points[i - 1];
      const [x1, y1] = points[i];
      let seg = Math.hypot(x1 - x, y1 - y);
      if (seg === 0) continue;
      const dx = (x1 - x) / seg;
      const dy = (y1 - y) / seg;
      if (draw && !start) start = [x, y, dx, dy];
      while (seg > 0) {
        const step = Math.min(seg, left);
        x += dx * step;
        y += dy * step;
        seg -= step;
        left -= step;
        if (left <= 0) {
          if (draw) {
            if (style === 'arrows') arrow(x, y, dx, dy, false);
            else arrow(start![0], start![1], start![2], start![3], true);
            start = null;
          }
          draw = !draw;
          di = (di + 1) % dashes.length;
          left = dashes[di];
          if (draw) start = [x, y, dx, dy];
        }
      }
    }
    ctx.restore();
  }

  /** Whether `entity` is selected, alone or with others. */
  private isSelected(entity: Entity): boolean {
    return this.selection.selected === entity || (this.selection.multiple?.includes(entity) ?? false);
  }

  /** Topmost interactive entity under x/y, using the last drawn frame's hit zones. */
  hitTest(x: number, y: number): Entity | null {
    for (let i = this.hits.length - 1; i >= 0; i--) {
      if (hits(this.hits[i], x, y)) return this.hits[i].entity;
    }
    return null;
  }

  /** All ways under x/y except `ignore`, topmost first (Potlatch 3 MapPaint.findWaysAtPoint). */
  waysAt(x: number, y: number, ignore: Way | null = null): Way[] {
    const ways: Way[] = [];
    for (let i = this.hits.length - 1; i >= 0; i--) {
      const e = this.hits[i].entity;
      if (e instanceof Way && e !== ignore && !ways.includes(e) && hits(this.hits[i], x, y)) ways.push(e);
    }
    return ways;
  }
}

/** Whether a hit zone contains x/y. */
function hits(h: Hit, x: number, y: number): boolean {
  const r = h.width / 2;
  if (h.points.length === 1) return Math.abs(h.points[0][0] - x) <= r && Math.abs(h.points[0][1] - y) <= r;
  for (let j = 1; j < h.points.length; j++) {
    if (distToSegment(x, y, h.points[j - 1], h.points[j]) <= r) return true;
  }
  return false;
}

/** Clip a closed ring to the rectangle 0..width x 0..height (Sutherland-Hodgman). */
function clipToRect(points: [number, number][], width: number, height: number): [number, number][] {
  const edges: [(p: [number, number]) => boolean, (a: [number, number], b: [number, number]) => [number, number]][] = [
    [p => p[0] >= 0, (a, b) => [0, a[1] + (b[1] - a[1]) * (0 - a[0]) / (b[0] - a[0])]],
    [p => p[0] <= width, (a, b) => [width, a[1] + (b[1] - a[1]) * (width - a[0]) / (b[0] - a[0])]],
    [p => p[1] >= 0, (a, b) => [a[0] + (b[0] - a[0]) * (0 - a[1]) / (b[1] - a[1]), 0]],
    [p => p[1] <= height, (a, b) => [a[0] + (b[0] - a[0]) * (height - a[1]) / (b[1] - a[1]), height]]
  ];
  let out = points;
  for (const [inside, cross] of edges) {
    const ring = out;
    out = [];
    ring.forEach((b, i) => {
      const a = ring[(i + ring.length - 1) % ring.length];
      if (inside(b)) {
        if (!inside(a)) out.push(cross(a, b));
        out.push(b);
      } else if (inside(a)) {
        out.push(cross(a, b));
      }
    });
  }
  if (out.length > 0) out.push(out[0]);
  return out;
}

/** Distance from a point to a line segment. */
function distToSegment(x: number, y: number, a: [number, number], b: [number, number]): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((x - a[0]) * dx + (y - a[1]) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(x - (a[0] + t * dx), y - (a[1] + t * dy));
}
