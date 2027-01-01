import type { Layer } from '../layers/layers';
import { CompositeUndoableAction, type Perform, type UndoStack } from '../osm/actions';
import { DIFFERENT, EntityCollection } from '../osm/collection';
import { Node as OsmNode, Relation, Way, type Entity, type Graph, type Member } from '../osm/model';
import { changeFeature, escapeHTML, hasRelationTags, type Feature, type FeatureType, type Input, type MapFeatures, type RelationTag } from '../presets/mapfeatures';
import { editor } from './editors';
import { openFeatureMenu } from './featuremenu';
import { PointPalette } from './pointpalette';
import { routeEditor } from './routeeditor';
import { turnEditor, type TurnState } from './turneditor';

/** The text of a new tag row before it is edited (Potlatch 3 TagGrid.addNewTag). */
const NEW_KEY = '(new tag)';
const NEW_VALUE = '(new value)';
/** Potlatch 3 limits keys and values to 255 characters. */
export const MAX_CHARS = 255;
/** Keys that say what an object is rather than what it is like (Potlatch 3 TagViewer.nounKeys). */
const NOUN_KEYS = ['amenity', 'barrier', 'boundary', 'building', 'construction', 'highway', 'historic', 'landuse', 'leisure',
  'man_made', 'natural', 'office', 'place', 'power', 'railway', 'service', 'shop', 'tourism', 'traffic_calming', 'waterway'];
/** The order of the input categories that come first, before the others in the order they appear (Potlatch 3 TagViewer.categoryOrder). */
const CATEGORY_ORDER = ['Details', 'Address', 'Walk', 'Cycle', 'Transport', 'Restrictions'];
/** The icons of the Basic page and of the input categories (Potlatch 3 TagViewer.tabIcons). */
const CATEGORY_ICONS: Record<string, string> = { '': 'tab_basic', Details: 'tab_details', Address: 'tab_address', Walk: 'tab_walk', Cycle: 'tab_cycle',
  Transport: 'tab_transport', Restrictions: 'tab_restrictions' };

type Tab = 'simple' | 'advanced' | 'members';
/** A row of the relations grid: the membership at `index`, or for several objects, -1 (Potlatch 3 getRelationMemberships). */
type Membership = { relation: Relation; index: number; role: string; universal: boolean };

/**
 * The tag panel: Simple, Advanced and, for a relation, Members tabs for one object, the tag and relation grids for
 * several nodes and ways, and the object's id with a menu of related objects (Potlatch 3 TagViewer and TagGrid).
 * The Simple tab shows the object's feature from the map features file.
 */
export class TagViewer {
  /** Select objects on the map. */
  onSelect!: (entities: Entity[]) => void;
  /** Load a relation from the server. */
  loadRelation!: (id: number) => Promise<void>;
  /** Create a point with a feature's tags where it was dropped in the window. */
  onDrop!: (feature: Feature, x: number, y: number) => void;
  /** Show an object's history. */
  onHistory!: (entity: Entity) => void;
  /** Show the from and to ways of turn restrictions on the map. */
  onShowTurns!: (from: Way[], to: Way[]) => void;
  /** The website of the map data server. */
  web!: string;
  private root: HTMLElement;
  private undo: UndoStack;
  private osm: Graph;
  /** The data that the shown objects are in: the OSM data or a layer's. */
  private graph: Graph;
  private tab: Tab = 'simple';
  /** The objects the panel was given. */
  private entities: Entity[] = [];
  /** An object of a layer, whose tags are compared with those of an OSM object. */
  private compared: { entity: Entity; layer: Layer; osm: Entity } | null = null;
  /** Whether the objects are of several layers, or of a layer and the OSM data. */
  private mixed = false;
  /** The layer that an object is in, or null for the OSM data. */
  layerOf!: (entity: Entity) => Layer | null;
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
  /** The relations grid row that Remove from removes, as relation id/index. */
  private selectedMembership: string | null = null;
  /** The open relation editor, which follows changes too. */
  private editor: { dialog: HTMLDialogElement; viewer: TagViewer; relation: Relation } | null = null;
  private mapFeatures: MapFeatures | null = null;
  /** The points to drag onto the map, shown while nothing is selected. */
  private palette: PointPalette | null = null;
  /** The object and feature that the editors are for, and the inputs of the Basic page, chosen when either changes (Potlatch 3 initialiseEditors). */
  private editors: { entity: Entity; feature: Feature; basic: Input[] } | null = null;
  /** The open page of the editors: an input category, or '' for Basic. */
  private page = '';
  /** The subcategory panels that are open, as category/subcategory. */
  private openPanels = new Set<string>();
  /** The turn restriction being made and those shown on the map, until another object is selected. */
  private turns: TurnState = { draft: null, shown: new Set() };
  /** The from and to ways that the last redraw showed on the map. */
  private turnWays: { from: Way[]; to: Way[] } = { from: [], to: [] };
  /** Whether the editors' pages are tabs rather than sliding panels (Potlatch 3 setEditorStackUI). */
  private tabbed = true;

  /** Build the panel in `root`, for objects of `graph`. */
  constructor(root: HTMLElement, undo: UndoStack, graph: Graph) {
    this.root = root;
    this.undo = undo;
    this.osm = graph;
    this.graph = graph;
  }

  /**
   * Show `entities`. For one way, the first of it and its multipolygons is shown: a multipolygon when the way has no
   * interesting tags of its own (Potlatch 3 TagViewer.setEntity). The tags of an object of a layer and an OSM object are
   * compared.
   */
  setEntity(entities: Entity[]): void {
    this.entities = entities;
    const layers = entities.map(e => this.layerOf(e));
    const at = layers.findIndex(l => l);
    this.mixed = new Set(layers).size > 1;
    this.compared = entities.length === 2 && layers[1 - at] === null && at !== -1 ? { entity: entities[at], layer: layers[at]!, osm: entities[1 - at] } : null;
    this.graph = layers[0]?.renderer.graph ?? this.osm;
    this.editors = null;
    this.turns = { draft: null, shown: new Set() };
    this.newRow = null;
    this.selectedKey = null;
    this.selectedMembership = null;
    if (entities.length === 1) {
      this.related = relatedEntities(entities[0]);
      this.shown = this.related[0];
    } else if (entities.length > 1 && !this.compared && entities.every(e => e instanceof OsmNode || e instanceof Way)) {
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
    if (this.editor?.relation.deleted) this.editor.dialog.close();
    else this.editor?.viewer.refresh();
  }

  /** Use the features of the map features file, once loaded. */
  setMapFeatures(mapFeatures: MapFeatures): void {
    this.mapFeatures = mapFeatures;
    this.palette = new PointPalette(mapFeatures, (feature, x, y) => this.onDrop(feature, x, y));
    this.render();
    this.editor?.viewer.setMapFeatures(mapFeatures);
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

  /** Draw the panel, and show on the map the turn restrictions that it shows. */
  private render(): void {
    const before = this.turnWays;
    this.turnWays = { from: [], to: [] };
    this.draw();
    const { from, to } = this.turnWays;
    if ([...from, ...to, ...before.from, ...before.to].length > 0) this.onShowTurns(from, to);
  }

  /** Draw the panel. */
  private draw(): void {
    const active = document.activeElement;
    if (!this.focusAfter && active instanceof HTMLElement && this.root.contains(active) && active.dataset.field) {
      this.focusAfter = { key: active.dataset.key!, field: active.dataset.field };
    }
    this.palette?.keepScroll();
    this.root.replaceChildren();
    for (const list of document.querySelectorAll('.ed-list, .fm-menu')) list.remove();
    if (this.compared) {
      this.root.append(this.comparison(this.compared));
      return;
    }
    const shown = this.shown;
    if (!shown && this.entities.length > 1) {
      this.root.append(element('div', 'tv-content', element('p', 'tv-help', 'You have selected multiple items.')));
      return;
    }
    if (!shown) {
      this.palette?.show(this.root);
      return;
    }
    const multiple = shown instanceof EntityCollection;
    if (this.tab === 'members' && !(shown instanceof Relation)) this.tab = 'advanced';
    const content = element('div', 'tv-content');
    if (!multiple && this.tab === 'simple') {
      const feature = this.mapFeatures?.findMatchingFeature(shown) ?? null;
      content.append(this.featureHeader(shown, feature));
      if (feature) content.append(this.editorStack(shown, feature));
    } else if (this.tab === 'members' && shown instanceof Relation) {
      content.append(this.membersGrid(shown));
    } else {
      content.append(this.tagGrid(shown), ...(this.mixed ? [] : [this.relationsGrid(shown)]));
    }
    this.root.append(content);
    if (!multiple) this.root.append(this.tabBar(), this.entityLine(shown));
    const focus = this.focusAfter;
    this.focusAfter = null;
    if (focus) {
      const input = [...this.root.querySelectorAll<HTMLElement>('[data-field]')].find(i => i.dataset.key === focus.key && i.dataset.field === focus.field);
      if (input) {
        input.focus();
        if (input instanceof HTMLInputElement && (input.value === NEW_KEY || input.value === NEW_VALUE)) input.select();
      }
    }
  }

  /**
   * The tags of an OSM object next to those of an object of a layer, with a button to copy each one that differs
   * (Potlatch 3 BackgroundMergePanel, which it shows for the layers of a snapshot server only).
   */
  private comparison({ entity, layer, osm }: { entity: Entity; layer: Layer; osm: Entity }): HTMLElement {
    const cell = (text = '', className = '') => Object.assign(element('td', className, text), { title: text });
    const rows = [...new Set([...Object.keys(entity.tags), ...Object.keys(osm.tags)])].sort().map(key => {
      const value = entity.tags[key];
      const now = osm.tags[key];
      const copy = element('button', '', '<<');
      copy.title = `Copy ${key} to the OSM object`;
      copy.onclick = () => osm.setTag(key, value, this.undo.addAction);
      const colour = value === undefined ? '' : value === now ? 'tv-same' : now === undefined ? 'tv-new' : 'tv-conflict';
      return element('tr', '', cell(key), cell(now), element('td', '', ...(value !== undefined && value !== now ? [copy] : [])), cell(value, colour));
    });
    const heads = element('tr', '', ...['Key', 'OSM value', '', 'Layer value'].map(h => element('th', '', h)));
    return element('div', 'tv-content tv-compare', element('p', 'tv-help', `Compare with the layer ${layer.name}`),
      element('div', 'tv-grid', element('table', 'tv-tags', element('thead', '', heads), element('tbody', '', ...rows))),
      element('p', 'tv-help', 'Click << to copy a tag to the OSM object.'));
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
      for (const r of row.parentElement!.querySelectorAll('tr.selected')) r.classList.remove('selected');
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

  /** The relations the shown objects are in, with their roles, menus and delete buttons, and the Remove from and Add to links. */
  private relationsGrid(shown: Entity | EntityCollection): HTMLElement {
    const rows = this.memberships(shown).map(m => this.relationRow(shown, m));
    const head = element('tr', '', element('th', '', 'Relation'), element('th', '', 'ID'), element('th', '', 'Role'), element('th', ''));
    const grid = element('div', 'tv-grid tv-relations', element('table', 'tv-tags', element('thead', '', head), element('tbody', '', ...rows)));
    grid.ondblclick = e => {
      if (!(e.target as HTMLElement).closest('tbody')) this.addToRelation(shown);
    };
    const remove = link('Remove from', () => {
      const m = this.memberships(shown).find(r => `${r.relation.id}/${r.index}` === this.selectedMembership);
      if (m) this.removeFromRelation(shown, m);
    });
    remove.classList.toggle('disabled', this.selectedMembership === null);
    return element('div', 'tv-advanced tv-small', grid, element('div', 'tv-links', remove, link('Add to', () => this.addToRelation(shown))));
  }

  /** The relations grid rows, in the order of the relations and of the memberships in each (Potlatch 3 getRelationMemberships). */
  private memberships(shown: Entity | EntityCollection): Membership[] {
    if (shown instanceof EntityCollection) return shown.relationMemberships.map(m => ({ ...m, index: -1 }));
    return shown.parentRelations.flatMap(relation => relation.findEntityMemberIndexes(shown).map(index => ({ relation, index, role: relation.members[index].role, universal: true })));
  }

  /** One row of the relations grid. Double-clicking it opens the relation's editor. */
  private relationRow(shown: Entity | EntityCollection, m: Membership): HTMLElement {
    const key = `${m.relation.id}/${m.index}`;
    const role = input(m.role, key, 'role', false);
    role.onchange = () => {
      if (shown instanceof EntityCollection) shown.setRole(m.relation, role.value, this.undo.addAction);
      else m.relation.setMember(m.index, { type: shown.type, ref: shown.id, role: role.value }, this.undo.addAction);
    };
    const description = element('td', 'tv-description');
    description.innerHTML = adaptHTMLDescription(m.relation.getDescription());
    const menu = element('button', 'tv-menu-button', '▾');
    menu.title = 'Relation actions';
    menu.onclick = () => this.relationMenu(menu, shown, m);
    const del = element('button', 'tv-delete', '×');
    del.title = 'Remove from this relation';
    del.onclick = () => {
      del.disabled = true;
      this.removeFromRelation(shown, m);
    };
    const id = element('td', '', m.index === -1 ? String(m.relation.id) : key);
    const row = element('tr', '', description, id, element('td', '', role), element('td', '', menu, del));
    row.classList.toggle('selected', key === this.selectedMembership);
    row.addEventListener('focusin', () => this.selectMembership(row, key));
    row.addEventListener('click', () => this.selectMembership(row, key));
    for (const cell of [description, id]) cell.ondblclick = () => this.openRelationEditor(m.relation);
    return row;
  }

  /** Make a relations grid row the one Remove from removes. */
  private selectMembership(row: HTMLElement, key: string): void {
    if (this.selectedMembership === key) return;
    this.selectedMembership = key;
    for (const r of row.parentElement!.querySelectorAll('tr.selected')) r.classList.remove('selected');
    row.classList.add('selected');
    [...this.root.querySelectorAll('.tv-links a')].find(a => a.textContent === 'Remove from')?.classList.remove('disabled');
  }

  /** Remove the row's membership, or for several objects all their memberships (Potlatch 3 TagViewer.removeFromRelation). */
  private removeFromRelation(shown: Entity | EntityCollection, m: Membership): void {
    this.selectedMembership = null;
    if (shown instanceof EntityCollection) shown.removeFromRelation(m.relation, this.undo.addAction);
    else m.relation.removeMemberByIndex(m.index, this.undo.addAction);
  }

  /** The relation actions menu of a row (Potlatch 3 TagViewer.createRelationMenu and selectRelationMenu). */
  private relationMenu(button: HTMLElement, shown: Entity | EntityCollection, m: Membership): void {
    const rel = m.relation;
    const entities = shown instanceof EntityCollection ? shown.entities : [shown];
    const items: [string, boolean, () => void][] = [
      ['Select all members', true, () => this.onSelect([...new Set([...entities, ...rel.memberEntities])])],
      ['Deselect all members', true, () => this.onSelect(entities.filter(e => !e.parents.has(rel)))],
      ['Add selection to this relation', shown instanceof EntityCollection && !m.universal, () => (shown as EntityCollection).addToRelation(rel, this.undo.addAction)],
      ['Delete relation', true, () => {
        if (confirm(`This relation has ${rel.members.length} members. Deleting it will affect all of them and erase this ${rel.getRelationType()}. Are you really sure?`)) rel.remove(this.undo.addAction);
      }]
    ];
    const menu = element('div', 'tv-menu');
    for (const [label, enabled, action] of items) {
      const item = element('div', enabled ? '' : 'disabled', label);
      if (enabled) item.onclick = () => { close(); action(); };
      menu.append(item);
    }
    const box = button.getBoundingClientRect();
    menu.style.left = `${box.left}px`;
    menu.style.top = `${box.bottom}px`;
    (button.closest('dialog') ?? document.body).append(menu);
    const outside = (e: MouseEvent) => {
      if (!menu.contains(e.target as globalThis.Node)) close();
    };
    const close = () => {
      menu.remove();
      document.removeEventListener('mousedown', outside, true);
    };
    document.addEventListener('mousedown', outside, true);
  }

  /** The members of a relation, with editable roles, rearranged by dragging (Potlatch 3 TagViewer.setupMembers). */
  private membersGrid(rel: Relation): HTMLElement {
    const rows = rel.members.map((m, i) => {
      const role = input(m.role, String(i), 'role', false);
      role.onchange = () => rel.setMember(i, { type: m.type, ref: m.ref, role: role.value }, this.undo.addAction);
      const row = element('tr', '', element('td', '', m.type), element('td', '', String(m.ref)), element('td', '', role));
      row.draggable = true;
      row.ondragstart = e => e.dataTransfer!.setData('text/plain', String(i));
      row.ondragover = e => e.preventDefault();
      row.ondrop = e => {
        e.preventDefault();
        const from = Number(e.dataTransfer!.getData('text/plain'));
        if (from === i) return;
        const order = rel.members.slice();
        order.splice(i, 0, ...order.splice(from, 1));
        this.rearrangeMembers(rel, order);
      };
      return row;
    });
    const head = element('tr', '', element('th', '', 'Type'), element('th', '', 'ID'), element('th', '', 'Role'));
    return element('div', 'tv-advanced', element('div', 'tv-label', 'Relation Members'), element('div', 'tv-grid', element('table', 'tv-tags tv-members', element('thead', '', head), element('tbody', '', ...rows))));
  }

  /** Put the members in a new order as one action (Potlatch 3 TagViewer.membersChange). */
  private rearrangeMembers(rel: Relation, order: Member[]): void {
    const undo = new CompositeUndoableAction(`Rearrange relation members for ${rel.id}`);
    for (let i = rel.members.length - 1; i >= 0; i--) rel.removeMemberByIndex(i, undo.push);
    for (const m of order) rel.appendMember(m, undo.push);
    this.undo.addAction(undo);
  }

  /** Add the shown objects to a relation (Potlatch 3 RelationSelectPanel.updateEntityAndClose). */
  private addEntityTo(shown: Entity | EntityCollection, rel: Relation, performAction: Perform): void {
    if (shown instanceof EntityCollection) shown.addToRelation(rel, performAction);
    else rel.appendMember({ type: shown.type, ref: shown.id, role: '' }, performAction);
  }

  /**
   * Pick relations with some tags, other than a shown relation itself, to add the shown objects to, or a new one with
   * the first value of each tag, or a loaded one (Potlatch 3 RelationSelectPanel).
   */
  private addToRelation(shown: Entity | EntityCollection, relationTags: RelationTag[] = []): void {
    const titles = [...this.graph.relations.values()].filter(r => !r.deleted && r !== shown && hasRelationTags(r, relationTags)).map(r => ({ label: r.getDescription(), id: r.id }));
    titles.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
    const list = element('select', 'tv-list');
    list.multiple = true;
    list.size = 12;
    for (const t of titles) list.add(new Option(`${t.id}: ${t.label}`, String(t.id)));
    const select = element('button', '', 'Select');
    select.disabled = true;
    list.onchange = () => { select.disabled = list.selectedOptions.length === 0; };
    const newRelation = element('button', '', 'New Relation...');
    const load = element('button', '', 'Load Relation...');
    load.disabled = this.graph !== this.osm;
    const dialog = openDialog('Select Relation', element('p', '', titles.length === 0 ? 'No relations available' : 'These relations are available:'), list,
      element('div', 'tv-buttons', newRelation, load, element('span', 'tv-spacer'), select));
    select.onclick = () => {
      const undo = new CompositeUndoableAction('Add to relation');
      for (const o of list.selectedOptions) this.addEntityTo(shown, this.graph.relations.get(Number(o.value))!, undo.push);
      this.undo.addAction(undo);
      dialog.close();
    };
    newRelation.onclick = () => {
      const entities = shown instanceof EntityCollection ? shown.entities : [shown];
      const rel = this.graph.createRelation(Object.fromEntries(relationTags.map(t => [t.k, t.values[0]])), entities.map(e => ({ type: e.type, ref: e.id, role: '' })), this.undo.addAction);
      dialog.close();
      this.openRelationEditor(rel);
    };
    load.onclick = () => {
      dialog.close();
      this.loadRelationDialog(shown);
    };
  }

  /** Add the shown objects to a relation given by its id, loading it if needed (Potlatch 3 RelationLoaderPanel). */
  private loadRelationDialog(shown: Entity | EntityCollection): void {
    const id = element('input', 'tv-relation-id');
    id.inputMode = 'numeric';
    id.oninput = () => { id.value = id.value.replace(/\D/g, ''); };
    const load = element('button', '', 'Load');
    const dialog = openDialog('Load Relation', element('label', '', 'Relation ID: ', id), element('div', 'tv-buttons', element('span', 'tv-spacer'), load));
    id.focus();
    id.onkeydown = e => {
      if (e.key === 'Enter') load.click();
    };
    load.onclick = async () => {
      const relid = Number(id.value);
      dialog.close();
      if (!relid) return;
      if (!this.graph.relations.has(relid)) await this.loadRelation(relid);
      const rel = this.graph.relations.get(relid);
      if (!rel || rel.deleted) return;
      const undo = new CompositeUndoableAction('Add to relation');
      this.addEntityTo(shown, rel, undo.push);
      this.undo.addAction(undo);
    };
  }

  /** Edit a relation's tags, relations and members in a dialog (Potlatch 3 RelationEditorPanel). */
  private openRelationEditor(relation: Relation): void {
    this.editor?.dialog.close();
    const root = element('div', 'tv-editor');
    const dialog = openDialog('Edit Relation', root);
    const viewer = new TagViewer(root, this.undo, this.osm);
    viewer.layerOf = this.layerOf;
    viewer.onSelect = this.onSelect;
    viewer.loadRelation = this.loadRelation;
    viewer.onHistory = this.onHistory;
    viewer.web = this.web;
    viewer.mapFeatures = this.mapFeatures;
    viewer.setEntity([relation]);
    const editor = { dialog, viewer, relation };
    this.editor = editor;
    dialog.addEventListener('close', () => {
      editor.viewer.editor?.dialog.close();
      if (this.editor === editor) this.editor = null;
    });
  }

  /**
   * The feature's icon and details, name and help link, or for an object without a feature, a summary of its tags and
   * relations; the name opens the feature menu (Potlatch 3 TagViewer.updateCategoryImageAndText).
   */
  private featureHeader(entity: Entity, feature: Feature | null): HTMLElement {
    const icon = element('div', 'tv-feature-icon');
    const details = element('div', 'tv-feature-details');
    const name = element('button', 'tv-feature-name', feature?.name ?? 'unknown');
    name.type = 'button';
    name.disabled = !this.mapFeatures;
    name.onclick = () => openFeatureMenu(name, this.mapFeatures!, featureType(entity), feature, f => changeFeature(entity, feature, f, this.undo.addAction));
    const header = element('div', 'tv-feature', element('div', 'tv-feature-row', icon, details), element('div', 'tv-feature-row', name));
    if (feature) {
      if (feature.image) icon.append(Object.assign(document.createElement('img'), { src: feature.image, alt: '' }));
      details.innerHTML = fontsToSpans(feature.htmlDetails(entity));
      const help = feature.helpURL;
      if (help) {
        const a = Object.assign(document.createElement('a'), { href: help, target: 'potlatch_help', className: 'tv-feature-help', title: 'Help' });
        a.append(Object.assign(document.createElement('img'), { src: 'embedded/information.svg', alt: 'Help' }));
        name.after(a);
      }
    } else if (entity.hasTags() || entity.parentRelations.length > 0) {
      details.innerHTML = '<b>Not recognised</b><br><span style="font-size: 10px">Try looking at the tags under the advanced properties</span>';
      header.append(this.tagSummary(entity));
    } else {
      details.innerHTML = `<b>No tags set</b><br><span style="font-size: 10px">Please use the menu below to define what this ${entity.type} is</span>`;
    }
    return header;
  }

  /**
   * The feature's editors on pages, as tabs or sliding panels: Basic, with the inputs shown for the object, then a
   * page for each input category with all its inputs, those of a subcategory in a closed panel (Potlatch 3
   * TagViewer.initialiseEditors).
   */
  private editorStack(entity: Entity, feature: Feature): HTMLElement {
    if (this.editors?.entity !== entity || this.editors.feature !== feature) {
      this.editors = { entity, feature, basic: feature.inputs.filter(i => i.isOnBasicTab(entity)) };
      this.page = '';
      this.openPanels.clear();
    }
    const categories = [...new Set(feature.inputs.map(i => i.category).filter(c => c !== ''))];
    const rank = (c: string) => (CATEGORY_ORDER.includes(c) ? CATEGORY_ORDER.indexOf(c) : CATEGORY_ORDER.length);
    categories.sort((a, b) => rank(a) - rank(b));
    const setTag = (key: string, value: string | null) => entity.setTag(key, value, this.undo.addAction);
    const inputEditor = (input: Input) => {
      if (input.type === 'route') return routeEditor(input, entity, this.undo.addAction, r => this.openRelationEditor(r), () => this.addToRelation(entity, input.relationTags));
      if (input.type !== 'turn') return editor(input, entity, setTag);
      return turnEditor(input, entity as OsmNode, this.turns, {
        graph: this.graph,
        performAction: this.undo.addAction,
        open: r => this.openRelationEditor(r),
        redraw: () => this.render(),
        show: (from, to) => {
          this.turnWays.from.push(...from);
          this.turnWays.to.push(...to);
        }
      });
    };
    const pageContent = (category: string): HTMLElement => {
      if (category === '') return element('div', 'ed-page', ...this.editors!.basic.map(inputEditor));
      const page = element('div', 'ed-page');
      const panels = new Map<string, HTMLElement>();
      for (const input of feature.inputs.filter(i => i.category === category)) {
        if (!input.subcategory) {
          page.append(inputEditor(input));
          continue;
        }
        let panel = panels.get(input.subcategory);
        if (!panel) {
          const id = `${category}/${input.subcategory}`;
          const details = element('details', 'ed-panel', element('summary', '', input.subcategory));
          details.open = this.openPanels.has(id);
          details.ontoggle = () => (details.open ? this.openPanels.add(id) : this.openPanels.delete(id));
          panel = details;
          panels.set(input.subcategory, panel);
          page.append(panel);
        }
        panel.append(inputEditor(input));
      }
      return page;
    };
    const heading = (category: string, className: string): HTMLElement => {
      const button = element('button', className, category || 'Basic');
      button.type = 'button';
      button.classList.toggle('current', category === this.page);
      if (CATEGORY_ICONS[category]) button.prepend(Object.assign(document.createElement('img'), { src: `embedded/${CATEGORY_ICONS[category]}.png`, alt: '' }));
      button.onclick = () => {
        this.page = category;
        this.render();
      };
      return button;
    };
    const pages = ['', ...categories];
    if (this.tabbed) return element('div', 'ed-stack ed-tabbed', element('div', 'ed-tabs', ...pages.map(c => heading(c, 'ed-tab'))), pageContent(this.page));
    return element('div', 'ed-stack ed-accordion', ...pages.flatMap(c => (c === this.page ? [heading(c, 'ed-header'), pageContent(c)] : [heading(c, 'ed-header')])));
  }

  /** A summary of an object's tags and relations, with a link to the Advanced tab (Potlatch 3 TagViewer.tagSummary). */
  private tagSummary(entity: Entity): HTMLElement {
    const tags = { ...entity.tags };
    let count = Object.keys(tags).length;
    const parts: string[] = [];
    if (tags.name) {
      parts.push(`<b>${escapeHTML(tags.name)}</b>`);
      delete tags.name;
      count--;
    }
    for (const k of Object.keys(tags)) {
      if (NOUN_KEYS.includes(k)) {
        parts.push(`<b>${escapeHTML(k)}</b>=${escapeHTML(tags[k])}`);
        count--;
      }
    }
    let summary = 'none';
    if (parts.length > 0) {
      if (count === 1) parts.push('and 1 other tag');
      else if (count > 1) parts.push(`and ${count} other tags`);
      summary = parts.join('; ');
    } else if (count > 0) {
      summary = escapeHTML(Object.entries(entity.tags).map(([k, v]) => `${k}=${v}`).join('; '));
    }
    const relations = entity.parentRelations.map(rel => {
      const t = rel.tags;
      if (t.type && t.name) return `<b>${escapeHTML(t.type)}</b> (${escapeHTML(t.name)})`;
      return t.type ? `<b>${escapeHTML(t.type)}</b>` : escapeHTML(t.name || t.ref || 'unknown');
    });
    const p = element('p', 'tv-feature-summary');
    p.innerHTML = `Tags: ${summary}${relations.length > 0 ? `<br>Relations: ${relations.join('; ')}` : ''} `;
    const edit = link('edit', () => this.togglePanel());
    p.append(element('b', '', '(', edit, ')'));
    return p;
  }

  /** The Simple and Advanced links below the tabs (Potlatch 3 LinkBar). */
  private tabBar(): HTMLElement {
    const bar = element('div', 'tv-bar');
    const tabs: [Tab, string][] = [['simple', 'Simple'], ['advanced', 'Advanced']];
    if (this.shown instanceof Relation) tabs.push(['members', 'Members']);
    for (const [tab, label] of tabs) {
      const a = link(label, () => {
        this.tab = tab;
        this.render();
      });
      a.classList.toggle('current', this.tab === tab);
      bar.append(a);
    }
    const views = element('span', 'tv-views');
    for (const [tabbed, title, icon] of [[true, 'Show in tabs', 'view_tabbed'], [false, 'Show in sliding windows', 'view_accordion']] as const) {
      const enabled = this.tab === 'simple' && this.tabbed !== tabbed;
      const button = element('button', 'tv-view');
      Object.assign(button, { type: 'button', title, disabled: !enabled });
      button.append(Object.assign(document.createElement('img'), { src: `embedded/${icon}${enabled ? '' : '_disabled'}.png`, alt: title }));
      button.onclick = () => {
        this.tabbed = tabbed;
        this.render();
      };
      views.append(button);
    }
    bar.append(views);
    return bar;
  }

  /** The shown object's type and id, which shows its history and links to its page once it is on the server, and the menu of related objects. */
  private entityLine(shown: Entity): HTMLElement {
    const id = document.createElement(shown.id > 0 ? 'a' : 'span');
    if (id instanceof HTMLAnchorElement) {
      id.href = `${this.web}/${shown.type}/${shown.id}`;
      id.title = 'Show history';
      id.onclick = e => {
        e.preventDefault();
        this.onHistory(shown);
      };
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

/**
 * A text field for row `key`'s key, value or role; Enter commits it and Esc restores it. Keys and values are limited
 * to 255 characters, as in Potlatch 3.
 */
function input(value: string, key: string, field: 'key' | 'value' | 'role', limited = true): HTMLInputElement {
  const el = document.createElement('input');
  el.value = value;
  if (limited) el.maxLength = MAX_CHARS;
  el.spellcheck = false;
  el.dataset.key = key;
  el.dataset.field = field;
  el.className = `tv-${field}`;
  if (value === DIFFERENT) el.classList.add('different');
  el.onkeydown = e => {
    if (e.key === 'Enter') el.blur();
    else if (e.key === 'Escape') {
      e.preventDefault();
      el.value = value;
      el.blur();
    }
  };
  return el;
}

/** A relation description with a route's type in bold and cycle network numbers in colour (Potlatch 3 TagViewer.adaptHTMLDescription). */
function adaptHTMLDescription(text: string): string {
  return text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
    .replace(/^route (\w+) /, '<b>$1</b> ')
    .replace(/ncn (\d+)/, '<span style="color:#FF0000">$1</span>')
    .replace(/rcn (\d+)/, '<span style="color:#00CCCC">$1</span>')
    .replace(/lcn (\d+)/, '<span style="color:#0000FF">$1</span>');
}

/** Open a modal dialog with a title bar and close button, removed once closed (Potlatch 3 TitleWindow). */
export function openDialog(title: string, ...content: (globalThis.Node | string)[]): HTMLDialogElement {
  const dialog = element('dialog', 'tv-dialog');
  const close = element('button', 'tv-close', '×');
  close.title = 'Close';
  close.onclick = () => dialog.close();
  dialog.append(element('div', 'tv-title', element('span', '', title), close), ...content);
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

/** An icon's HTML with its font elements as spans, their sizes in pixels. */
export function fontsToSpans(html: string): string {
  return html.replace(/<font size="(\d+)pt">/g, '<span style="font-size: $1px">').replace(/<\/font>/g, '</span>');
}

/** A link-style button (Potlatch 3 LinkButton). */
export function link(label: string, onclick: () => void): HTMLAnchorElement {
  const a = document.createElement('a');
  a.textContent = label;
  a.href = '#';
  a.onclick = e => {
    e.preventDefault();
    if (!a.classList.contains('disabled')) onclick();
  };
  return a;
}

/** An object's type in the feature menu: a closed way or multipolygon is an area (Potlatch 3 TagViewer.limitType). */
function featureType(entity: Entity): FeatureType {
  if (entity instanceof OsmNode) return 'point';
  if (entity instanceof Way) return entity.isArea() ? 'area' : 'line';
  return entity.tags.type === 'multipolygon' ? 'area' : 'relation';
}

/** Create an element with a class and children. */
export function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  el.append(...children);
  return el;
}

/** "way" to "Way". */
function capitalize(s: string): string {
  return s[0].toUpperCase() + s.slice(1);
}
