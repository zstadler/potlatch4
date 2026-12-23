import type { UndoStack } from '../osm/actions';
import { DIFFERENT, EntityCollection } from '../osm/collection';
import { Node as OsmNode, Way, type Entity } from '../osm/model';

/** The text of a new tag row before it is edited (Potlatch 3 TagGrid.addNewTag). */
const NEW_KEY = '(new tag)';
const NEW_VALUE = '(new value)';
/** Potlatch 3 limits keys and values to 255 characters. */
const MAX_CHARS = 255;

type Tab = 'simple' | 'advanced';

/**
 * The tag panel: Simple and Advanced tabs for one object, an Advanced tag grid for several nodes and ways, and the
 * object's id with a menu of related objects (Potlatch 3 TagViewer and TagGrid). Preset forms for the Simple tab
 * come in a later version.
 */
export class TagViewer {
  private root: HTMLElement;
  private undo: UndoStack;
  private tab: Tab = 'advanced';
  /** The objects the panel was given. */
  private entities: Entity[] = [];
  /** The object whose tags are shown, or the collection of several selected objects. */
  private shown: Entity | EntityCollection | null = null;
  /** The selected object and the multipolygons it belongs to, for the menu (Potlatch 3 getRelatedEntities). */
  private related: Entity[] = [];
  /** A row added with Add or + that is not a tag yet. */
  private newRow: { key: string; value: string } | null = null;
  /** The key of the row Delete removes. */
  private selectedKey: string | null = null;
  /** The key and field to focus after the next redraw; otherwise the redraw keeps the focused field. */
  private focusAfter: { key: string; field: string } | null = null;

  /** Build the panel in `root`. */
  constructor(root: HTMLElement, undo: UndoStack) {
    this.root = root;
    this.undo = undo;
  }

  /**
   * Show `entities`. For one way, the first of it and its multipolygons is shown: a multipolygon when the way has no
   * interesting tags of its own (Potlatch 3 TagViewer.setEntity).
   */
  setEntity(entities: Entity[]): void {
    this.entities = entities;
    this.newRow = null;
    this.selectedKey = null;
    if (entities.length === 1) {
      this.related = relatedEntities(entities[0]);
      this.shown = this.related[0];
    } else if (entities.length > 1 && entities.every(e => e instanceof OsmNode || e instanceof Way)) {
      this.related = [];
      this.shown = new EntityCollection(entities);
    } else {
      this.related = [];
      this.shown = null;
    }
    this.render();
  }

  /** Redraw after the data changed, keeping the focused field; the menu follows changed multipolygon memberships. */
  refresh(): void {
    if (this.shown instanceof EntityCollection) {
      this.shown = new EntityCollection(this.entities.filter(e => !e.deleted));
    } else if (this.entities.length === 1) {
      this.related = relatedEntities(this.entities[0]);
      if (!this.related.includes(this.shown!)) this.shown = this.related[0];
    }
    this.render();
  }

  /** Switch between the Simple and Advanced tabs, to Advanced only when an object is shown (Potlatch 3 togglePanel). */
  togglePanel(): void {
    if (this.tab === 'simple' && this.shown) this.tab = 'advanced';
    else if (this.tab !== 'simple') this.tab = 'simple';
    this.render();
  }

  /** Show the Advanced tab. */
  selectAdvancedPanel(): void {
    this.tab = 'advanced';
    this.render();
  }

  /** Add a row for a new tag and edit its key (Potlatch 3 TagGrid.addNewTag). */
  addNewTag(): void {
    if (!this.shown) return;
    this.newRow = { key: NEW_KEY, value: NEW_VALUE };
    this.focusAfter = { key: NEW_KEY, field: 'key' };
    this.render();
  }

  /** Draw the panel. */
  private render(): void {
    const active = document.activeElement;
    if (!this.focusAfter && active instanceof HTMLInputElement && this.root.contains(active) && active.dataset.field) {
      this.focusAfter = { key: active.dataset.key!, field: active.dataset.field };
    }
    this.root.replaceChildren();
    const shown = this.shown;
    if (!shown && this.entities.length > 1) {
      this.root.append(element('div', 'tv-content', element('p', 'tv-help', 'You have selected multiple items.')));
      return;
    }
    if (!shown) return;
    const multiple = shown instanceof EntityCollection;
    const content = element('div', 'tv-content');
    if (!multiple && this.tab === 'simple') {
      content.append(element('p', 'tv-help', 'Preset forms will be available in a later version. Use the Advanced tab to edit tags.'));
    } else {
      content.append(this.tagGrid(shown));
    }
    this.root.append(content);
    if (!multiple) this.root.append(this.tabBar(), this.entityLine(shown));
    const focus = this.focusAfter;
    this.focusAfter = null;
    if (focus) {
      const input = [...this.root.querySelectorAll<HTMLInputElement>('input[data-field]')].find(i => i.dataset.key === focus.key && i.dataset.field === focus.field);
      if (input) {
        input.focus();
        if (input.value === NEW_KEY || input.value === NEW_VALUE) input.select();
      }
    }
  }

  /** The tag grid with Delete and Add links (Potlatch 3 TagGrid). Double-clicking below the rows adds a tag. */
  private tagGrid(shown: Entity | EntityCollection): HTMLElement {
    const tags = shown.tags;
    const rows = Object.keys(tags).sort().map(k => this.tagRow(shown, k, tags[k], false));
    if (this.newRow) rows.push(this.tagRow(shown, this.newRow.key, this.newRow.value, true));
    const table = element('table', 'tv-tags', element('thead', '', element('tr', '', element('th', '', 'Key'), element('th', '', 'Value'), element('th', ''))), element('tbody', '', ...rows));
    const grid = element('div', 'tv-grid', table);
    grid.ondblclick = e => {
      if (!(e.target instanceof HTMLInputElement) && !(e.target instanceof HTMLButtonElement)) this.addNewTag();
    };
    const del = link('Delete', () => {
      if (this.selectedKey !== null) this.removeTag(shown, this.selectedKey);
    });
    del.classList.toggle('disabled', this.selectedKey === null);
    return element('div', 'tv-advanced', grid, element('div', 'tv-links', del, link('Add', () => this.addNewTag())));
  }

  /** One row of the grid: key, value and a delete button. */
  private tagRow(shown: Entity | EntityCollection, key: string, value: string, isNew: boolean): HTMLElement {
    const keyInput = input(key, key, 'key');
    const valueInput = input(value, key, 'value');
    keyInput.onchange = () => {
      const newKey = keyInput.value.trim();
      if (isNew) {
        this.newRow!.key = newKey;
        keyInput.dataset.key = newKey;
        valueInput.dataset.key = newKey;
        if (this.newRow!.value !== NEW_VALUE) this.commitNewRow(shown);
      } else if (newKey !== key) {
        keyInput.dataset.key = newKey;
        valueInput.dataset.key = newKey;
        if (this.selectedKey === key) this.selectedKey = newKey;
        shown.renameTag(key, newKey, this.undo.addAction);
      }
    };
    valueInput.onchange = () => {
      const newValue = valueInput.value.trim();
      if (isNew) {
        this.newRow!.value = newValue;
        this.commitNewRow(shown);
      } else {
        shown.setTag(key, newValue === '' ? null : newValue, this.undo.addAction);
      }
    };
    const del = element('button', 'tv-delete', '×');
    del.title = 'Delete tag';
    del.onclick = () => this.removeTag(shown, key, isNew);
    const row = element('tr', '', element('td', '', keyInput), element('td', '', valueInput), element('td', '', del));
    row.classList.toggle('selected', key === this.selectedKey);
    row.addEventListener('focusin', () => {
      if (this.selectedKey === key) return;
      this.selectedKey = key;
      for (const r of this.root.querySelectorAll('tr.selected')) r.classList.remove('selected');
      row.classList.add('selected');
      this.root.querySelector('.tv-links a')?.classList.remove('disabled');
    });
    return row;
  }

  /** Set the new row's tag once it has a key and a value. */
  private commitNewRow(shown: Entity | EntityCollection): void {
    const { key, value } = this.newRow!;
    if (key === '' || key === NEW_KEY || value === '' || value === NEW_VALUE) return;
    this.newRow = null;
    this.selectedKey = key;
    shown.setTag(key, value, this.undo.addAction);
  }

  /** Remove a tag, or a new row that is not a tag yet (Potlatch 3 TagGrid.removeTag). */
  private removeTag(shown: Entity | EntityCollection, key: string, isNew = false): void {
    this.selectedKey = null;
    if (isNew || (this.newRow && key === this.newRow.key && shown.tags[key] === undefined)) {
      this.newRow = null;
      this.render();
    } else {
      shown.setTag(key, null, this.undo.addAction);
    }
  }

  /** The Simple and Advanced links below the tabs (Potlatch 3 LinkBar). */
  private tabBar(): HTMLElement {
    const bar = element('div', 'tv-bar');
    for (const [tab, label] of [['simple', 'Simple'], ['advanced', 'Advanced']] as const) {
      const a = link(label, () => {
        this.tab = tab;
        this.render();
      });
      a.classList.toggle('current', this.tab === tab);
      bar.append(a);
    }
    return bar;
  }

  /** The shown object's type and id, linked to openstreetmap.org once it is there, and the menu of related objects. */
  private entityLine(shown: Entity): HTMLElement {
    const id = document.createElement(shown.id > 0 ? 'a' : 'span');
    if (id instanceof HTMLAnchorElement) {
      id.href = `https://www.openstreetmap.org/${shown.type}/${shown.id}`;
      id.target = '_blank';
      id.rel = 'noopener';
    }
    id.append(element('b', '', String(shown.id)));
    const menu = document.createElement('select');
    menu.className = 'tv-related';
    menu.title = 'Related objects';
    this.related.forEach((e, i) => menu.add(new Option(`${e.type} ${e.id}`, String(i), false, e === shown)));
    menu.disabled = this.related.length < 2;
    menu.onchange = () => {
      this.shown = this.related[Number(menu.value)];
      this.newRow = null;
      this.selectedKey = null;
      this.render();
    };
    return element('div', 'tv-id', `${capitalize(shown.type)}: `, id, ' ', menu);
  }
}

/** An object and the multipolygons it belongs to, multipolygons first when it has no interesting tags (Potlatch 3 Way.getRelatedEntities). */
function relatedEntities(entity: Entity): Entity[] {
  if (!(entity instanceof Way)) return [entity];
  const related: Entity[] = [entity];
  const interesting = entity.hasInterestingTags();
  for (const multi of entity.findParentRelationsOfType('multipolygon')) {
    if (interesting) related.push(multi);
    else related.unshift(multi);
  }
  return related;
}

/** A text field for row `key`'s key or value, limited to 255 characters; Enter commits it and Esc restores it. */
function input(value: string, key: string, field: 'key' | 'value'): HTMLInputElement {
  const el = document.createElement('input');
  el.value = value;
  el.maxLength = MAX_CHARS;
  el.spellcheck = false;
  el.dataset.key = key;
  el.dataset.field = field;
  el.className = `tv-${field}`;
  if (value === DIFFERENT) el.classList.add('different');
  el.onkeydown = e => {
    if (e.key === 'Enter') el.blur();
    else if (e.key === 'Escape') {
      el.value = value;
      el.blur();
    }
  };
  return el;
}

/** A link-style button (Potlatch 3 LinkButton). */
function link(label: string, onclick: () => void): HTMLAnchorElement {
  const a = document.createElement('a');
  a.textContent = label;
  a.href = '#';
  a.onclick = e => {
    e.preventDefault();
    if (!a.classList.contains('disabled')) onclick();
  };
  return a;
}

/** Create an element with a class and children. */
function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  el.append(...children);
  return el;
}

/** "way" to "Way". */
function capitalize(s: string): string {
  return s[0].toUpperCase() + s.slice(1);
}
