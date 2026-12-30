import type { Server } from '../osm/api';
import { fetchHistory } from '../osm/history';
import type { Entity } from '../osm/model';
import { element, openDialog } from './tagviewer';

/** Show who changed an object, when, and how (Potlatch 3 HistoryDialog). */
export async function showHistory(entity: Entity, server: Server): Promise<void> {
  const body = element('div', 'hd-body', 'Loading data...');
  const close = element('button', '', 'Close');
  const dialog = openDialog(`History for ${entity.type} ${entity.id}`, body,
    element('div', 'tv-buttons', element('span', 'tv-spacer'), page('More details...', `${server.web}/${entity.type}/${entity.id}`), close));
  dialog.classList.add('hd-dialog');
  close.onclick = () => dialog.close();
  try {
    const { rows, comments } = await fetchHistory(entity.type, entity.id, server.api);
    body.replaceChildren(element('table', '',
      element('thead', '', element('tr', '', ...['Version', 'Date', 'Changes', 'User', 'Comment'].map(h => element('th', '', h)))),
      element('tbody', '', ...rows.map(r => element('tr', '', ...[
        r.version, r.timestamp.replace('T', ' ').replace('Z', ''), r.changes.join('; '), r.user && page(r.user, `${server.web}/user/${encodeURIComponent(r.user)}`), comments.get(r.changeset) ?? ''
      ].map(cell => element('td', '', cell)))))));
  } catch (e) {
    body.textContent = `Couldn't download the history: ${(e as Error).message}`;
  }
}

/** A link to a page of the server's website, in a new tab. */
function page(text: string, href: string): HTMLAnchorElement {
  return Object.assign(document.createElement('a'), { textContent: text, href, target: '_blank', rel: 'noopener' });
}
