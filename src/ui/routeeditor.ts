import type { Perform } from '../osm/actions';
import type { Entity, Relation } from '../osm/model';
import { fillIn, type Input } from '../presets/mapfeatures';
import { element, fontsToSpans, link } from './tagviewer';

/** The directions of an object in a route: the label and the role (Potlatch 3 RouteIcon.routeDirs). */
const DIRECTIONS = [['>>', 'forward'], ['<<', 'backward'], ['<>', '']];

/**
 * The routes of an input that an object is in, with its direction in each, and a link to add it to more; a click on
 * a route opens it (Potlatch 3 RouteEditor and RouteIcon). Unlike in Potlatch 3, a role that is not a direction is
 * shown, and removing the object from a route leaves the other places it has in the route.
 */
export function routeEditor(input: Input, entity: Entity, performAction: Perform, open: (route: Relation) => void, add: () => void): HTMLElement {
  const rows = input.memberships(entity).map(({ relation, position, role }) => {
    const route = element('button', 'ed-route-name');
    route.type = 'button';
    if (input.icon?.image) route.append(Object.assign(document.createElement('img'), { src: input.icon.image, alt: '' }));
    const details = element('span', '');
    if (input.icon) details.innerHTML = fontsToSpans(fillIn(input.icon.html, relation));
    else details.textContent = relation.getDescription();
    route.append(details);
    route.onclick = () => open(relation);
    const direction = element('select', '');
    for (const [label, value] of DIRECTIONS) direction.add(new Option(label, value));
    if (!DIRECTIONS.some(d => d[1] === role)) direction.add(new Option(role, role));
    direction.value = role;
    direction.title = 'Direction';
    direction.dataset.key = `${input.name}/${relation.id}/${position}`;
    direction.dataset.field = 'editor';
    direction.onchange = () => relation.setMember(position, { type: entity.type, ref: entity.id, role: direction.value }, performAction);
    const remove = element('button', 'tv-delete', '×');
    remove.type = 'button';
    remove.title = 'Remove from this route';
    remove.onclick = () => {
      remove.disabled = true;
      relation.removeMemberByIndex(position, performAction);
    };
    const row = element('div', 'ed-route', route, direction, remove);
    row.style.background = input.icon?.background ?? 'white';
    row.style.color = input.icon?.foreground ?? 'black';
    return row;
  });
  const list = element('div', 'ed-routes', element('div', 'ed-heading', input.name), ...rows, link('Add to a route', add));
  list.title = input.description;
  return list;
}
