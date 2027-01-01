import { CompositeUndoableAction } from '../osm/actions';
import { ApiError, type Server } from '../osm/api';
import { login, logout, storedToken } from '../osm/auth';
import { Way, type Entity, type Tags } from '../osm/model';
import { changesetTags, classifyError, type SaveProblem, type Uploader, type UploadError } from '../osm/save';
import { element, link, openDialog } from './tagviewer';

/** Where the "Close changeset" choice is kept, as Potlatch 3 keeps close_changesets. */
const CLOSE_STORE = 'potlatch4.close_changesets';
/** Where a remembered answer to the far-away changeset question is kept. */
export const AFAR_STORE = 'potlatch4.afar_answer';
/** Changeset tags that cannot be edited (Potlatch 3 SaveDialog.allowForEdit). */
const FIXED = new Set(['created_by', 'version', 'build']);

/** What saving needs from the rest of the app. */
export interface SaveHost {
  server(): Server;
  uploader(): Uploader;
  status(text: string): void;
  /** Show whether a login is stored, after a login or logout. */
  loginChanged(): void;
  /** Deselect before saving, as Potlatch 3 does. */
  beforeSave(): void;
  /** Redraw and forget the undo history after a save or a change made outside it. */
  changed(): void;
  /** Show an object. */
  select(entity: Entity): void;
  /** Replace an object with the server's version. */
  revert(entity: Entity): Promise<void>;
}

/** Saving to the server: login, the Save dialog and the questions on errors (Potlatch 3 SaveManager and SaveDialog). */
export class SaveManager {
  private host: SaveHost;
  private busy = false;

  /** Save for `host`. */
  constructor(host: SaveHost) {
    this.host = host;
  }

  /** Save the changes, asking for a login and a comment as needed (Potlatch 3 SaveManager.saveChanges). Must start from a click or key. */
  async save(): Promise<void> {
    const up = this.host.uploader();
    if (this.busy) return;
    if (!up.hasChanges()) {
      this.host.status('No changes to save');
      return;
    }
    this.busy = true;
    try {
      this.host.beforeSave();
      const problems = up.problems();
      if (problems.length > 0 && !await this.confirmProblems(problems)) return;
      let token = storedToken(this.host.server());
      if (up.changeset && up.isAfar()) {
        let answer = load(AFAR_STORE);
        if (answer !== 'yes' && answer !== 'no') {
          const reply = await ask('Large changeset', 'Your previous changeset is still open and is a long way away. Create a new changeset?', ['No', 'Yes'], true);
          if (!reply.answer) return;
          answer = reply.answer.toLowerCase();
          if (reply.remember) store(AFAR_STORE, answer);
        }
        if (answer === 'yes' && token) await this.closeChangeset();
        else if (answer === 'yes') up.changeset = null;
      }
      token ??= await this.login();
      if (token) await this.dialog(token);
    } finally {
      this.busy = false;
    }
  }

  /** List problems, each selecting its object when clicked; true to save anyway, which a way with too many nodes prevents. */
  private confirmProblems(problems: SaveProblem[]): Promise<boolean> {
    const refused = problems.some(p => p.kind === 'manynodes');
    let chosen: Entity | null = null;
    let save = false;
    const items = problems.map(({ kind, entity, nodes }) => {
      const name = entity instanceof Way ? entity.getDescription() : '';
      const text = {
        sameplace: `Nodes ${nodes.map(n => n.id).join(', ')} are at the same place`,
        fewnodes: `${name} has fewer than 2 different nodes`,
        manynodes: `${name} has ${nodes.length} nodes, and the server accepts up to 2000`
      }[kind];
      return element('li', '', link(text, () => {
        chosen = entity;
        dialog.close();
      }));
    });
    const cancel = element('button', '', 'Cancel');
    const anyway = element('button', '', 'Save anyway');
    const dialog = openDialog('Check your changes', element('p', 'sd-question', `${refused ? 'Your changes cannot be saved yet.' : 'There may be problems in your changes.'} Click a problem to see it.`),
      element('ul', 'ly-problems', ...items), element('div', 'tv-buttons', element('span', 'tv-spacer'), cancel, ...(refused ? [] : [anyway])));
    cancel.onclick = () => dialog.close();
    anyway.onclick = () => {
      save = true;
      dialog.close();
    };
    cancel.focus();
    return new Promise(resolve => {
      dialog.addEventListener('close', () => {
        if (chosen) this.host.select(chosen);
        resolve(save);
      });
    });
  }

  /** Close the open changeset (Potlatch 3 C key). */
  async closeChangeset(): Promise<void> {
    const up = this.host.uploader();
    const token = storedToken(this.host.server());
    if (!up.changeset || !token) return;
    try {
      await up.closeChangeset(token);
      this.host.status('Changeset closed');
    } catch {
      this.host.status("Couldn't close changeset");
    }
  }

  /** Log in in a popup, with a dialog to cancel it; returns the token, or null (Potlatch 3 OAuthPanel). */
  private async login(): Promise<string | null> {
    let cancel!: () => void;
    const cancelled = new Promise<void>(resolve => { cancel = resolve; });
    const pending = login(this.host.server(), cancelled);
    const dialog = openDialog('Log in', element('p', '', `Log in to ${this.host.server().name} in the window that opened, to save your changes. Close this dialog to cancel.`));
    dialog.addEventListener('close', cancel);
    try {
      const token = await pending;
      this.host.loginChanged();
      return token;
    } catch (e) {
      if (!dialog.open) return null;
      this.host.status((e as Error).message);
      return null;
    } finally {
      dialog.close();
    }
  }

  /** The Save dialog: a comment and changeset tags, then the upload (Potlatch 3 SaveDialog). */
  private dialog(token: string): Promise<void> {
    const up = this.host.uploader();
    const tags: { k: string; v: string }[] = Object.entries(changesetTags()).map(([k, v]) => ({ k, v }));
    const comment = element('textarea', 'sd-comment');
    comment.maxLength = 255;
    const simple = element('div', 'sd-pane',
      element('p', '', 'Please enter a description of your edits. This will be used to give other mappers an idea of what changes you are making.'),
      element('p', 'sd-warning', `Your changes are saved to the ${this.host.server().name} database for everyone to see. This is not your own private map. Please don't save test changes or edits for personal use only.`),
      element('label', '', 'Comment:'), comment);
    const advanced = element('div', 'sd-pane');
    const panes = element('div', 'sd-panes', simple);
    const tabs = element('div', 'tv-bar');
    const showTab = (pane: HTMLElement) => {
      panes.replaceChildren(pane);
      if (pane === advanced) this.tagGrid(advanced, tags);
      tabs.replaceChildren(...[['Simple', simple], ['Advanced', advanced]].map(([label, p]) => (p === pane ? element('b', '', label as string) : link(label as string, () => showTab(p as HTMLElement)))));
    };
    const progress = element('div', 'sd-pane sd-progress');
    const data = element('textarea', 'sd-data');
    data.readOnly = true;
    const dataButton = element('button', '', 'View data');
    dataButton.hidden = true;
    dataButton.onclick = () => panes.replaceChildren(data);
    const closeBox = element('input', '');
    closeBox.type = 'checkbox';
    closeBox.checked = load(CLOSE_STORE) === 'true';
    const closeLabel = element('label', '', closeBox, ' Close changeset');
    const cancel = element('button', '', 'Cancel');
    const saveButton = element('button', '', 'Save >');
    const dialog = openDialog('Save Changes', panes, tabs, element('div', 'tv-buttons', dataButton, element('span', 'tv-spacer'), closeLabel, cancel, saveButton));
    dialog.classList.add('sd-dialog');
    let finish!: () => void;
    const finished = new Promise<void>(resolve => { finish = resolve; });
    dialog.addEventListener('close', () => finish());
    cancel.onclick = () => dialog.close();
    comment.oninput = () => {
      const i = tags.findIndex(t => t.k === 'comment');
      if (i >= 0) tags.splice(i, 1);
      if (comment.value !== '') tags.push({ k: 'comment', v: comment.value });
    };
    comment.onkeydown = e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        saveButton.click();
      }
    };
    const status = (text: string, fail = false) => progress.append(element('p', fail ? 'sd-fail' : '', text));
    const start = async (newChangeset: boolean) => {
      store(CLOSE_STORE, String(closeBox.checked));
      panes.replaceChildren(progress);
      tabs.hidden = true;
      saveButton.disabled = true;
      closeLabel.hidden = true;
      const changesetTagValues: Tags = Object.fromEntries(tags.filter(t => t.k !== '').map(t => [t.k, t.v]));
      try {
        if (newChangeset) {
          status('Creating changeset');
          await up.createChangeset(token, changesetTagValues);
        }
        const used = up.changeset!.tags;
        status(`Saving to changeset ${up.changeset!.id}`);
        status('Uploading changes');
        const xml = await this.upload(token, status, sent => {
          data.value = sent;
          dataButton.hidden = false;
        });
        if (xml === false) {
          tags.splice(0, tags.length, ...Object.entries(used).map(([k, v]) => ({ k, v })));
          comment.value = used.comment ?? '';
          progress.replaceChildren();
          tabs.hidden = false;
          closeLabel.hidden = false;
          saveButton.disabled = false;
          dataButton.hidden = true;
          showTab(simple);
          comment.focus();
          return;
        }
        if (xml === null) {
          status('Failure when uploading data', true);
        } else {
          if (closeBox.checked) await up.closeChangeset(token).catch(() => this.host.status("Couldn't close changeset"));
          this.host.changed();
          if (panes.firstChild !== data) dialog.close();
          // The close event comes in a later task; ending now lets an S right after the save start the next one.
          finish();
          this.host.status('Changes successfully saved');
        }
      } catch (e) {
        status(e instanceof ApiError && e.status === 401 ? this.expired() : `Error creating changeset: ${(e as Error).message}`, true);
      }
      saveButton.remove();
      cancel.textContent = 'Close';
    };
    saveButton.onclick = () => start(true);
    showTab(simple);
    if (up.changeset) start(false);
    else comment.focus();
    return finished;
  }

  /** Forget an expired login and say so. */
  private expired(): string {
    logout(this.host.server());
    this.host.loginChanged();
    return 'Your login has expired. Save again to log in.';
  }

  /**
   * Upload, passing each osmChange to `sending`, asking what to do when the server refuses, and retrying as the answer
   * says; returns the osmChange sent, null when the upload was given up, or false when a new changeset is needed
   * (Potlatch 3 XMLConnection.diffUploadAPIError and Connection's error handlers).
   */
  private async upload(token: string, status: (text: string, fail?: boolean) => void, sending: (xml: string) => void): Promise<string | null | false> {
    const up = this.host.uploader();
    for (;;) {
      try {
        return await up.upload(token, sending);
      } catch (e) {
        if (!(e instanceof ApiError)) {
          status(`Couldn't upload data: ${(e as Error).message}`, true);
          return null;
        }
        if (e.status === 401) {
          status(this.expired(), true);
          return null;
        }
        const error = classifyError(e, up.graph);
        if (!await this.question(error)) return null;
        if (error.kind === 'conflict' || error.kind === 'inuse') {
          if (!await this.download(error.entity!)) return null;
          this.host.changed();
        } else if (error.kind === 'deleted') {
          if (!error.entity!.deleted) {
            const refs = new CompositeUndoableAction('Delete refs');
            error.entity!.remove(refs.push);
            refs.doAction();
          }
          up.graph.forget(error.entity!);
          this.host.changed();
        } else if (error.kind === 'changeset') {
          up.changeset = null;
          return false;
        }
      }
    }
  }

  /** Replace an object with the server's version, offering to retry while that fails; false when given up. */
  private async download(entity: Entity): Promise<boolean> {
    for (;;) {
      try {
        await this.host.revert(entity);
        return true;
      } catch (e) {
        const message = `Couldn't download the current version from ${this.host.server().name}. There may be a problem with its servers. Please wait a few minutes before you retry. (The server said: ${(e as Error).message})`;
        if ((await ask('Error', message, ['Cancel', 'Retry'])).answer !== 'Retry') return false;
      }
    }
  }

  /** Ask what to do about an upload error; true to retry (Potlatch 3 Connection.throwConflictError and the others). */
  private async question(error: UploadError): Promise<boolean> {
    const said = ` (The server said: ${error.message})`;
    const questions: Record<UploadError['kind'], string> = {
      conflict: 'An item you edited has been changed by another mapper. Download their version and try again?',
      deleted: "You tried to delete something that's already been deleted. Forget it and try again?",
      inuse: "You tried to delete something that's since been used elsewhere. Restore it and try again?",
      entity: `There is a problem with your changes which needs to be fixed before you can save: ${error.message}. Click 'OK' to see the offending item.`,
      changeset: "The changeset in which you're saving changes is no longer valid. Start a new one and retry?",
      bug: 'An unexpected error occurred, probably due to a bug in Potlatch 4. Do you want to retry?',
      server: 'A server error occurred. Do you want to retry?'
    };
    if (error.kind === 'entity') {
      if ((await ask('Error', questions.entity, ['OK'])).answer) this.host.select(error.entity!);
      return false;
    }
    return (await ask('Error', questions[error.kind] + said, ['No', 'Yes'])).answer === 'Yes';
  }

  /** The Advanced tab's grid of changeset tags (Potlatch 3 SaveDialog.advancedTagGrid). */
  private tagGrid(root: HTMLElement, tags: { k: string; v: string }[]): void {
    let selected = -1;
    const rows = tags.map((t, i) => {
      const fixed = FIXED.has(t.k);
      const key = element('input', 'tv-key');
      key.value = t.k;
      const value = element('input', 'tv-value');
      value.value = t.v;
      key.readOnly = fixed;
      value.readOnly = fixed;
      key.onchange = () => {
        if (FIXED.has(key.value)) key.value = t.k;
        else t.k = key.value;
      };
      value.onchange = () => { t.v = value.value; };
      const row = element('tr', '', element('td', '', key), element('td', '', value));
      row.addEventListener('focusin', () => {
        selected = fixed ? -1 : i;
        remove.classList.toggle('disabled', selected < 0);
      });
      return row;
    });
    const remove = link('Delete', () => {
      tags.splice(selected, 1);
      this.tagGrid(root, tags);
    });
    remove.classList.add('disabled');
    const add = link('Add', () => {
      tags.push({ k: '(new key)', v: '(new value)' });
      this.tagGrid(root, tags);
      const keys = root.querySelectorAll<HTMLInputElement>('input.tv-key');
      keys[keys.length - 1].focus();
      keys[keys.length - 1].select();
    });
    const head = element('tr', '', element('th', '', 'Key'), element('th', '', 'Value'));
    root.replaceChildren(element('div', '', 'Changeset tags:'), element('table', 'tv-tags sd-tags', element('thead', '', head), element('tbody', '', ...rows)), element('div', 'tv-links', remove, add));
  }
}

/**
 * Ask a question in a dialog with these buttons, the last one the default, and optionally a "Remember my answer" box;
 * the answer is null when the dialog is closed without one.
 */
export function ask(title: string, message: string, buttons: string[], remember = false): Promise<{ answer: string | null; remember: boolean }> {
  const box = element('input', '');
  box.type = 'checkbox';
  const controls = buttons.map(label => element('button', '', label));
  const dialog = openDialog(title, element('p', 'sd-question', message), ...(remember ? [element('label', 'sd-remember', box, ' Remember my answer')] : []),
    element('div', 'tv-buttons', element('span', 'tv-spacer'), ...controls));
  controls[controls.length - 1].focus();
  return new Promise(resolve => {
    let answer: string | null = null;
    controls.forEach((c, i) => { c.onclick = () => { answer = buttons[i]; dialog.close(); }; });
    dialog.addEventListener('close', () => resolve({ answer, remember: box.checked }));
  });
}

/** Read a stored setting. */
function load(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** Store a setting. */
function store(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage may be unavailable; the setting then lasts until the page is closed.
  }
}
