import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RuleSet } from '../src/mapcss/ruleset';
import { Graph, type Entity } from '../src/osm/model';
import { mercator, Renderer, type View } from '../src/render/renderer';

/** Pixels of one unit of Web Mercator, in which 1 degree at the equator is 1000 pixels. */
const WORLD = 360000;
const view: View = { width: 1000, height: 800, centerX: mercator(0.5, 0)[0], centerY: mercator(0, -0.4)[1], worldSize: WORLD, zoom: 17 };

/** A canvas path that records its points. */
class Path {
  points: string[] = [];
  moveTo(x: number, y: number) { this.points.push(`M${Math.round(x)},${Math.round(y)}`); }
  lineTo(x: number, y: number) { this.points.push(`L${Math.round(x)},${Math.round(y)}`); }
  closePath() { this.points.push('Z'); }
  rect(x: number, y: number, w: number, h: number) { this.points.push(`R${x},${y},${w},${h}`); }
  arc(x: number, y: number, r: number) { this.points.push(`C${x},${y},${r}`); }
}

/** Images "load" at once: those named broken fail, those named loading never finish, and the others are 20 pixels wide. */
class FakeImage {
  onload = () => {};
  complete = true;
  naturalWidth = 0;
  naturalHeight = 10;
  private file = '';
  get src() { return this.file; }
  set src(file: string) {
    this.file = file;
    this.complete = !file.includes('loading');
    this.naturalWidth = file.includes('broken') ? 0 : 20;
  }
}

/** A 2D context that records what is drawn, with the settings it is drawn with; letters are `letter` pixels wide. */
function context(letter = 5) {
  const drawn: { op: string; what: unknown; style: unknown; lineWidth?: number; cap?: string; join?: string; dash?: number[]; font?: string }[] = [];
  let dash: number[] = [];
  const own = new Path();
  const ctx: Record<string, unknown> = {
    clearRect() {}, save() {}, restore() {}, translate() {}, beginPath() { own.points = []; },
    rotate: vi.fn(), moveTo: own.moveTo.bind(own), lineTo: own.lineTo.bind(own), closePath: own.closePath.bind(own),
    setLineDash(d: number[]) { dash = d; },
    createPattern: (img: FakeImage) => `pattern ${img.src}`,
    measureText: (text: string) => ({ width: text.length * letter }),
    stroke(p: Path = own) { drawn.push({ op: 'stroke', what: p.points.slice(), style: this.strokeStyle, lineWidth: this.lineWidth as number, cap: this.lineCap as string, join: this.lineJoin as string, dash }); },
    fill(p: Path = own) { drawn.push({ op: 'fill', what: p.points.slice(), style: this.fillStyle }); },
    drawImage(img: FakeImage) { drawn.push({ op: 'image', what: img.src, style: '' }); },
    fillText(text: string, x: number, y: number) { drawn.push({ op: 'text', what: [text, Math.round(x), Math.round(y)], style: this.fillStyle, font: this.font as string }); },
    strokeText(text: string) { drawn.push({ op: 'halo', what: text, style: this.strokeStyle }); }
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, drawn, rotate: ctx.rotate as ReturnType<typeof vi.fn>, of: (op: string) => drawn.filter(d => d.op === op) };
}

type Rel = { tags: Record<string, string>; members: [string, number, string][] };

/** A renderer with a stylesheet, for nodes at map pixels, ways of them and relations. Ways and nodes have the ids of their keys. */
function setup(css: string, nodes: Record<number, [number, number, Record<string, string>?]>, ways: Record<number, [number[], Record<string, string>?]> = {}, relations: Record<number, Rel> = {}) {
  const graph = new Graph();
  graph.loadJSON({ elements: [
    ...Object.entries(nodes).map(([id, [x, y, tags]]) => ({ type: 'node', id: Number(id), lon: x / 1000, lat: -y / 1000, tags })),
    ...Object.entries(ways).map(([id, [refs, tags]]) => ({ type: 'way', id: Number(id), nodes: refs, tags })),
    ...Object.entries(relations).map(([id, r]) => ({ type: 'relation', id: Number(id), tags: r.tags, members: r.members.map(([type, ref, role]) => ({ type, ref, role })) }))
  ] } as never);
  const renderer = new Renderer(graph);
  const rs = new RuleSet();
  rs.parse(css);
  renderer.setRuleset(rs);
  const draw = (letter?: number, dragged = false) => {
    const c = context(letter);
    renderer.draw(c.ctx, view, dragged);
    return c;
  };
  return { graph, renderer, draw, rs };
}

const square = { 1: [100, 100], 2: [300, 100], 3: [300, 300], 4: [100, 300] } as Record<number, [number, number]>;
const line = { 1: [100, 100], 2: [500, 100] } as Record<number, [number, number]>;

beforeEach(() => {
  vi.stubGlobal('Path2D', Path);
  vi.stubGlobal('Image', FakeImage);
});
afterEach(() => vi.unstubAllGlobals());

describe('Drawing lines (Potlatch 3 WayUI)', () => {
  it('draws each line cap and join that Flash has', () => {
    const { draw } = setup('way { width: 3; } way[k=a] { linecap: square; linejoin: miter; } way[k=b] { linecap: round; linejoin: bevel; }', line, { 10: [[1, 2], { k: 'a' }], 11: [[1, 2], { k: 'b' }], 12: [[1, 2]] });
    expect(draw().of('stroke').map(d => [d.cap, d.join])).toEqual([['square', 'miter'], ['round', 'bevel'], ['butt', 'round']]);
  });

  it('draws a dashed casing of a way without a width, and one solid casing under a width', () => {
    const { draw } = setup('way[k=a] { casing-width: 4; casing-dashes: 3,2; } way[k=b] { width: 5; casing-width: 4; }', line, { 10: [[1, 2], { k: 'a' }], 11: [[1, 2], { k: 'b' }] });
    expect(draw().of('stroke').map(d => [d.lineWidth, d.dash])).toEqual([[4, [3, 2]], [9, []], [5, []]]);
  });

  it('puts arrows on the dashes of a line style with arrows only, skipping repeated points', () => {
    const { draw } = setup('way { width: 2; dashes: 100,100; } way[k=a] { line-style: arrows; } way[k=r] { line-style: arrows-reversed; } way[k=x] { line-style: waves; }',
      { ...line, 3: [100, 100] }, { 10: [[1, 3, 2], { k: 'a' }], 11: [[1, 2], { k: 'r' }], 12: [[1, 2], { k: 'x' }] });
    expect(draw().of('fill').map(d => (d.what as string[])[0])).toEqual(['M204,100', 'M404,100', 'M96,100', 'M296,100']);
  });

  it('does not make lines and nodes that are not interactive clickable', () => {
    const { renderer, draw } = setup('way { width: 9; casing-width: 12; interactive: no; } node { icon-image: circle; icon-width: 9; interactive: no; }', { ...line, 3: [700, 400] }, { 10: [[1, 2]] });
    draw();
    expect([renderer.hitTest(300, 100), renderer.hitTest(700, 400)]).toEqual([null, null]);
  });

  it('finds a way of nodes in one place where they are', () => {
    const { graph, renderer, draw } = setup('way { width: 6; }', { 1: [100, 100], 2: [100, 100] }, { 10: [[1, 2]] });
    draw();
    expect([renderer.hitTest(102, 100), renderer.hitTest(110, 100)]).toEqual([graph.ways.get(10), null]);
  });

  it('draws a way on the layer of its style, or else of its layer tag', () => {
    const { draw } = setup('way[k=up] { width: 1; layer: 3; } way[layer=2] { width: 2; } way[layer=x] { width: 3; } way[layer=9] { width: 4; }', line,
      { 10: [[1, 2], { k: 'up' }], 11: [[1, 2], { layer: '2' }], 12: [[1, 2], { layer: 'x' }], 13: [[1, 2], { layer: '9' }] });
    expect(draw().of('stroke').map(d => d.lineWidth)).toEqual([3, 2, 1, 4]);
  });

  it('draws nothing for a subpart without a line or a fill', () => {
    const { draw } = setup('way::a { opacity: 0.5; } way::b { font-size: 9; }', line, { 10: [[1, 2]] });
    expect(draw().drawn).toEqual([]);
  });
});

describe('Drawing areas', () => {
  const images = 'way[k=ok] { fill-image: ok.png; } way[k=broken] { fill-image: broken.png; fill-color: red; } way[k=loading] { fill-image: loading.png; fill-color: blue; }';

  it('fills with an image once it has loaded, or else with the colour', () => {
    const { draw } = setup(images, square, { 10: [[1, 2, 3, 1], { k: 'ok' }], 11: [[1, 2, 3, 1], { k: 'broken' }], 12: [[1, 2, 3, 1], { k: 'loading' }] });
    expect(draw().of('fill').map(d => d.style)).toEqual(['pattern ok.png', 'rgba(255,0,0,1)', 'rgba(0,0,255,1)']);
  });

  it('fills multipolygons with an image likewise, and knows that it fills them', () => {
    const relations = Object.fromEntries(['ok', 'broken', 'loading', 'none'].map((k, i) => [20 + i, { tags: { type: 'multipolygon', k }, members: [['way', 10, '']] } as Rel]));
    const { graph, renderer, draw } = setup(`${images} way { text: name; }`, square, { 10: [[1, 2, 3, 1]] }, relations);
    expect(draw().of('fill').map(d => d.style)).toEqual(['pattern ok.png', 'rgba(255,0,0,1)', 'rgba(0,0,255,1)']);
    expect([20, 23].map(id => renderer.fillsArea(graph.relations.get(id)!, 17))).toEqual([true, false]);
  });

  it('fills lower z-indexes first', () => {
    const { draw } = setup('way::a { fill-color: red; z-index: 3; } way::b { fill-color: blue; z-index: 1; }', square, { 10: [[1, 2, 3, 1]] });
    expect(draw().of('fill').map(d => d.style)).toEqual(['rgba(0,0,255,1)', 'rgba(255,0,0,1)']);
  });

  it('fills a multipolygon on the layer of its style, or else of its layer tag', () => {
    const { draw } = setup('way[k=up] { fill-color: red; layer: 3; } way[k=tag] { fill-color: blue; } way[k=bad] { fill-color: white; }', square, { 10: [[1, 2, 3, 1]] }, {
      20: { tags: { type: 'multipolygon', k: 'up' }, members: [['way', 10, 'outer']] },
      21: { tags: { type: 'multipolygon', k: 'tag', layer: '2' }, members: [['way', 10, 'outer']] },
      22: { tags: { type: 'multipolygon', k: 'bad', layer: 'x' }, members: [['way', 10, 'outer']] }
    });
    expect(draw().of('fill').map(d => d.style)).toEqual(['rgba(255,255,255,1)', 'rgba(0,0,255,1)', 'rgba(255,0,0,1)']);
  });

  it('runs the solid lines of an outer way along inner ways, closing only the closed ones', () => {
    const { draw } = setup('way[k] { width: 1; }', { ...square, 5: [150, 150], 6: [200, 150], 7: [200, 200] }, { 10: [[1, 2, 3, 4, 1], { k: '1' }], 11: [[5, 6, 7, 5]], 12: [[5, 6]] },
      { 20: { tags: { type: 'multipolygon' }, members: [['way', 10, 'outer'], ['way', 11, 'inner'], ['way', 12, 'inner']] } });
    expect((draw().of('stroke')[0].what as string[]).slice(6)).toEqual(['M150,150', 'L200,150', 'L200,200', 'L150,150', 'Z', 'M150,150', 'L200,150']);
  });

  it('writes the name of a multipolygon in capitals on its largest polygon', () => {
    const { draw } = setup('way { fill-color: red; text: name; text-position: center; text-transform: uppercase; }', { ...square, 5: [600, 100], 6: [900, 100], 7: [900, 700], 8: [600, 700], 9: [400, 400], 13: [450, 400], 14: [450, 450] },
      { 10: [[1, 2, 3, 4, 1]], 11: [[5, 6, 7, 8, 5]], 12: [[9, 13, 14, 9]] },
      { 20: { tags: { type: 'multipolygon', name: 'Lake' }, members: [['way', 10, 'outer'], ['way', 11, 'outer'], ['way', 12, 'outer']] } });
    expect(draw().of('text').map(d => d.what)).toEqual([['LAKE', 750, 400]]);
  });

  it('writes a name that is not centred along the outline of a multipolygon', () => {
    const { draw } = setup('way { fill-color: red; text: name; }', square, { 10: [[1, 2, 3, 4, 1]] }, { 20: { tags: { type: 'multipolygon', name: 'ab' }, members: [['way', 10, 'outer']] } });
    expect(draw().of('text').map(d => (d.what as unknown[])[0])).toEqual(['a', 'b']);
  });

  it('writes a centred name in the middle node of an area without a size', () => {
    const { draw } = setup('area { text: name; text-position: center; }', { 1: [100, 100], 2: [200, 100], 3: [300, 100] }, { 10: [[1, 2, 3, 1], { name: 'A' }] });
    expect(draw().of('text').map(d => d.what)).toEqual([['A', 300, 100]]);
  });
});

describe('Drawing text (Potlatch 3 TextStyle)', () => {
  it('writes a name along a way in its font and capitals, at the default size without one, and nothing without a text', () => {
    const { draw } = setup('way { text: name; text-transform: uppercase; font-style: italic; } way[k] { text: name; font-size: 12; font-weight: bold; text-offset: 3; } way[z]::x { font-size: 9; }', line,
      { 10: [[1, 2], { name: 'ab' }], 11: [[1, 2], { name: 'cd', k: '1' }], 12: [[1, 2], { z: '1' }] });
    const text = draw().of('text');
    expect(text.map(d => (d.what as unknown[])[0])).toEqual(['A', 'B', 'c', 'd']);
    expect([text[0].font, text[2].font]).toEqual(['italic 8px DejaVu, DejaVu, sans-serif', 'bold 12px DejaVu, DejaVu, sans-serif']);
  });

  it('writes no name that is wider than its way', () => {
    const { draw } = setup('way { text: name; }', { 1: [100, 100], 2: [140, 100] }, { 10: [[1, 2], { name: 'abcd' }] });
    expect(draw(9).of('text')).toHaveLength(4);
    expect(draw(10).of('text')).toHaveLength(0);
  });

  it('writes a name along a way that starts or ends with a repeated point', () => {
    const { draw } = setup('way { text: name; }', { 1: [100, 100], 2: [100, 100], 3: [122, 100], 4: [122, 100] }, { 10: [[1, 2, 3, 4], { name: 'abc' }] });
    expect(draw(6).of('text').map(d => (d.what as unknown[])[0])).toEqual(['a', 'b', 'c']);
  });

  it('writes a name exactly as long as a way that starts with a repeated point', () => {
    const { graph, renderer } = setup('way { text: name; }', {}, {});
    graph.loadJSON({ elements: [...[0, 0, 22.5].map((lon, i) => ({ type: 'node', id: i + 1, lat: 0, lon })), { type: 'way', id: 10, nodes: [1, 2, 3], tags: { name: 'abc' } }] } as never);
    const c = context(20);
    renderer.draw(c.ctx, { width: 200, height: 200, centerX: 0.5, centerY: 0.5, worldSize: 1024, zoom: 17 });
    expect(c.of('text').map(d => (d.what as unknown[])[0])).toEqual(['a', 'b', 'c']);
  });
});

describe('Drawing nodes (Potlatch 3 NodeUI)', () => {
  it('draws icons turned, once loaded, and shapes in the colours of the style', () => {
    const { draw } = setup(`node[k=icon] { icon-image: a.png; rotation: 90; } node[k=broken] { icon-image: broken.png; } node[k=none] { icon-width: 9; }
      node[k=cross] { icon-image: cross; icon-width: 4; } node[k=red] { icon-image: cross; icon-width: 4; color: red; width: 2; }
      node[k=square] { icon-image: square; icon-width: 4; casing-color: blue; } node[k=text] { text: name; text-transform: uppercase; } node[k=empty] { font-size: 9; } node[k=line] { width: 2; }`,
    Object.fromEntries(['icon', 'broken', 'none', 'cross', 'red', 'square', 'text', 'empty', 'line', 'unstyled'].map((k, i) => [i + 1, [100 + i * 50, 100, { k, name: 'ab' }]])));
    const c = draw();
    expect(c.of('image').map(d => d.what)).toEqual(['a.png']);
    expect(c.rotate).toHaveBeenCalledWith(Math.PI / 2);
    expect(c.of('stroke').map(d => [d.style, d.lineWidth])).toEqual([['rgba(0,0,0,1)', 1], ['rgba(255,0,0,1)', 2], ['rgba(0,0,255,1)', 1]]);
    expect(c.of('text').map(d => (d.what as unknown[])[0])).toEqual(['AB']);
  });

  it('makes a node clickable over the width of its icon, known or loaded', () => {
    const { graph, renderer, draw } = setup('node[k=a] { icon-image: a.png; } node[k=b] { icon-image: circle; } node[k=c] { icon-image: circle; icon-width: 30; }',
      { 1: [100, 100, { k: 'a' }], 2: [200, 100, { k: 'b' }], 3: [300, 100, { k: 'c' }] });
    draw();
    const hit = (x: number): Entity | null => renderer.hitTest(x, 100);
    expect([hit(109), hit(203), hit(201), hit(314)]).toEqual([graph.nodes.get(1), null, graph.nodes.get(2), graph.nodes.get(3)]);
  });
});

describe('Drawing what is selected and dragged', () => {
  const css = 'node:selectedway { icon-image: square; icon-width: 6; } node:poi { icon-image: circle; icon-width: 6; } way { width: 1; }';

  it('shows the nodes of a selected way, unless told of another way whose nodes to show', () => {
    const { graph, renderer, draw } = setup('node:selectedway { icon-image: square; icon-width: 6; color: red; }', line, { 10: [[1, 2]] });
    renderer.selection.selected = graph.ways.get(10)!;
    expect(draw().of('fill')).toHaveLength(2);
    renderer.selection.way = null;
    expect(draw().of('fill')).toHaveLength(0);
  });

  it('marks nodes at the same place, also untagged ones of a way, until one is deleted or moved away', () => {
    const { graph, renderer, draw } = setup('node:dupe { icon-image: circle; icon-width: 8; color: red; }', { ...line, 3: [500, 100], 4: [500, 300], 5: [100, 300, { k: 'v' }] }, { 10: [[1, 2]], 11: [[3, 4]] });
    const marks = () => draw().of('fill').length;
    expect(marks()).toBe(2);
    graph.nodes.get(3)!.deleted = true;
    renderer.invalidateEdits();
    expect(marks()).toBe(0);
    graph.nodes.get(3)!.deleted = false;
    renderer.invalidateEdits();
    expect(marks()).toBe(2);
    graph.nodes.get(3)!.lon += 1e-7;
    expect(marks()).toBe(0);
  });

  it('keeps the mark of a node at the same place as another while it is dragged', () => {
    const { graph, renderer, draw } = setup('node:dupe { icon-image: circle; icon-width: 8; color: red; }', { 1: [100, 100], 2: [100, 100] });
    renderer.dragged.add(graph.nodes.get(2)!);
    expect([draw().of('fill'), draw(5, true).of('fill')].map(f => f.length)).toEqual([1, 1]);
  });

  it('draws the dragged ways only on the drag layer, and no node whose way is drawn elsewhere', () => {
    const { graph, renderer, draw } = setup(css, { ...line, 3: [100, 300], 4: [500, 300] }, { 10: [[1, 2]], 11: [[3, 4]] });
    renderer.dragged.add(graph.ways.get(10)!);
    expect(draw().of('stroke').map(d => (d.what as string[])[0])).toEqual(['M100,300']);
    expect(draw(5, true).of('stroke').map(d => (d.what as string[])[0])).toEqual(['M100,100']);
  });

  it('writes the name of an outer way of a multipolygon that was not drawn yet on the way itself', () => {
    const { graph, renderer, draw } = setup('way { text: name; text-position: center; }', square, { 10: [[1, 2, 3, 4, 1]] }, { 20: { tags: { type: 'multipolygon', name: 'A' }, members: [['way', 10, 'outer']] } });
    renderer.dragged.add(graph.ways.get(10)!);
    expect(draw(5, true).of('text').map(d => d.what)).toEqual([['A', 200, 200]]);
  });
});

describe('Stylesheet images', () => {
  it('loads each image once, and tells when one has loaded', () => {
    const { renderer, rs } = setup('node { icon-image: a.png; }', {});
    const img = renderer.images.get('a.png') as unknown as FakeImage;
    renderer.setRuleset(rs);
    expect(renderer.images.get('a.png')).toBe(img);
    expect(() => img.onload()).not.toThrow();
    renderer.onImageLoad = vi.fn();
    img.onload();
    expect(renderer.onImageLoad).toHaveBeenCalledOnce();
  });
});
