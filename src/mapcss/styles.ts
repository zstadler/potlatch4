import { parseCSSColor } from './colors';
import { Expression } from './eval';

/**
 * Property kinds mirror the ActionScript types used by Potlatch 3, because the cascade depends on them:
 * Number defaults to NaN and is skipped when merging, uint and Boolean always have a value and so always
 * overwrite, String defaults to null, Array defaults to [] and is skipped when empty.
 */
type Kind = 'number' | 'uint' | 'string' | 'boolean' | 'array';
type Value = number | string | boolean | number[] | null;
type Props = Record<string, Value>;

interface PropSpec {
  kind: Kind;
  merged: boolean;
}

/** Build a property table; names after `unmerged` exist on the style but are not in its `properties` list. */
function spec(props: Record<string, Kind>, unmerged: string[] = []): Record<string, PropSpec> {
  const result: Record<string, PropSpec> = {};
  for (const [k, kind] of Object.entries(props)) result[k] = { kind, merged: !unmerged.includes(k) };
  return result;
}

const SHAPE = spec({
  width: 'number', color: 'number', opacity: 'number', dashes: 'array', linecap: 'string', linejoin: 'string',
  line_style: 'string', fill_color: 'number', fill_opacity: 'number', fill_image: 'string', casing_width: 'number',
  casing_color: 'number', casing_opacity: 'number', casing_dashes: 'array', layer: 'number'
});
const POINT = spec({ icon_image: 'string', icon_width: 'uint', icon_height: 'uint', rotation: 'number' });
const TEXT = spec({
  font_family: 'string', font_bold: 'boolean', font_italic: 'boolean', font_underline: 'boolean', font_caps: 'boolean',
  font_size: 'uint', text_color: 'uint', text_offset: 'number', max_width: 'number', text: 'string',
  text_halo_color: 'uint', text_halo_radius: 'uint', text_center: 'boolean', letter_spacing: 'uint'
}, ['font_underline']);
const SHIELD = spec({ shield_image: 'string', shield_width: 'uint', shield_height: 'uint' });

/** Default value of a property kind. */
function defaultFor(kind: Kind): Value {
  switch (kind) {
    case 'number': return NaN;
    case 'uint': return 0;
    case 'string': return null;
    case 'boolean': return false;
    case 'array': return [];
  }
}

export type StyleKind = 'shape' | 'point' | 'text' | 'shield' | 'instruction';

/** A tag('key') declaration value. */
export class TagValue {
  key: string;

  /** Create a reference to the value of tag `key`. */
  constructor(key: string) {
    this.key = key;
  }

  /** The tag's value in `tags`. */
  getValue(tags: Record<string, string | number>): string | number | undefined {
    return tags[this.key];
  }
}

/** A set of graphic properties derived from one MapCSS declaration (Potlatch 3 Style and subclasses). */
export class Style {
  readonly kind: StyleKind;
  readonly table: Record<string, PropSpec>;
  props: Props = {};
  merged = false;
  edited = false;
  sublayer = 5;
  interactive = true;
  evals: Record<string, Expression> = {};
  tagvalues: Record<string, TagValue> = {};

  /** Create an empty style of the given kind. */
  constructor(kind: StyleKind) {
    this.kind = kind;
    this.table = kind === 'shape' ? SHAPE : kind === 'point' ? POINT : kind === 'text' ? TEXT : kind === 'shield' ? SHIELD : {};
    for (const [k, s] of Object.entries(this.table)) this.props[k] = defaultFor(s.kind);
  }

  /** Whether the style has a property named `k`. */
  has(k: string): boolean {
    return k in this.table;
  }

  /** Numeric property (NaN if unset). */
  num(k: string): number {
    return this.props[k] as number;
  }

  /** String property (null if unset). */
  str(k: string): string | null {
    return this.props[k] as string | null;
  }

  /** Array property. */
  arr(k: string): number[] {
    return this.props[k] as number[];
  }

  /** Boolean property. */
  bool(k: string): boolean {
    return this.props[k] as boolean;
  }

  /** Copy of this style, used before merging so the stylesheet's own style is not changed. */
  deepCopy(): Style {
    const s = new Style(this.kind);
    s.props = { ...this.props };
    for (const k of Object.keys(s.props)) if (Array.isArray(s.props[k])) s.props[k] = [...(s.props[k] as number[])];
    s.merged = this.merged;
    s.edited = this.edited;
    s.sublayer = this.sublayer;
    s.interactive = this.interactive;
    s.evals = { ...this.evals };
    s.tagvalues = { ...this.tagvalues };
    return s;
  }

  /** Merge another style into this one, with Potlatch 3's rules for which values count as set. */
  mergeWith(additional: Style): void {
    for (const [k, s] of Object.entries(this.table)) {
      if (!s.merged) continue;
      const v = additional.props[k];
      if (v === undefined || v === null) continue;
      if (typeof v === 'number' && isNaN(v)) continue;
      if (Array.isArray(v) && v.length === 0) continue;
      this.props[k] = Array.isArray(v) ? [...v] : v;
    }
    this.merged = true;
  }

  /** Whether the style draws anything. */
  get drawn(): boolean {
    switch (this.kind) {
      case 'shape': return !!this.str('fill_image') || !isNaN(this.num('fill_color')) || !isNaN(this.num('width')) || !!this.num('casing_width');
      case 'point': return this.str('icon_image') !== null;
      case 'text': return this.str('text') !== null;
      default: return false;
    }
  }

  /** Run eval() and tag() properties against `tags`. A tag() whose tag is missing leaves the property unset. */
  runEvals(tags: Record<string, string | number>): void {
    for (const [k, e] of Object.entries(this.evals)) this.props[k] = e.exec(tags);
    for (const [k, tv] of Object.entries(this.tagvalues)) {
      const v = tags[tv.key];
      const kind = this.table[k].kind;
      // Potlatch's `text` holds the name of the tag to show, so text: tag('name') means that tag.
      if (k === 'text') this.props[k] = tv.key;
      else if (v === undefined || v === '') this.props[k] = defaultFor(kind);
      else if (k.endsWith('color')) this.props[k] = parseCSSColor(String(v));
      else if (kind === 'array') this.props[k] = String(v).split(',').map(Number);
      else if (kind === 'number') this.props[k] = Number(v);
      else if (kind === 'uint') this.props[k] = Math.max(0, Math.trunc(Number(v))) || 0;
      else if (kind === 'boolean') this.props[k] = !/^(no|false|0)$/i.test(String(v));
      else this.props[k] = String(v);
    }
  }

  /** Set a property from its stylesheet value, cast to the property's type. */
  setPropertyFromString(k: string, v: string | number | boolean | Expression | TagValue): boolean {
    const s = this.table[k];
    if (!s) return false;
    if (v instanceof Expression) {
      this.evals[k] = v;
      v = 1;
    } else if (v instanceof TagValue) {
      this.tagvalues[k] = v;
      v = 1;
    }
    switch (s.kind) {
      case 'array': this.props[k] = String(v).split(',').map(Number); break;
      case 'number': this.props[k] = Number(v); break;
      case 'uint': this.props[k] = Math.max(0, Math.trunc(Number(v))) || 0; break;
      case 'string': this.props[k] = String(v); break;
      case 'boolean': this.props[k] = typeof v === 'boolean' ? v : String(v) !== ''; break;
    }
    this.edited = true;
    return true;
  }
}

/** Instructions (set/delete tag, exit) from a MapCSS declaration. */
export class InstructionStyle extends Style {
  setTags = new Map<string, string | boolean | Expression | TagValue>();
  breaker = false;

  /** Create an empty instruction style. */
  constructor() {
    super('instruction');
  }

  /** Add a `set key=value` instruction ('' deletes the tag). */
  addSetTag(k: string, v: string | boolean | Expression | TagValue): void {
    this.edited = true;
    this.setTags.set(k, v);
  }

  /** Apply the set/delete instructions to `tags`. */
  assignSetTags(tags: Record<string, string>): void {
    for (const [k, raw] of this.setTags) {
      let v: unknown = raw;
      if (v instanceof TagValue) v = v.getValue(tags);
      else if (v instanceof Expression) v = v.exec(tags);
      if (v === '' || v === undefined) delete tags[k];
      else tags[k] = v === true ? 'yes' : String(v);
    }
  }
}

/** All styles that apply to one entity, keyed by subpart (Potlatch 3 StyleList). */
export class StyleList {
  shapeStyles: Record<string, Style> = {};
  textStyles: Record<string, Style> = {};
  pointStyles: Record<string, Style> = {};
  shieldStyles: Record<string, Style> = {};
  maxwidth = 0;
  subparts: string[] = [];
  validAt = -1;

  /** Whether any style applies. */
  hasStyles(): boolean {
    return [this.shapeStyles, this.textStyles, this.pointStyles, this.shieldStyles].some(o => Object.keys(o).length > 0);
  }

  /** Whether any shape style has a fill. */
  hasFills(): boolean {
    return Object.values(this.shapeStyles).some(s => !isNaN(s.num('fill_color')) || !!s.str('fill_image'));
  }

  /** OSM layer forced by a `layer` property, or NaN. */
  layerOverride(): number {
    for (const s of Object.values(this.shapeStyles)) if (s.num('layer')) return s.num('layer');
    return NaN;
  }

  /** Record that a subpart is used. */
  addSubpart(s: string): void {
    if (!this.subparts.includes(s)) this.subparts.push(s);
  }

  /** Whether the list is valid at `zoom` (zoom-specific lists are recomputed). */
  isValidAt(zoom: number): boolean {
    return this.validAt === -1 || this.validAt === zoom;
  }
}
