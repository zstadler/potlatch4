import { readChanges, type Change, type Problem } from '../layers/changes';
import { readRoot, vectorFiles, type VectorFile } from '../layers/formats';
import type { Layer, Layers } from '../layers/layers';
import type { JsonElement, Node } from '../osm/model';
import { ask } from './savedialog';
import { element, link, openDialog } from './tagviewer';

/** Files that together are larger than this once unpacked, in bytes, are opened only after a warning. */
const LARGE = 50e6;

/** The stylesheets to choose from for a layer. */
export type Stylesheets = { name: string; url: string }[];

/** What the dialog needs from the map and its data. */
interface Host {
  /** How far a simplified way may be from the original, in degrees. */
  tolerance: () => number;
  /** Move the map to groups of nodes. */
  show: (groups: Iterable<Node>[]) => void;
  /** Apply changes to the OSM data, unless there are problems, and return those, or what was applied and its nodes. */
  apply: (changes: Change[], progress: (left: number) => void) => Promise<{ problems: Problem[]; applied: Change[]; nodes: Node[] }>;
  /** The web page of an object. */
  address: (e: JsonElement) => string;
}

/** The name of the file at an address, or the address if it has none. */
function fileName(url: string): string {
  const name = new URL(url).pathname.split('/').pop()!;
  try {
    return decodeURIComponent(name) || url;
  } catch {
    return name;
  }
}

/** Download a file. */
async function download(url: string): Promise<Uint8Array<ArrayBuffer>> {
  let response;
  try {
    response = await fetch(url);
  } catch {
    throw new Error('It could not be loaded. Its server may not allow web pages to use it');
  }
  if (!response.ok) throw new Error(`It could not be loaded: HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

/** Whether to open files, which the user decides if they are large. */
async function accept(name: string, files: VectorFile[]): Promise<boolean> {
  const size = files.reduce((sum, f) => sum + f.size, 0);
  if (size <= LARGE) return true;
  const { answer } = await ask('Large file', `${name} has ${Math.round(size / 1e6)} MB of data. Moving the map may be slow with it.`, ['Cancel', 'Open']);
  return answer === 'Open';
}

/** Split files into the changes in them and the files without any. */
async function splitChanges(files: VectorFile[]): Promise<{ changes: Change[]; others: VectorFile[] }> {
  const roots = [];
  const others = [];
  for (const file of files) {
    const root = await readRoot(file);
    if (readChanges([root]).length > 0) roots.push(root);
    else others.push(file);
  }
  return { changes: readChanges(roots), others };
}

/** A link to a web page, which opens in a new tab. */
function page(label: string, href: string): HTMLAnchorElement {
  return Object.assign(element('a', '', label), { href, target: '_blank', rel: 'noopener' });
}

/** List why changes were not applied, until the dialog is closed. */
function showProblems(file: string, problems: Problem[], address: (e: JsonElement) => string): Promise<void> {
  const items = problems.map(({ element: e, reason }) => {
    const label = `${e.type[0].toUpperCase()}${e.type.slice(1)} ${e.id}`;
    return element('li', '', e.id > 0 ? page(label, address(e)) : `New ${e.type} ${e.id}`, `${e.tags!.name ? ` (${e.tags!.name})` : ''} ${reason}`);
  });
  const ok = element('button', '', 'OK');
  const dialog = openDialog(`The changes in ${file} were not applied`, element('p', 'ly-reopen', 'No changes were applied because of the problems below. You can open the file again without "Apply changes", to see it as a layer.'),
    element('ul', 'ly-problems', ...items), element('div', 'tv-buttons', element('span', 'tv-spacer'), ok));
  dialog.classList.add('ly-dialog', 'ly-problems-dialog');
  ok.onclick = () => dialog.close();
  ok.focus();
  return new Promise(resolve => { dialog.addEventListener('close', () => resolve()); });
}

/** How many objects changes create, modify and delete. */
function summary(changes: Change[]): string {
  const count = (action: Change['action'], done: string) => {
    const n = changes.filter(c => c.action === action).length;
    return n > 0 ? [`${n} ${done}`] : [];
  };
  return [...count('create', 'created'), ...count('modify', 'modified'), ...count('delete', 'deleted')].join(', ');
}

/** Open files as layers below the OSM data, and list, show, hide, rename, restyle and delete the layers (Potlatch 3 VectorSourceDialog). */
export function showLayers(layers: Layers, stylesheets: Stylesheets, host: Host): void {
  const rows = element('tbody', '');
  const none = element('p', 'tv-help', 'No layers yet');
  const message = element('p', 'bd-message');
  /** Show a message, in red if something failed. */
  const say = (text: string, failed = false): void => {
    message.textContent = text;
    message.classList.toggle('ly-failed', failed);
  };
  const list = element('table', 'tv-tags', element('thead', '', element('tr', '', ...['Show', 'Select', 'Name', 'Style', '', ''].map(h => element('th', '', h)))), rows);
  /** The row of a layer. */
  const row = (layer: Layer): HTMLTableRowElement => {
    const show = Object.assign(element('input', ''), { type: 'checkbox', checked: layer.visible, ariaLabel: 'Show' });
    show.onchange = () => layers.setVisible(layer, show.checked);
    const select = Object.assign(element('input', ''), { type: 'checkbox', checked: layer.selectable, ariaLabel: 'Select' });
    select.onchange = () => layers.setSelectable(layer, select.checked);
    const name = Object.assign(element('input', ''), { type: 'text', value: layer.name, spellcheck: false, ariaLabel: 'Name', title: layer.url });
    name.onchange = () => { name.value = layers.rename(layer, name.value); };
    const style = element('select', '', ...stylesheets.map(s => new Option(s.name, s.url, false, s.url === layer.style)));
    style.ariaLabel = 'Style';
    style.onchange = () => layers.setStyle(layer, style.value).catch(e => {
      style.value = layer.style;
      say(`Stylesheet failed to load: ${(e as Error).message}`, true);
    });
    const zoom = link('Zoom to', () => {
      dialog.close();
      host.show([layer.renderer.graph.nodes.values()]);
    });
    const remove = element('button', 'tv-delete', 'X');
    remove.title = 'Delete layer';
    remove.onclick = () => {
      layers.remove(layer);
      refresh();
    };
    return element('tr', '', ...[show, select, name, style, zoom, remove].map(control => element('td', '', control)));
  };
  /** List the layers. */
  const refresh = (): void => {
    rows.replaceChildren(...layers.list.map(row));
    list.hidden = layers.list.length === 0;
    none.hidden = !list.hidden;
  };
  const simplify = Object.assign(element('input', ''), { type: 'checkbox' });
  const apply = Object.assign(element('input', ''), { type: 'checkbox' });
  const choose = element('button', '', 'Open...');
  const fetchButton = element('button', '', 'Fetch');
  /** Prevent opening a file twice, which would apply its changes twice. */
  const setBusy = (busy: boolean): void => {
    choose.disabled = busy;
    fetchButton.disabled = busy;
  };
  /** Open files whose data `load` gets, one after the other, and move the map to them. */
  const open = async (files: { name: string; url: string; load: () => Promise<Uint8Array<ArrayBuffer>> }[]): Promise<void> => {
    const tolerance = simplify.checked ? host.tolerance() : null;
    const applying = apply.checked;
    const shown: Iterable<Node>[] = [];
    const failures: string[] = [];
    const done: string[] = [];
    setBusy(true);
    for (const { name, url, load } of files) {
      say(`Opening ${name}...`);
      try {
        let parts = vectorFiles(await load());
        if (!await accept(name, parts)) continue;
        if (applying) {
          const { changes, others } = await splitChanges(parts);
          if (changes.length > 0) {
            const { problems, applied, nodes } = await host.apply(changes, left => say(`Opening ${name}... Objects to check: ${left}`));
            if (problems.length > 0) {
              await showProblems(name, problems, host.address);
              continue;
            }
            done.push(applied.length > 0 ? `${name}: ${summary(applied)}. Click Save to send them to OSM.` : `${name}: its changes are already in OSM`);
            if (nodes.length > 0) shown.push(nodes);
          }
          parts = others;
        }
        if (parts.length > 0) shown.push((await layers.add(name, url, parts, tolerance)).renderer.graph.nodes.values());
      } catch (e) {
        failures.push(`${name}: ${(e as Error).message}`);
      }
    }
    setBusy(false);
    refresh();
    say([...failures, ...done].join('\n'), failures.length > 0);
    if (shown.length > 0) host.show(shown);
    if (failures.length > 0 && !dialog.open) await ask('Vector file', failures.join('\n'), ['OK']);
  };
  const file = Object.assign(element('input', ''), { type: 'file', multiple: true, accept: '.gpx,.kml,.kmz,.osm,.osc,.zip', hidden: true });
  file.onchange = async () => {
    await open([...file.files!].map(f => ({ name: f.name, url: '', load: async () => new Uint8Array(await f.arrayBuffer()) })));
    file.value = '';
  };
  choose.onclick = () => file.click();
  const url = Object.assign(element('input', ''), { type: 'text', spellcheck: false, placeholder: 'https://', ariaLabel: 'URL' });
  fetchButton.onclick = () => {
    const address = url.value.trim();
    if (!URL.canParse(address) || !/^https?:/i.test(address)) {
      return say('The URL should start with http:// or https://', true);
    }
    return open([{ name: fileName(address), url: address, load: () => download(address) }]);
  };
  const close = element('button', '', 'Close');
  const dialog = openDialog('Vector file', element('div', 'bd-list', none, list),
    element('p', 'tv-help', 'Open a GPX, KML or OSM file, also zipped, as a layer below the OSM data. A layer is never saved to OSM.'),
    element('p', 'tv-help', 'With "Apply changes", the changes in an ', page('OsmChange', 'https://wiki.openstreetmap.org/wiki/OsmChange'), ' (.osc) or ', page('JOSM', 'https://wiki.openstreetmap.org/wiki/JOSM_file_format'), ' (.osm) file go into the OSM data instead, for you to check and save.'),
    element('div', 'ly-open', element('label', '', simplify, ' Simplify paths'), element('label', '', apply, ' Apply changes')),
    element('div', 'ly-open', choose, file, element('span', '', 'or URL'), url, fetchButton),
    message, element('div', 'tv-buttons', element('span', 'tv-spacer'), close));
  dialog.classList.add('ly-dialog');
  close.onclick = () => dialog.close();
  refresh();
}
