/** Characters that XML files write by name. */
const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

/** Text with its character references replaced. */
function decode(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (all, hex, decimal, name) => {
    if (name) return ENTITIES[name] ?? all;
    const code = hex ? parseInt(hex, 16) : Number(decimal);
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}

/** An element of an XML file, without its namespace. Its attributes are read when asked for, to save memory. */
export class XmlElement {
  name: string;
  children: XmlElement[] = [];
  /** The text directly in the element. */
  ownText = '';
  private attributes: string;

  /** Create an element with the text of its start tag after the name. */
  constructor(name: string, attributes: string) {
    this.name = name;
    this.attributes = attributes;
  }

  /** The value of an attribute, or null. */
  attribute(name: string): string | null {
    for (const [, key, double, single] of this.attributes.matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      if (key === name) return decode(double ?? single);
    }
    return null;
  }

  /** The elements with a name directly in this one. */
  named(name: string): XmlElement[] {
    return this.children.filter(e => e.name === name);
  }

  /** The elements with a name anywhere in this one, in the order of the file. */
  all(name: string): XmlElement[] {
    return this.children.flatMap(e => (e.name === name ? [e, ...e.all(name)] : e.all(name)));
  }

  /** The text in the element and those in it. */
  get text(): string {
    return this.ownText + this.children.map(e => e.text).join('');
  }
}

/** Where a tag that starts at `from` ends: at the first ">" that is not in a quoted value. */
function tagEnd(xml: string, from: number): number {
  let end = xml.indexOf('>', from);
  while (end >= 0 && /["']/.test(xml.slice(from, end).replace(/"[^"]*"|'[^']*'/g, ''))) end = xml.indexOf('>', end + 1);
  return end;
}

/**
 * Parse an XML file, and return its root element, or null if the file is broken. The contents of the elements named in
 * `empty` are left out. The browser's own parser needs about 9 KB for each point of a GPX track, which is too much for
 * long tracks.
 */
export function parseXml(xml: string, empty: Set<string>): XmlElement | null {
  let root: XmlElement | null = null;
  /** The elements around the current place, with null for those left out. */
  const open: { tag: string; element: XmlElement | null }[] = [];
  /** Add text to the current element. */
  const addText = (text: string): void => {
    const element = open.at(-1)?.element;
    if (element && !empty.has(element.name) && /\S/.test(text)) element.ownText += text;
  };
  let at = 0;
  while (at < xml.length) {
    const tag = xml.indexOf('<', at);
    if (tag < 0) break;
    if (tag > at) addText(decode(xml.slice(at, tag)));
    /** Where the markup that ends with `end` ends. */
    const skip = (end: string): number => {
      const found = xml.indexOf(end, tag);
      return found < 0 ? -1 : found + end.length;
    };
    if (xml.startsWith('<!--', tag)) {
      at = skip('-->');
    } else if (xml.startsWith('<![CDATA[', tag)) {
      at = skip(']]>');
      if (at > 0) addText(xml.slice(tag + 9, at - 3));
    } else if (xml.startsWith('<?', tag)) {
      at = skip('?>');
    } else if (xml.startsWith('<!', tag)) {
      const definitions = /^<![^>[]*\[/.test(xml.slice(tag, tag + 1000));
      at = definitions ? skip(']') : tag;
      if (at >= 0) at = xml.indexOf('>', at) + 1 || -1;
    } else if (xml[tag + 1] === '/') {
      at = skip('>');
      if (at < 0 || open.pop()?.tag !== xml.slice(tag + 2, at - 1).trimEnd()) return null;
    } else {
      const end = tagEnd(xml, tag + 1);
      if (end < 0 || open.length === 0 && root) return null;
      const closed = xml[end - 1] === '/';
      const content = xml.slice(tag + 1, closed ? end - 1 : end);
      const name = /^[^\s]*/.exec(content)![0];
      const parent = open.at(-1);
      const kept = !parent || parent.element && !empty.has(parent.element.name);
      const element = kept ? new XmlElement(name.slice(name.indexOf(':') + 1), content.slice(name.length)) : null;
      if (element) parent?.element!.children.push(element);
      root ??= element;
      if (!closed) open.push({ tag: name, element });
      at = end + 1;
    }
    if (at < 0) return null;
  }
  return open.length === 0 ? root : null;
}
