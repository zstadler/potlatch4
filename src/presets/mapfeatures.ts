import type { Entity, Relation } from '../osm/model';

/** A tag that identifies a feature; `vmatch` gives other values that match, "*" or a regular expression. */
export type FeatureTag = { k: string; v: string; vmatch: string };
/** A parent the object must have, at least `minimum` times (Potlatch 3 Feature.withins). */
export type Within = { entity: string; k: string; v?: string; minimum?: number; role?: string };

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
  readonly tags: FeatureTag[];
  readonly withins: Within[];
  private readonly help: string | null;
  /** The icon element's content, HTML with variables. */
  private readonly iconHTML: string | null;

  /** Read a feature from its element. */
  constructor(el: Element) {
    this.name = el.getAttribute('name');
    const icon = children(el, 'icon')[0];
    this.image = icon?.getAttribute('image') || null;
    this.iconHTML = icon ? [...icon.childNodes].map(n => new XMLSerializer().serializeToString(n)).join('') : null;
    this.tags = children(el, 'tag').map(t => ({ k: t.getAttribute('k') ?? '', v: t.getAttribute('v') ?? '', vmatch: t.getAttribute('vmatch') ?? '' }));
    this.withins = children(el, 'within').map(w => {
      const within: Within = { entity: w.getAttribute('entity') ?? '', k: w.getAttribute('k') ?? '' };
      if (w.hasAttribute('v')) within.v = w.getAttribute('v')!;
      if (w.hasAttribute('minimum')) within.minimum = Number(w.getAttribute('minimum'));
      if (w.hasAttribute('role')) within.role = w.getAttribute('role')!;
      return within;
    });
    this.help = children(el, 'help')[0] ? text(children(el, 'help')[0]) : null;
  }

  /** The help page, or else the OSM wiki page of the feature's first tag; null without either. */
  get helpURL(): string | null {
    if (this.help !== null) return this.help;
    if (this.tags.length === 0) return null;
    const t = this.tags[0];
    return t.v === '*' ? `https://wiki.openstreetmap.org/wiki/Key:${t.k}` : `https://wiki.openstreetmap.org/wiki/Tag:${t.k}=${t.v}`;
  }

  /**
   * The icon's HTML for an object, with each variable replaced by the first of its keys with a value, and an empty
   * "()" left out (Potlatch 3 Feature.makeHTMLIcon). Values are escaped.
   */
  htmlDetails(entity: Entity): string {
    if (this.iconHTML === null) return '';
    const html = this.iconHTML.replace(VARIABLES, (_, keys: string) => escapeHTML(keys.split('|').map(k => entity.tags[k]).find(v => v) ?? ''));
    return html.replace('()', '');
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

/** The features of the map features file, in its order (Potlatch 3 MapFeatures). */
export class MapFeatures {
  readonly features: Feature[];

  /** Read the features of a document whose includes are already in place. */
  constructor(doc: Document) {
    this.features = [...doc.getElementsByTagName('feature')].map(el => new Feature(el));
  }

  /** The first feature that an object matches, or null (Potlatch 3 MapFeatures.findMatchingFeature). */
  findMatchingFeature(entity: Entity): Feature | null {
    return this.features.find(f => f.matches(entity)) ?? null;
  }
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

/** The text of an element, trimmed. */
function text(el: Element): string {
  return (el.textContent ?? '').trim();
}

/** Escape text for HTML (Potlatch 3 Feature.htmlEscape). */
export function escapeHTML(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}
