import { CompositeUndoableAction, type Perform } from '../osm/actions';
import type { Entity, Relation } from '../osm/model';

/** A tag that identifies a feature; `vmatch` gives other values that match, "*" or a regular expression. */
export type FeatureTag = { k: string; v: string; vmatch: string };
/** A parent the object must have, at least `minimum` times (Potlatch 3 Feature.withins). */
export type Within = { entity: string; k: string; v?: string; minimum?: number; role?: string };

/** A category of features in the feature menu (Potlatch 3 Category). */
export type Category = { id: string; name: string };
/** The type of an object in the feature menu: point, line, area or relation. */
export type FeatureType = 'point' | 'line' | 'area' | 'relation';

/** When an input is shown on the Basic tab: always, when the object has its tag, or only on its category's tab (Potlatch 3 Presence). */
export type Presence = 'always' | 'onTagMatch' | 'withCategory';
/** A value of a choice input; `match` gives other values that select it (Potlatch 3 Choice). */
export type Choice = { value: string; text: string; description: string; icon: string | null; match: RegExp | null };
/** A tag of the relations that an input is about, with the values that match (Potlatch 3 relationTagPatterns). */
export type RelationTag = { k: string; values: string[] };
/** The input types that have editors (Potlatch 3 EditorFactory.createFactory). */
const INPUT_TYPES = ['freetext', 'checkbox', 'choice', 'slider', 'number', 'speed', 'route', 'turn'];
/** Sort orders of the input priorities, below those of inputs without a subcategory (Potlatch 3 EditorFactory.getPriority). */
const PRIORITIES: Record<string, number> = { highest: 10, high: 8, normal: 5, low: 2, lowest: 0 };

/** An input of a feature: a tag and how to edit it (Potlatch 3 EditorFactory and its subclasses). */
export class Input {
  readonly type: string;
  readonly key: string;
  readonly name: string;
  readonly description: string;
  readonly category: string;
  readonly subcategory: string;
  readonly presence: Presence;
  readonly sortOrder: number;
  readonly choices: Choice[];
  /** The tags of the relations that the input is about. */
  readonly relationTags: RelationTag[];
  /** The role in those relations, or null for any. */
  readonly role: string | null;
  /** The icon of a relation in the input's list: its image, colours and content, HTML with variables. */
  readonly icon: { image: string | null; background: string | null; foreground: string | null; html: string } | null;
  private readonly attrs: Record<string, string>;

  /** Read an input from its element. */
  constructor(el: Element) {
    this.attrs = Object.fromEntries([...el.attributes].map(a => [a.name, a.value]));
    this.type = el.getAttribute('type')!;
    this.key = el.getAttribute('key') ?? '';
    this.name = el.getAttribute('name') ?? '';
    this.description = el.getAttribute('description') ?? '';
    this.category = el.getAttribute('category') ?? '';
    this.subcategory = el.getAttribute('subcategory') ?? '';
    const presence = el.getAttribute('presence');
    this.presence = presence === 'always' || presence === 'withCategory' ? presence : 'onTagMatch';
    this.sortOrder = (PRIORITIES[el.getAttribute('priority') ?? ''] ?? PRIORITIES.normal) + (this.subcategory ? 0 : 11);
    this.choices = children(el, 'choice').map(c => ({ value: c.getAttribute('value') ?? '', text: c.getAttribute('text') ?? '', description: c.getAttribute('description') ?? '',
      icon: c.getAttribute('icon'), match: c.getAttribute('match') ? new RegExp(`^(${c.getAttribute('match')})$`) : null }));
    this.relationTags = children(el, 'match').map(m => ({ k: m.getAttribute('k') ?? '', values: (m.getAttribute('v') ?? '').split('|') }));
    this.role = children(el, 'role')[0]?.getAttribute('role') ?? null;
    const icon = children(el, 'icon')[0];
    this.icon = icon ? { image: icon.getAttribute('image'), background: icon.getAttribute('background'), foreground: icon.getAttribute('foreground'), html: contentXML(icon) } : null;
  }

  /** An attribute of the input, or `fallback` without it. */
  attr(name: string, fallback: string): string {
    return this.attrs[name] ?? fallback;
  }

  /** Whether the input is shown on the Basic tab for an object (Potlatch 3 Presence.isEditorPresent). */
  isOnBasicTab(entity: Entity): boolean {
    return this.presence === 'always' || (this.presence === 'onTagMatch' && (this.type === 'route' || this.type === 'turn' ? this.memberships(entity).length > 0 : entity.tags[this.key] !== undefined));
  }

  /**
   * An object's memberships in the relations that the input is about: routes by description, turn restrictions, whose
   * description changes with their sign, by age (Potlatch 3 RelationMemberEditor.matchedRelations).
   */
  memberships(entity: Entity): Entity['memberships'] {
    const label = (r: Relation) => (this.type === 'route' ? r.getDescription() : '');
    return entity.memberships.filter(m => hasRelationTags(m.relation, this.relationTags) && (this.role === null || m.role === this.role))
      .sort((a, b) => label(a.relation).localeCompare(label(b.relation), undefined, { numeric: true })
        || Number(a.relation.id < 0) - Number(b.relation.id < 0) || Math.abs(a.relation.id) - Math.abs(b.relation.id));
  }
}

/** Whether a relation has one of the values of each tag (Potlatch 3 Connection.getMatchingRelationIDs). */
export function hasRelationTags(relation: Relation, tags: RelationTag[]): boolean {
  return tags.every(t => t.values.includes(relation.tags[t.k]));
}

/** Variables in an icon's HTML: ${key} or ${key|other key|...}, the first with a value (Potlatch 3 Feature.variablesPattern). */
const VARIABLES = /\$\{([^}]+)\}/g;

/**
 * A feature of the map features file: the tags that identify a map object, its icon and help page (Potlatch 3
 * Feature).
 */
export class Feature {
  readonly name: string | null;
  /** The icon image, a path relative to the app. */
  readonly image: string | null;
  /** The icon image in the point palette and while the feature is dragged from it (Potlatch 3 Feature.dndimage). */
  readonly dragImage: string | null;
  /** Whether the point palette has the feature (Potlatch 3 Feature.canDND). */
  readonly isDraggable: boolean;
  /** The ids of the feature's categories. */
  readonly categories: string[];
  readonly description: string | null;
  readonly tags: FeatureTag[];
  readonly withins: Within[];
  /** The inputs of the feature and its input sets, by sort order and then name (Potlatch 3 Feature.editors). */
  readonly inputs: Input[];
  private readonly help: string | null;
  /** The icon element's content, HTML with variables. */
  private readonly iconHTML: string | null;
  private readonly types: Set<string>;

  /** Read a feature from its element, with the inputs of the input sets it refers to. */
  constructor(el: Element, inputs: (el: Element) => Input[]) {
    this.name = el.getAttribute('name');
    const icon = children(el, 'icon')[0];
    this.image = icon?.getAttribute('image') || null;
    this.dragImage = icon?.getAttribute('dnd') || this.image;
    this.isDraggable = children(el, 'point').length > 0 && children(el, 'point')[0].getAttribute('draganddrop') !== 'no';
    this.categories = children(el, 'category').map(text);
    this.description = children(el, 'description')[0] ? text(children(el, 'description')[0]) : null;
    this.types = new Set(['point', 'line', 'area', 'relation'].filter(t => children(el, t).length > 0));
    this.iconHTML = icon ? contentXML(icon) : null;
    this.tags = children(el, 'tag').map(t => ({ k: t.getAttribute('k') ?? '', v: t.getAttribute('v') ?? '', vmatch: t.getAttribute('vmatch') ?? '' }));
    this.withins = children(el, 'within').map(w => {
      const within: Within = { entity: w.getAttribute('entity') ?? '', k: w.getAttribute('k') ?? '' };
      if (w.hasAttribute('v')) within.v = w.getAttribute('v')!;
      if (w.hasAttribute('minimum')) within.minimum = Number(w.getAttribute('minimum'));
      if (w.hasAttribute('role')) within.role = w.getAttribute('role')!;
      return within;
    });
    this.help = children(el, 'help')[0] ? text(children(el, 'help')[0]) : null;
    this.inputs = inputs(el).sort((a, b) => b.sortOrder - a.sortOrder || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  }

  /** Whether the feature is of a type; a line feature is an area feature too (Potlatch 3 Feature.isType). */
  isType(type: FeatureType): boolean {
    return this.types.has(type) || (type === 'area' && this.types.has('line'));
  }

  /** The help page, or else the OSM wiki page of the feature's first tag; null without either. */
  get helpURL(): string | null {
    if (this.help !== null) return this.help;
    if (this.tags.length === 0) return null;
    const t = this.tags[0];
    return t.v === '*' ? `https://wiki.openstreetmap.org/wiki/Key:${t.k}` : `https://wiki.openstreetmap.org/wiki/Tag:${t.k}=${t.v}`;
  }

  /** The icon's HTML for an object. */
  htmlDetails(entity: Entity): string {
    return this.iconHTML === null ? '' : fillIn(this.iconHTML, entity);
  }

  /** Whether an object has the feature's tags and parents (Potlatch 3 MapFeatures.findMatchingFeature). */
  matches(entity: Entity): boolean {
    for (const tag of this.tags) {
      const value = entity.tags[tag.k];
      if (value === undefined) return false;
      if (!(tag.v === value || tag.v === '*' || tag.vmatch === '*' || (tag.vmatch !== '' && new RegExp(`^(?:${tag.vmatch})$`).test(value)))) return false;
    }
    return this.withins.every(w => countParentObjects(entity, w) >= (w.minimum || 1));
  }
}

/**
 * An icon's HTML for an object, with each variable replaced by the first of its keys with a value, and an empty "()"
 * left out (Potlatch 3 Feature.makeHTMLIcon). Values are escaped.
 */
export function fillIn(iconHTML: string, entity: Entity): string {
  const html = iconHTML.replace(VARIABLES, (_, keys: string) => escapeHTML(keys.split('|').map(k => entity.tags[k]).find(v => v) ?? ''));
  return html.replace('()', '');
}

/** The features of the map features file, in its order (Potlatch 3 MapFeatures). */
export class MapFeatures {
  readonly features: Feature[];
  /** The categories, leaving out those with categories inside them (Potlatch 3 MapFeatures.categories). */
  readonly categories: Category[];

  /** Read the features of a document whose includes are already in place. Features share the inputs of an input set. */
  constructor(doc: Document) {
    const inputSets = new Map(children(doc.documentElement, 'inputSet').map(el => [el.getAttribute('id'), el]));
    const parsed = new Map<Element, Input>();
    const inputs = (el: Element): Input[] => [
      ...children(el, 'inputSet').flatMap(ref => {
        const set = inputSets.get(ref.getAttribute('ref'));
        return set ? inputs(set) : [];
      }),
      ...children(el, 'input').filter(i => INPUT_TYPES.includes(i.getAttribute('type') ?? '')).map(i => {
        if (!parsed.has(i)) parsed.set(i, new Input(i));
        return parsed.get(i)!;
      })
    ];
    this.features = [...doc.getElementsByTagName('feature')].map(el => new Feature(el, inputs));
    this.categories = children(doc.documentElement, 'category').filter(c => children(c, 'category').length === 0)
      .map(c => ({ id: c.getAttribute('id') ?? '', name: c.getAttribute('name') ?? '' }));
  }

  /** The categories with features of a type, each with those features (Potlatch 3 MapFeatures.getCategoriesForType). */
  categoriesForType(type: FeatureType): { category: Category; features: Feature[] }[] {
    return this.categories.map(category => ({ category, features: this.features.filter(f => f.categories.includes(category.id) && f.isType(type)) }))
      .filter(c => c.features.length > 0);
  }

  /** The first feature that an object matches, or null (Potlatch 3 MapFeatures.findMatchingFeature). */
  findMatchingFeature(entity: Entity): Feature | null {
    return this.features.find(f => f.matches(entity)) ?? null;
  }
}

/**
 * Change an object to another feature in one undo step: remove the tags of its feature, apart from those the new
 * feature has inputs for and a multipolygon's type, and set the new feature's tags (Potlatch 3
 * TagViewer.changeFeatureType).
 */
export function changeFeature(entity: Entity, from: Feature | null, to: Feature, performAction: Perform): void {
  const action = new CompositeUndoableAction(`Set ${entity.type} ${entity.id} to ${to.name}`);
  const editable = new Set(to.inputs.map(i => i.key));
  for (const tag of from?.tags ?? []) {
    if (tag.k === 'type' && tag.v === 'multipolygon' && entity.type === 'relation') continue;
    if (!editable.has(tag.k)) entity.setTag(tag.k, null, action.push);
  }
  for (const tag of to.tags) entity.setTag(tag.k, tag.v, action.push);
  performAction(action);
}

/**
 * Load a map features file, replacing each include element with the root element of the file it names, as Potlatch
 * 3's NestedXMLLoader does.
 */
export async function loadMapFeatures(url: string, fetchText: (url: string) => Promise<string>): Promise<MapFeatures> {
  return new MapFeatures(await loadNestedXML(url, fetchText));
}

/** Load an XML file with its includes in place. */
async function loadNestedXML(url: string, fetchText: (url: string) => Promise<string>): Promise<Document> {
  const doc = new DOMParser().parseFromString(await fetchText(url), 'text/xml');
  const error = doc.getElementsByTagName('parsererror')[0];
  if (error) throw new Error(`${url}: ${error.textContent}`);
  const includes = [...doc.getElementsByTagName('include')];
  const included = await Promise.all(includes.map(inc => loadNestedXML(inc.getAttribute('file') ?? '', fetchText)));
  includes.forEach((inc, i) => inc.parentNode!.replaceChild(doc.importNode(included[i].documentElement, true), inc));
  return doc;
}

/** The number of parents of an object with the within's type, key, value and role (Potlatch 3 Entity.countParentObjects). */
function countParentObjects(entity: Entity, within: Within): number {
  let count = 0;
  for (const parent of entity.parents) {
    const value = parent.tags[within.k];
    if (parent.type !== within.entity || !value) continue;
    if (within.v && within.v !== value) continue;
    if (within.role && !(parent as Relation).members.some(m => m.type === entity.type && m.ref === entity.id && m.role === within.role)) continue;
    count++;
  }
  return count;
}

/** The child elements of an element with a tag name. */
function children(el: Element, tagName: string): Element[] {
  return [...el.childNodes].filter((n): n is Element => n.nodeType === 1 && (n as Element).tagName === tagName);
}

/** The content of an element as XML. */
function contentXML(el: Element): string {
  return [...el.childNodes].map(n => new XMLSerializer().serializeToString(n)).join('');
}

/** The text of an element, trimmed. */
function text(el: Element): string {
  return el.textContent!.trim();
}

/** Escape text for HTML (Potlatch 3 Feature.htmlEscape). */
export function escapeHTML(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}
