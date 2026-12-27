import type { Perform } from '../osm/actions';
import type { Graph, Node, Relation, Way } from '../osm/model';
import type { Input } from '../presets/mapfeatures';
import { dropdown, type Item } from './editors';
import { element, link } from './tagviewer';

/** The signs: the restriction tag's value and the name (Potlatch 3 TurnRestrictionIcon.restrictionTypes). */
const SIGNS = [['no_left_turn', 'No left turn'], ['no_right_turn', 'No right turn'], ['no_u_turn', 'No U turns'], ['no_straight_on', 'No straight on'],
  ['only_left_turn', 'Left turn only'], ['only_right_turn', 'Right turn only'], ['only_straight_on', 'Straight on only']];

/** A new turn restriction, whose relation is made once it has a sign and both ways. */
type Draft = { sign?: string; from?: Way; to?: Way };
/** What the editor keeps between redraws: the new turn restriction, if any, and those shown on the map. */
export type TurnState = { draft: Draft | null; shown: Set<Relation | null> };

/** What the editor needs from the tag panel. */
interface TurnHost {
  graph: Graph;
  performAction: Perform;
  /** Open a relation's editor. */
  open(relation: Relation): void;
  /** Redraw the panel. */
  redraw(): void;
  /** Show ways on the map, from in red and to in blue. */
  show(from: Way[], to: Way[]): void;
}

/**
 * The turn restrictions at a junction node, each with its sign, its from and to ways and links to show, open and
 * delete it, and a link to add one (Potlatch 3 TurnRestrictionEditor and TurnRestrictionIcon). Unlike in Potlatch 3,
 * the relation is made once the sign and both ways are chosen, a sign or way that is not in a list shows as it is,
 * and choosing a way changes its own role only.
 */
export function turnEditor(input: Input, node: Node, state: TurnState, host: TurnHost): HTMLElement {
  const { graph, performAction } = host;
  const ways = node.parentWays.filter(w => w.nodes[0] === node || w.nodes[w.nodes.length - 1] === node);
  /** A row: the sign, the from and to lists and the links; `relation` is null for the new turn restriction. */
  const row = (relation: Relation | null, sign: HTMLElement, from: HTMLSelectElement, to: HTMLSelectElement, shown: { from: Way[]; to: Way[] }, links: HTMLElement[]): HTMLElement => {
    const isShown = state.shown.has(relation);
    if (isShown) host.show(shown.from, shown.to);
    const show = link(isShown ? 'Hide' : 'Show', () => {
      if (isShown) state.shown.delete(relation);
      else state.shown.add(relation);
      host.redraw();
    });
    const field = (label: string, list: HTMLElement) => element('label', '', element('span', '', label), list);
    return element('div', `ed-turn${isShown ? ' shown' : ''}`, element('div', 'ed-turn-fields', sign, element('div', 'ed-turn-ways', field('From', from), field('To', to))),
      element('div', 'ed-turn-links', show, ...links));
  };

  const rows = input.memberships(node).map(({ relation }) => {
    const key = `${input.name}/${relation.id}`;
    const wayList = (role: string) => {
      const members = relation.members.filter(m => m.role === role);
      const known = members.length === 1 && members[0].type === 'way' && ways.some(w => w.id === members[0].ref);
      const other = members.map(m => (m.type === 'way' && graph.ways.get(m.ref)?.getDescription()) || `${m.type} ${m.ref}`).join(', ');
      return wayField(`${key}/${role}`, ways, known ? members[0].ref : null, other, way => relation.setRoleMember({ type: 'way', ref: way.id, role }, performAction));
    };
    return row(relation, signField(key, relation.tags.restriction, sign => relation.setTag('restriction', sign, performAction)), wayList('from'), wayList('to'),
      { from: relation.findMembersByRole('from'), to: relation.findMembersByRole('to') }, [link('Advanced...', () => host.open(relation)), link('Delete', () => relation.remove(performAction))]);
  });

  const { draft } = state;
  if (draft) {
    const key = `${input.name}/new`;
    const way = (role: 'from' | 'to') => ways.find(w => w === draft[role]);
    const change = (part: Draft) => {
      Object.assign(draft, { from: way('from'), to: way('to') }, part);
      if (!draft.sign || !draft.from || !draft.to) {
        host.redraw();
        return;
      }
      state.draft = null;
      const relation = graph.createRelation({ type: 'restriction', restriction: draft.sign },
        [{ type: 'way', ref: draft.from.id, role: 'from' }, { type: 'node', ref: node.id, role: 'via' }, { type: 'way', ref: draft.to.id, role: 'to' }], performAction);
      if (state.shown.delete(null)) state.shown.add(relation);
    };
    const wayList = (role: 'from' | 'to') => wayField(`${key}/${role}`, ways, way(role)?.id ?? null, '', w => change({ [role]: w }));
    const cancel = link('Cancel', () => {
      state.draft = null;
      state.shown.delete(null);
      host.redraw();
    });
    rows.push(row(null, signField(key, draft.sign, sign => change({ sign })), wayList('from'), wayList('to'), { from: ways.filter(w => w === draft.from), to: ways.filter(w => w === draft.to) }, [cancel]));
  }
  const add = link('Add new turn restriction', () => {
    state.draft = {};
    host.redraw();
  });
  add.classList.toggle('disabled', draft !== null);
  const list = element('div', 'ed-routes', element('div', 'ed-heading', input.name), ...rows, add);
  list.title = input.description;
  return list;
}

/** The sign of a turn restriction, with a list of signs to choose from; another value shows as it is. */
function signField(key: string, value: string | undefined, set: (sign: string) => void): HTMLElement {
  const items: Item[] = SIGNS.map(([sign, name]) => ({ content: [Object.assign(document.createElement('img'), { src: `features/restriction__${sign}.png`, alt: name })], title: name, value: sign }));
  let selected = SIGNS.findIndex(s => s[0] === value);
  if (selected < 0) {
    items.push({ content: [value ?? element('i', 'ed-unset', 'Unset')], title: value ? 'Unknown value' : 'Field not set', value: value ?? null });
    selected = items.length - 1;
  }
  return dropdown(key, items, selected, 'ed-list ed-signs', sign => set(sign!));
}

/** A list of ways with the one with id `selected`, or else a text for what is there now. */
function wayField(key: string, ways: Way[], selected: number | null, other: string, set: (way: Way) => void): HTMLSelectElement {
  const list = element('select', '');
  for (const way of ways) list.add(new Option(way.getDescription(), String(way.id)));
  if (selected === null) {
    list.add(new Option(other, '', true, true), 0);
    list.options[0].disabled = true;
  } else {
    list.value = String(selected);
  }
  list.title = list.selectedOptions[0].text;
  list.dataset.key = key;
  list.dataset.field = 'editor';
  list.onchange = () => set(ways.find(w => String(w.id) === list.value)!);
  return list;
}
