import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Graph, Node, Way } from '../src/osm/model';
import { Expression } from '../src/mapcss/eval';
import { Condition, loadNestedCSS, parseCSSColor, RuleSet } from '../src/mapcss/ruleset';

/** Read a file from public/, as the app fetches it. */
async function readPublic(url: string): Promise<string> {
  return readFileSync(new URL(`../public/${url}`, import.meta.url), 'utf8');
}

/** Parse a stylesheet from a string. */
function ruleset(css: string): RuleSet {
  const rs = new RuleSet();
  rs.parse(css);
  return rs;
}

describe('MapCSS parser', () => {
  it('parses colours as Potlatch 3 did', () => {
    expect(parseCSSColor('#abc')).toBe(0xaabbcc);
    expect(parseCSSColor('saddlebrown')).toBe(0x8b4513);
    expect(parseCSSColor('color: #664466')).toBe(0);
  });

  it('cascades declarations for the same subpart', () => {
    const rs = ruleset('way[highway] { color: red; width: 2; } way[highway=primary] { width: 7; casing-width: 1; }');
    const w = new Way(1, { highway: 'primary' });
    const sl = rs.getStyles(w, { ...w.tags }, 17);
    expect(sl.subparts).toEqual(['default']);
    expect(sl.shapeStyles.default.num('color')).toBe(0xff0000);
    expect(sl.shapeStyles.default.num('width')).toBe(7);
    expect(sl.shapeStyles.default.num('casing_width')).toBe(1);
  });

  it('applies set instructions, classes, subparts and evals', () => {
    const rs = ruleset([
      'way[highway=residential] { set cased_road; color: #E8E8E8; width: 5; }',
      'way[cased_road][surface=gravel] { casing-color: saddlebrown; casing-width: 3; }',
      'way[bridge=yes]::bridge1 { z-index: 4; color: white; width: eval(\'_width+3\'); }'
    ].join('\n'));
    const w = new Way(1, { highway: 'residential', surface: 'gravel', bridge: 'yes' });
    const sl = rs.getStyles(w, { ...w.tags }, 17);
    expect(sl.subparts).toEqual(['default', 'bridge1']);
    expect(sl.shapeStyles.default.num('casing_width')).toBe(3);
    expect(sl.shapeStyles.bridge1.num('width')).toBe(8);
    expect(sl.shapeStyles.bridge1.sublayer).toBe(4);
  });

  it('matches descendant selectors through parent relations', () => {
    const g = new Graph();
    g.loadJSON({ elements: [
      { type: 'node', id: 1, lat: 0, lon: 0 }, { type: 'node', id: 2, lat: 0, lon: 1 },
      { type: 'way', id: 10, nodes: [1, 2], tags: { highway: 'path' } },
      { type: 'relation', id: 100, tags: { type: 'route', route: 'foot' }, members: [{ type: 'way', ref: 10, role: '' }] }
    ] as never[] });
    const rs = ruleset('relation[type=route][route=foot] way::route { z-index: 1; width: 10; color: #80ff80; opacity: 0.6; }');
    const w = g.ways.get(10)!;
    expect(rs.getStyles(w, { ...w.tags }, 17).shapeStyles.route.num('width')).toBe(10);
  });

  it('honours zoom ranges and :area', () => {
    const rs = ruleset('way|z17- :area { fill-color: green; }');
    const a = new Node(1, 0, 0);
    const w = new Way(1, { landuse: 'grass' });
    w.nodes = [a, new Node(2, 0, 1), new Node(3, 1, 1), a];
    expect(rs.getStyles(w, { ...w.tags, ':area': 'yes' }, 17).hasFills()).toBe(true);
    expect(rs.getStyles(w, { ...w.tags, ':area': 'yes' }, 16).hasFills()).toBe(false);
  });

  it('loads every Potlatch 3 stylesheet with its imports', async () => {
    for (const name of ['potlatch', 'enhanced', 'wireframe', 'network', 'opencyclemap']) {
      const css = await loadNestedCSS(`stylesheets/${name}.css`, readPublic);
      expect(css).not.toContain('@import');
      const rs = ruleset(css);
      expect(rs.choosers.length).toBeGreaterThan(5);
    }
  });

  it('styles the Jerusalem fixture with potlatch.css', async () => {
    const rs = ruleset(await loadNestedCSS('stylesheets/potlatch.css', readPublic));
    const g = new Graph();
    g.loadJSON(JSON.parse(readFileSync(new URL('./fixtures/jerusalem.json', import.meta.url), 'utf8')));
    let styled = 0;
    for (const w of g.ways.values()) {
      if (rs.getStyles(w, { ...w.tags }, 17).hasStyles()) styled++;
    }
    expect(styled).toBeGreaterThan(g.ways.size * 0.8);
  });
});

describe('MapCSS fixes beyond Potlatch 3', () => {
  it('parses >= and <= conditions', () => {
    const rs = ruleset('node[population>=5000] { icon-image: circle; } node[population<=100] { icon-image: square; }');
    const big = new Node(1, 0, 0, { population: '5000' });
    const small = new Node(2, 0, 0, { population: '100' });
    expect(rs.getStyles(big, { ...big.tags }, 17).pointStyles.default.str('icon_image')).toBe('circle');
    expect(rs.getStyles(small, { ...small.tags }, 17).pointStyles.default.str('icon_image')).toBe('square');
  });

  it('accepts selectors that start with a class', () => {
    const rs = ruleset(':selected { color: red; width: 3; } way[highway], .path { color: blue; width: 1; }');
    const w = new Way(1, {});
    expect(rs.getStyles(w, { ':selected': 'yes' }, 17).shapeStyles.default.num('color')).toBe(0xff0000);
    expect(rs.getStyles(w, { '.path': 'yes' }, 17).shapeStyles.default.num('color')).toBe(0x0000ff);
  });

  it('keeps negative and fractional z-index values', () => {
    const rs = ruleset('way { z-index: -1; width: 1; } way[a] { z-index: 4.5; width: 1; }');
    expect(rs.choosers[0].styles[0].sublayer).toBe(-1);
    expect(rs.choosers[1].styles[0].sublayer).toBe(4.5);
  });

  it('applies tag() values', () => {
    const rs = ruleset("way { width: tag('width'); color: tag('colour'); text: tag('name'); }");
    const w = new Way(1, { width: '6', colour: 'red', name: 'X' });
    const sl = rs.getStyles(w, { ...w.tags }, 17);
    expect(sl.shapeStyles.default.num('width')).toBe(6);
    expect(sl.shapeStyles.default.num('color')).toBe(0xff0000);
    expect(sl.textStyles.default.str('text')).toBe('name');
  });
});

describe('MapCSS details', () => {
  it('tests regex and numeric conditions, and nothing for an unknown test', () => {
    expect(new Condition('regex', 'name', '^main').test({ name: 'Main Street' })).toBe(true);
    expect(new Condition('regex', 'name', '^main').test({ name: 'Old Main' })).toBe(false);
    expect(new Condition('<', 'lanes', '3').test({ lanes: '2' })).toBe(true);
    expect(new Condition('<', 'lanes', '3').test({ lanes: '3' })).toBe(false);
    expect(new Condition('>', 'lanes', '3').test({ lanes: '4' })).toBe(true);
    expect(new Condition('>', 'lanes', '3').test({ lanes: '3' })).toBe(false);
    expect(new Condition('like', 'lanes', '3').test({ lanes: '3' })).toBe(false);
  });

  it('parses regex, < and > conditions in selectors', () => {
    const rs = ruleset('way[name=~/^main/] { width: 1; } way[lanes<2] { color: red; } way[lanes>3] { color: blue; }');
    const style = (tags: Record<string, string>) => rs.getStyles(new Way(1, tags), { ...tags }, 17).shapeStyles.default;
    expect(style({ name: 'Main Street' }).num('width')).toBe(1);
    expect(style({ name: 'Old Main' })).toBeUndefined();
    expect(style({ lanes: '1' }).num('color')).toBe(0xff0000);
    expect(style({ lanes: '4' }).num('color')).toBe(0x0000ff);
    expect(style({ lanes: '2' })).toBeUndefined();
  });

  it('parses a class that must not be set', () => {
    const rs = ruleset('way!.area { width: 1; }');
    expect(rs.getStyles(new Way(1, {}), {}, 17).shapeStyles.default.num('width')).toBe(1);
    expect(rs.getStyles(new Way(1, {}), { '.area': 'yes' }, 17).shapeStyles.default).toBeUndefined();
  });

  it('ignores a condition it cannot parse, and words it does not know', () => {
    const rs = ruleset('@charset way[=x] { width: 2; }');
    expect(rs.getStyles(new Way(1, {}), {}, 17).shapeStyles.default.num('width')).toBe(2);
  });

  it('parses zoom ranges up to a zoom and at one zoom, and ignores others', () => {
    const rs = ruleset('way|z-15 { width: 1; } way|z16 { color: red; } way|z1-2-3 { casing-width: 2; }');
    const at = (zoom: number) => rs.getStyles(new Way(1, {}), {}, zoom).shapeStyles.default;
    expect(at(15).num('width')).toBe(1);
    expect(at(16).num('width')).toBeNaN();
    expect(at(16).num('color')).toBe(0xff0000);
    expect(at(17).num('color')).toBeNaN();
    expect(at(17).num('casing_width')).toBe(2);
  });

  it('marks style lists of zoom-specific rules as valid at their zoom only', () => {
    const plain = ruleset('way { width: 1; }').getStyles(new Way(1, {}), {}, 17);
    const zoomed = ruleset('way|z17 { width: 1; }').getStyles(new Way(1, {}), {}, 17);
    expect(plain.isValidAt(12)).toBe(true);
    expect(zoomed.isValidAt(17)).toBe(true);
    expect(zoomed.isValidAt(16)).toBe(false);
  });

  it('collects shield styles, which draw nothing by themselves', () => {
    const sl = ruleset('way { shield-image: shields/a.png; shield-width: 20; }').getStyles(new Way(1, {}), {}, 17);
    expect(sl.shieldStyles.default.str('shield_image')).toBe('shields/a.png');
    expect(sl.shieldStyles.default.num('shield_width')).toBe(20);
    expect(sl.shieldStyles.default.drawn).toBe(false);
  });

  it('casts tag() values to whole numbers, yes/no and text', () => {
    const rs = ruleset("node { text: name; font-size: tag('size'); text-center: tag('centre'); font-family: tag('font'); }");
    const n = new Node(1, 0, 0, { name: 'A', size: '12.7', centre: 'no', font: 'Arial' });
    const t = rs.getStyles(n, { ...n.tags }, 17).textStyles.default;
    expect(t.num('font_size')).toBe(12);
    expect(t.bool('text_center')).toBe(false);
    expect(t.str('font_family')).toBe('Arial');
    n.tags.centre = 'yes';
    expect(rs.getStyles(n, { ...n.tags }, 17).textStyles.default.bool('text_center')).toBe(true);
  });

  it('sets tags from tag() values', () => {
    const rs = ruleset("way { set label = tag('name'); } way[label=X] { width: 3; }");
    const w = new Way(1, { name: 'X' });
    expect(rs.getStyles(w, { ...w.tags }, 17).shapeStyles.default.num('width')).toBe(3);
  });
});

describe('MapCSS eval()', () => {
  it('multiplies, divides, negates and groups', () => {
    expect(new Expression('(_width + 2) * 3 / 2').exec({ _width: 4 })).toBe(9);
    expect(new Expression('-_width').exec({ _width: 4 })).toBe(-4);
    expect(new Expression('10 - -2').exec({})).toBe(12);
  });

  it('gives NaN for what it cannot evaluate', () => {
    expect(new Expression('#').exec({})).toBeNaN();
    expect(new Expression('').exec({})).toBeNaN();
    expect(new Expression('lanes * 2').exec({})).toBeNaN();
  });
});
