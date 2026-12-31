import { isBackgroundUrl, type OwnBackground } from '../map/backgrounds';
import { element, link, openDialog } from './tagviewer';

/** Edit the user's own backgrounds, and pass the new list to `save` (Potlatch 3 BackgroundDialog, which lists all backgrounds). */
export function editBackgrounds(own: OwnBackground[], save: (own: OwnBackground[]) => void): void {
  const rows = element('tbody', '');
  const message = element('p', 'bd-message');
  /** Add a row for a background. */
  const add = (bg: OwnBackground): HTMLInputElement => {
    const [name, url] = [bg.name, bg.url].map(value => Object.assign(element('input', ''), { type: 'text', value, spellcheck: false }));
    name.ariaLabel = 'Name';
    url.ariaLabel = 'URL';
    const remove = element('button', 'tv-delete', 'X');
    remove.title = 'Delete background';
    const row = element('tr', '', element('td', '', name), element('td', '', url), element('td', '', remove));
    remove.onclick = () => row.remove();
    rows.append(row);
    return name;
  };
  own.forEach(add);
  /** Add an empty row, to type in. */
  const addEmpty = (): void => add({ name: '', url: '' }).focus();
  const ok = element('button', '', 'OK');
  const cancel = element('button', '', 'Cancel');
  const dialog = openDialog('My backgrounds',
    element('div', 'bd-list', element('table', 'tv-tags', element('thead', '', element('tr', '', ...['Name', 'URL', ''].map(h => element('th', '', h)))), rows)),
    element('p', 'tv-help', 'The URL of map images, with {zoom}, {x} and {y} (or {-y}, {quadkey}, or {bbox} for WMS), or of a MapLibre style.'), message,
    element('div', 'tv-buttons', link('Add', addEmpty), element('span', 'tv-spacer'), ok, cancel));
  dialog.classList.add('bd-dialog');
  if (own.length === 0) addEmpty();
  cancel.onclick = () => dialog.close();
  ok.onclick = () => {
    const list = [...rows.rows].map(row => [...row.querySelectorAll('input')].map(i => i.value.trim())).map(([name, url]) => ({ name, url })).filter(bg => bg.name || bg.url);
    const wrong = list.find(bg => !bg.name || !isBackgroundUrl(bg.url));
    if (wrong) {
      message.textContent = wrong.name ? `The URL of ${wrong.name} should start with http:// or https://` : 'Each background needs a name';
      return;
    }
    if (new Set(list.map(bg => bg.name)).size < list.length) {
      message.textContent = 'Each background needs a different name';
      return;
    }
    dialog.close();
    save(list);
  };
}
