import type { Entity } from '../osm/model';
import { parseCSSColor } from './colors';
import { Expression } from './eval';
import { InstructionStyle, Style, StyleList, TagValue } from './styles';

export { parseCSSColor };

export type StyleTags = Record<string, string>;

/** A single tag test within a selector, such as [highway=primary] (Potlatch 3 Condition). */
export class Condition {
  type: string;
  params: string[];
  private regex?: RegExp;

  /** Create a condition of `type` with its key and value. */
  constructor(type: string, ...params: string[]) {
    this.type = type;
    this.params = params;
  }

  /** Test a tag hash. */
  test(tags: StyleTags): boolean {
    const v = tags[this.params[0]];
    switch (this.type) {
      case 'eq': return v === this.params[1];
      case 'ne': return v !== this.params[1];
      case 'regex':
        if (!this.regex) this.regex = new RegExp(this.params[1], 'i');
        return this.regex.test(String(v));
      case 'true': return v === 'true' || v === 'yes' || v === '1';
      case 'false': return v === 'false' || v === 'no' || v === '0';
      case 'set': return v !== undefined && v !== '';
      case 'unset': return v === undefined || v === '';
      case '<': return Number(v) < Number(this.params[1]);
      case '<=': return Number(v) <= Number(this.params[1]);
      case '>': return Number(v) > Number(this.params[1]);
      case '>=': return Number(v) >= Number(this.params[1]);
    }
    return false;
  }
}

/** One selector: subject, zoom range and conditions (Potlatch 3 Rule). */
export class Rule {
  conditions: Condition[] = [];
  minZoom = 0;
  maxZoom = 255;
  subject: string;

  /** Create a rule for `subject` ('' matches any entity). */
  constructor(subject = '') {
    this.subject = subject;
  }

  /** Test an entity with its styling tags at `zoom`. */
  test(entity: Entity, tags: StyleTags, zoom: number): boolean {
    if (this.subject !== '' && !entity.isType(this.subject)) return false;
    if (zoom < this.minZoom || zoom > this.maxZoom) return false;
    return this.conditions.every(c => c.test(tags));
  }
}

/** A descendant chain of selectors, such as `relation[type=route] way` (Potlatch 3 RuleChain). */
export class RuleChain {
  rules: Rule[] = [];
  subpart = 'default';

  /** Test the chain from position `pos` backwards, walking up to parent ways and relations. */
  test(pos: number, entity: Entity, tags: StyleTags, zoom: number): boolean {
    if (this.rules.length === 0) return false;
    if (pos === -1) pos = this.rules.length - 1;
    if (!this.rules[pos].test(entity, tags, zoom)) return false;
    if (pos === 0) return true;
    for (const p of entity.parentObjects) {
      if (this.test(pos - 1, p, p.tags, zoom)) return true;
    }
    return false;
  }

  /** Set the subpart name ('' is the default subpart). */
  setSubpart(s: string): void {
    this.subpart = s === '' ? 'default' : s;
  }

  /** Append a rule. */
  addRule(subject = ''): void {
    this.rules.push(new Rule(subject));
  }

  /** Add a condition to the last rule. */
  addConditionToLast(c: Condition): void {
    this.rules[this.rules.length - 1].conditions.push(c);
  }

  /** Set the zoom range of the last rule. */
  addZoomToLast(z1: number, z2: number): void {
    this.rules[this.rules.length - 1].minZoom = z1;
    this.rules[this.rules.length - 1].maxZoom = z2;
  }
}

/** Comma-separated selectors with one declaration (Potlatch 3 StyleChooser). */
export class StyleChooser {
  ruleChains: RuleChain[] = [new RuleChain()];
  styles: Style[] = [];
  zoomSpecific = false;
  private rcpos = 0;

  /** The selector currently being parsed. */
  get currentChain(): RuleChain {
    return this.ruleChains[this.rcpos];
  }

  /** Apply this chooser's styles to `sl` for every selector that matches. */
  updateStyles(entity: Entity, tags: StyleTags, sl: StyleList, zoom: number): void {
    if (this.zoomSpecific) sl.validAt = zoom;
    for (const c of this.ruleChains) {
      if (!c.test(-1, entity, tags, zoom)) continue;
      sl.addSubpart(c.subpart);
      for (const root of this.styles) {
        let a: Record<string, Style>;
        if (root instanceof InstructionStyle) {
          if (root.breaker) return;
          root.assignSetTags(tags);
          continue;
        }
        const hasEvals = Object.keys(root.evals).length > 0 || Object.keys(root.tagvalues).length > 0;
        if (root.kind === 'shape') {
          a = sl.shapeStyles;
          if (root.num('width') > sl.maxwidth && !root.evals.width) sl.maxwidth = root.num('width');
        } else if (root.kind === 'shield') {
          a = sl.shieldStyles;
        } else if (root.kind === 'text') {
          a = sl.textStyles;
        } else {
          a = sl.pointStyles;
          const w = root.num('icon_width') && !root.evals.icon_width ? root.num('icon_width') : 0;
          if (w > sl.maxwidth) sl.maxwidth = w;
        }
        if (root.drawn) tags[':drawn'] = 'yes';
        tags._width = String(sl.maxwidth);
        const r = hasEvals ? root.deepCopy() : root;
        r.runEvals(tags);
        if (a[c.subpart]) {
          if (!a[c.subpart].merged) a[c.subpart] = a[c.subpart].deepCopy();
          a[c.subpart].mergeWith(r);
        } else {
          a[c.subpart] = r;
        }
      }
    }
  }

  /** Start a new comma-separated selector. */
  newRuleChain(): void {
    if (this.ruleChains[this.rcpos].rules.length > 0) this.ruleChains[++this.rcpos] = new RuleChain();
  }
}

const WHITESPACE = /^\s+/s;
const COMMENT = /^\/\*.+?\*\/\s*/s;
const CLASS = /^([.:]\w+)\s*/s;
const NOT_CLASS = /^!([.:]\w+)\s*/s;
const ZOOM = /^\|\s*z([\d-]+)\s*/is;
const GROUP = /^,\s*/is;
const CONDITION = /^\[(.+?)\]\s*/s;
const OBJECT = /^(\w+)\s*/s;
const DECLARATION = /^\{(.+?)\}\s*/s;
const SUBPART = /^::(\w+)\s*/s;
const UNKNOWN = /^(\S+)\s*/s;

const ZOOM_MINMAX = /^(\d+)-(\d+)$/s;
const ZOOM_MIN = /^(\d+)-$/s;
const ZOOM_MAX = /^-(\d+)$/s;
const ZOOM_SINGLE = /^(\d+)$/s;

const CONDITION_TRUE = /^\s*([:\w]+)\s*=\s*yes\s*$/is;
const CONDITION_FALSE = /^\s*([:\w]+)\s*=\s*no\s*$/is;
const CONDITION_SET = /^\s*([:\w]+)\s*$/s;
const CONDITION_UNSET = /^\s*!([:\w]+)\s*$/s;
const CONDITION_EQ = /^\s*([:\w]+)\s*=\s*(.+)\s*$/s;
const CONDITION_NE = /^\s*([:\w]+)\s*!=\s*(.+)\s*$/s;
const CONDITION_GT = /^\s*([:\w]+)\s*>\s*(.+)\s*$/s;
const CONDITION_GE = /^\s*([:\w]+)\s*>=\s*(.+)\s*$/s;
const CONDITION_LT = /^\s*([:\w]+)\s*<\s*(.+)\s*$/s;
const CONDITION_LE = /^\s*([:\w]+)\s*<=\s*(.+)\s*$/s;
const CONDITION_REGEX = /^\s*([:\w]+)\s*=~\/\s*(.+)\/\s*$/s;

const ASSIGNMENT_EVAL = /^\s*(\S+)\s*:\s*eval\s*\(\s*'(.+?)'\s*\)\s*$/is;
const ASSIGNMENT_TAGVALUE = /^\s*(\S+)\s*:\s*tag\s*\(\s*'(.+?)'\s*\)\s*$/is;
const ASSIGNMENT = /^\s*(\S+)\s*:\s*(.+?)\s*$/s;
const SET_TAG_EVAL = /^\s*set\s+(\S+)\s*=\s*eval\s*\(\s*'(.+?)'\s*\)\s*$/is;
const SET_TAG_TAGVALUE = /^\s*set\s+(\S+)\s*=\s*tag\s*\(\s*'(.+?)'\s*\)\s*$/is;
const SET_TAG = /^\s*set\s+(\S+)\s*=\s*(.+?)\s*$/is;
const SET_TAG_TRUE = /^\s*set\s+(\S+)\s*$/is;
const DELETE_TAG = /^\s*delete\s+(\S+)\s*$/is;
const EXIT = /^\s*exit\s*$/is;

const BOLD = /^bold$/i;
const ITALIC = /^italic|oblique$/i;
const UNDERLINE = /^underline$/i;
const CAPS = /^uppercase$/i;
const CENTER = /^center$/i;
const FALSE = /^(no|false|0)$/i;
const COLOR = /color$/;
const IMPORT = /@import\s*[^'"]*['"]([^'"]+)['"][^;]*;/g;

const enum Prev { None, Zoom = 2, Group, Condition, Object, Declaration, Subpart }

/** A parsed MapCSS stylesheet (Potlatch 3 RuleSet). */
export class RuleSet {
  minscale: number;
  maxscale: number;
  choosers: StyleChooser[] = [];

  /** Create an empty ruleset; the scales are used for open-ended zoom selectors such as |z17-. */
  constructor(minscale = 15, maxscale = 23) {
    this.minscale = minscale;
    this.maxscale = maxscale;
  }

  /** Compute the StyleList for an entity with its styling tags (OSM tags plus state classes) at `zoom`. */
  getStyles(entity: Entity, tags: StyleTags, zoom: number, styleUntagged = true): StyleList {
    const sl = new StyleList();
    if (styleUntagged || Object.keys(tags).length > 0) {
      for (const sc of this.choosers) sc.updateStyles(entity, tags, sl, zoom);
    }
    return sl;
  }

  /** Image files referenced by the stylesheet (icons and fill images). */
  imageFiles(): string[] {
    const files = new Set<string>();
    for (const c of this.choosers) {
      for (const s of c.styles) {
        const f = s.kind === 'point' ? s.str('icon_image') : s.kind === 'shape' ? s.str('fill_image') : s.kind === 'shield' ? s.str('shield_image') : null;
        if (f && f !== 'square' && f !== 'circle' && f !== 'cross') files.add(f);
      }
    }
    return [...files];
  }

  /** Parse a stylesheet whose @import rules have already been resolved. */
  parse(input: string): void {
    let css = input;
    let previous = Prev.None;
    let sc = new StyleChooser();
    this.choosers = [];
    let o: RegExpExecArray | null;
    const take = (m: RegExpExecArray) => { css = css.slice(m[0].length); };
    while (css.length > 0) {
      if ((o = COMMENT.exec(css))) {
        take(o);
      } else if ((o = WHITESPACE.exec(css))) {
        take(o);
      } else if ((o = CLASS.exec(css))) {
        if (previous === Prev.Declaration) { this.choosers.push(sc); sc = new StyleChooser(); }
        take(o);
        if (!this.continuesRule(previous)) sc.currentChain.addRule();
        sc.currentChain.addConditionToLast(new Condition('set', o[1]));
        previous = Prev.Condition;
      } else if ((o = NOT_CLASS.exec(css))) {
        if (previous === Prev.Declaration) { this.choosers.push(sc); sc = new StyleChooser(); }
        take(o);
        if (!this.continuesRule(previous)) sc.currentChain.addRule();
        sc.currentChain.addConditionToLast(new Condition('unset', o[1]));
        previous = Prev.Condition;
      } else if ((o = ZOOM.exec(css))) {
        if (previous !== Prev.Object && previous !== Prev.Condition) sc.currentChain.addRule();
        take(o);
        const z = this.parseZoom(o[1]);
        if (z) sc.currentChain.addZoomToLast(z[0], z[1]);
        sc.zoomSpecific = true;
        previous = Prev.Zoom;
      } else if ((o = GROUP.exec(css))) {
        take(o);
        sc.newRuleChain();
        previous = Prev.Group;
      } else if ((o = CONDITION.exec(css))) {
        if (previous === Prev.Declaration) { this.choosers.push(sc); sc = new StyleChooser(); }
        if (previous !== Prev.Object && previous !== Prev.Zoom && previous !== Prev.Condition) sc.currentChain.addRule();
        take(o);
        const c = this.parseCondition(o[1]);
        if (c) sc.currentChain.addConditionToLast(c);
        previous = Prev.Condition;
      } else if ((o = OBJECT.exec(css))) {
        if (previous === Prev.Declaration) { this.choosers.push(sc); sc = new StyleChooser(); }
        take(o);
        sc.currentChain.addRule(o[1]);
        previous = Prev.Object;
      } else if ((o = SUBPART.exec(css))) {
        if (previous === Prev.Declaration) { this.choosers.push(sc); sc = new StyleChooser(); }
        take(o);
        sc.currentChain.setSubpart(o[1]);
        previous = Prev.Subpart;
      } else if ((o = DECLARATION.exec(css))) {
        take(o);
        sc.styles.push(...this.parseDeclaration(o[1]));
        previous = Prev.Declaration;
      } else if ((o = UNKNOWN.exec(css))) {
        take(o);
      } else {
        return;
      }
    }
    if (previous === Prev.Declaration) this.choosers.push(sc);
  }

  /** Whether a class selector after `previous` belongs to the current rule (else it starts a new one, as `:area {...}` does). */
  private continuesRule(previous: Prev): boolean {
    return previous === Prev.Object || previous === Prev.Zoom || previous === Prev.Condition || previous === Prev.Subpart;
  }

  /** Parse a zoom selector such as 15-17, 15-, -17 or 16. */
  private parseZoom(s: string): [number, number] | null {
    let o: RegExpExecArray | null;
    if ((o = ZOOM_MINMAX.exec(s))) return [Number(o[1]), Number(o[2])];
    if ((o = ZOOM_MIN.exec(s))) return [Number(o[1]), this.maxscale];
    if ((o = ZOOM_MAX.exec(s))) return [this.minscale, Number(o[1])];
    if ((o = ZOOM_SINGLE.exec(s))) return [Number(o[1]), Number(o[1])];
    return null;
  }

  /** Parse the inside of a [...] condition. */
  private parseCondition(s: string): Condition | null {
    let o: RegExpExecArray | null;
    if ((o = CONDITION_TRUE.exec(s))) return new Condition('true', o[1]);
    if ((o = CONDITION_FALSE.exec(s))) return new Condition('false', o[1]);
    if ((o = CONDITION_SET.exec(s))) return new Condition('set', o[1]);
    if ((o = CONDITION_UNSET.exec(s))) return new Condition('unset', o[1]);
    if ((o = CONDITION_NE.exec(s))) return new Condition('ne', o[1], o[2]);
    if ((o = CONDITION_GE.exec(s))) return new Condition('>=', o[1], o[2]);
    if ((o = CONDITION_GT.exec(s))) return new Condition('>', o[1], o[2]);
    if ((o = CONDITION_LE.exec(s))) return new Condition('<=', o[1], o[2]);
    if ((o = CONDITION_LT.exec(s))) return new Condition('<', o[1], o[2]);
    if ((o = CONDITION_REGEX.exec(s))) return new Condition('regex', o[1], o[2]);
    if ((o = CONDITION_EQ.exec(s))) return new Condition('eq', o[1], o[2]);
    return null;
  }

  /** Parse the inside of a {...} declaration into styles. */
  private parseDeclaration(s: string): Style[] {
    const t: Record<string, string | boolean | Expression | TagValue> = {};
    const ss = new Style('shape');
    const ps = new Style('point');
    const ts = new Style('text');
    const hs = new Style('shield');
    const xs = new InstructionStyle();
    let o: RegExpExecArray | null;
    for (const a of s.split(';')) {
      if ((o = ASSIGNMENT_EVAL.exec(a))) t[o[1].replace(/-/g, '_')] = new Expression(o[2]);
      else if ((o = ASSIGNMENT_TAGVALUE.exec(a))) t[o[1].replace(/-/g, '_')] = new TagValue(o[2]);
      else if ((o = ASSIGNMENT.exec(a))) t[o[1].replace(/-/g, '_')] = o[2];
      else if ((o = SET_TAG_EVAL.exec(a))) xs.addSetTag(o[1], new Expression(o[2]));
      else if ((o = SET_TAG_TAGVALUE.exec(a))) xs.addSetTag(o[1], new TagValue(o[2]));
      else if ((o = SET_TAG.exec(a))) xs.addSetTag(o[1], o[2]);
      else if ((o = SET_TAG_TRUE.exec(a))) xs.addSetTag(o[1], true);
      else if ((o = DELETE_TAG.exec(a))) xs.addSetTag(o[1], '');
      else if ((o = EXIT.exec(a))) { xs.breaker = true; xs.edited = true; }
    }
    let sub = 5;
    if (t.z_index) { const z = Number(t.z_index); if (!isNaN(z)) sub = z; delete t.z_index; }
    ss.sublayer = ps.sublayer = ts.sublayer = hs.sublayer = sub;
    xs.sublayer = 10;
    let inter = true;
    if (t.interactive) { inter = !FALSE.test(String(t.interactive)); delete t.interactive; }
    ss.interactive = ps.interactive = ts.interactive = hs.interactive = xs.interactive = inter;
    if (t.font_weight) { t.font_bold = BOLD.test(String(t.font_weight)); delete t.font_weight; }
    if (t.font_style) { t.font_italic = ITALIC.test(String(t.font_style)); delete t.font_style; }
    if (t.text_decoration) { t.font_underline = UNDERLINE.test(String(t.text_decoration)); delete t.text_decoration; }
    if (t.text_position) { t.text_center = CENTER.test(String(t.text_position)); delete t.text_position; }
    if (t.text_transform) { t.font_caps = CAPS.test(String(t.text_transform)); delete t.text_transform; }
    for (const [a, raw] of Object.entries(t)) {
      const v = COLOR.test(a) && typeof raw === 'string' ? parseCSSColor(raw) : raw;
      if (ss.has(a)) ss.setPropertyFromString(a, v);
      else if (ps.has(a)) ps.setPropertyFromString(a, v);
      else if (ts.has(a)) ts.setPropertyFromString(a, v);
      else if (hs.has(a)) hs.setPropertyFromString(a, v);
    }
    return [ss, ps, ts, hs, xs].filter(st => st.edited);
  }
}

/** Load a stylesheet, replacing @import rules with the imported files' contents (Potlatch 3 NestedCSSLoader). */
export async function loadNestedCSS(url: string, fetchText: (url: string) => Promise<string>): Promise<string> {
  let css = await fetchText(url);
  const imports = [...css.matchAll(IMPORT)];
  for (const m of imports) {
    const imported = await loadNestedCSS(m[1], fetchText);
    css = css.replace(m[0], () => imported);
  }
  return css;
}
