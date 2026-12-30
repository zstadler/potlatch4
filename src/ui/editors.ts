import type { Entity } from '../osm/model';
import type { Choice, Input } from '../presets/mapfeatures';
import { element, link, MAX_CHARS } from './tagviewer';

/** Set or, with null, remove a tag of the shown object. */
export type SetTag = (key: string, value: string | null) => void;
/** An item of a drop-down list: its content, tooltip and value, null for "Unset". */
export type Item = { content: (Node | string)[]; title: string; value: string | null };

/** The speeds offered for a speed limit (Potlatch 3 SpeedEditor). */
const SPEEDS = ['5 mph', '10 mph', '15 mph', '20 mph', '25 mph', '30 mph', '35 mph', '40 mph', '45 mph', '50 mph', '55 mph', '60 mph', '65 mph', '70 mph', '75 mph',
  '10', '20', '30', '40', '50', '60', '70', '80', '90', '100', '110', '120', '130'];

/** The editor of an input for an object: its name, its control and a help icon with the description (Potlatch 3 SingleTagEditor). */
export function editor(input: Input, entity: Entity, setTag: SetTag): HTMLElement {
  const value = entity.tags[input.key];
  const set = (v: string | null) => setTag(input.key, v);
  const control = input.type === 'checkbox' ? checkbox(input, value, set)
    : input.type === 'choice' ? choice(input, value, set)
    : input.type === 'number' ? number(input, value, set)
    : input.type === 'slider' ? slider(input, value, set)
    : input.type === 'speed' ? speed(input, value, set)
    : freetext(input, value, set);
  const row = element('div', 'ed-row', element('label', 'ed-label', `${input.name}:`), element('div', 'ed-control', control));
  if (input.description) row.append(Object.assign(document.createElement('img'), { src: 'embedded/help.png', className: 'ed-help', title: input.description, alt: '' }));
  return row;
}

/** A text field, prompting with the absence text; a value with several values is flagged (Potlatch 3 FreeTextEditor and PromptingTextInputWarning). */
function freetext(input: Input, value: string | undefined, set: (v: string | null) => void): HTMLElement {
  const field = fieldFor(input);
  field.value = value ?? '';
  field.placeholder = input.attr('absenceText', 'Unset');
  field.maxLength = MAX_CHARS;
  field.spellcheck = false;
  const warning = Object.assign(document.createElement('img'), { src: 'embedded/warning.png', className: 'ed-warning', title: 'The tag contains more than one value - please check', alt: '' });
  const flag = () => {
    const several = field.value.includes(';');
    field.classList.toggle('ed-several', several);
    warning.hidden = !several;
  };
  flag();
  field.oninput = flag;
  field.onchange = () => set(field.value.trim() === '' ? null : field.value.trim());
  field.onkeydown = e => {
    if (e.key === 'Enter') field.blur();
  };
  return element('div', 'ed-text', field, warning);
}

/** A check box for yes/no values, with the absence or invalid text beside it until it is changed (Potlatch 3 CheckboxEditor). */
function checkbox(input: Input, value: string | undefined, set: (v: string | null) => void): HTMLElement {
  const box = fieldFor(input);
  box.type = 'checkbox';
  const v = value?.toLowerCase();
  box.checked = v === 'yes' || v === '1' || v === 'true';
  const valid = v === 'yes' || v === 'no' || v === '1' || v === '0' || v === 'true' || v === 'false';
  const note = value === undefined ? input.attr('absenceText', 'Unset') : valid ? '' : input.attr('invalidText', 'Not yes/no');
  box.onchange = () => set(box.checked ? 'yes' : 'no');
  return element('label', 'ed-check', box, note);
}

/** A drop-down list of the choices, with "Unset" and any other value the tag has (Potlatch 3 ChoiceEditor). */
function choice(input: Input, value: string | undefined, set: (v: string | null) => void): HTMLElement {
  const items: Item[] = input.choices.map(c => ({ content: choiceContent(c.icon, [c.text]), title: c.description, value: c.value }));
  items.push({ content: [element('i', 'ed-unset', 'Unset')], title: 'Field not set', value: null });
  let selected = value === undefined ? items.length - 1 : input.choices.findIndex(c => isChoiceMatch(c, value));
  if (selected < 0) {
    items.push({ content: [element('i', '', 'Unknown'), ` (${value})`], title: 'Unknown value', value: value! });
    selected = items.length - 1;
  }
  return dropdown(input.key, items, selected, 'ed-list', set);
}

/** Whether a choice is selected by a tag value (Potlatch 3 Choice.isTagMatch). */
function isChoiceMatch(c: Choice, value: string): boolean {
  return c.match ? c.match.test(value) : c.value === value;
}

/** A choice's icon, if any, and its text. */
function choiceContent(icon: string | null, text: (Node | string)[]): (Node | string)[] {
  return icon ? [Object.assign(document.createElement('img'), { src: icon, alt: '' }), ...text] : text;
}

/**
 * A number field within the input's limits, with a Clear link, the absence text while unset and a warning, and no
 * editing, for a value it doesn't recognise (Potlatch 3 NumberEditor).
 */
function number(input: Input, value: string | undefined, set: (v: string | null) => void): HTMLElement {
  const min = parseFloat(input.attr('minimum', '0'));
  const max = parseFloat(input.attr('maximum', '100'));
  const parsed = validNumber(value, min, max);
  const field = fieldFor(input);
  field.type = 'number';
  Object.assign(field, { min: String(min), max: String(max), step: input.attr('stepSize', '1') });
  field.value = Number.isNaN(parsed) ? '' : String(parsed);
  const unset = value === undefined || value === '';
  field.disabled = Number.isNaN(parsed) && !unset;
  field.onchange = () => {
    const n = parseFloat(field.value);
    if (field.validity.badInput) field.value = Number.isNaN(parsed) ? '' : String(parsed);
    else set(Number.isNaN(n) ? null : String(Math.min(max, Math.max(min, n))));
  };
  field.onkeydown = e => {
    if (e.key === 'Enter') field.blur();
  };
  const clear = link('Clear', () => set(null));
  clear.classList.toggle('disabled', Number.isNaN(parsed));
  const row = element('div', 'ed-number', field, clear);
  if (unset) row.append(element('span', 'ed-prompt', input.attr('absenceText', 'Unset')));
  else if (field.disabled) row.append(element('span', 'ed-invalid', input.attr('notValidText', '(existing value not recognised)')));
  return row;
}

/** A number within limits, or NaN (Potlatch 3 NumberEditor.getValidatedValue). */
function validNumber(value: string | undefined, min: number, max: number): number {
  if (value === undefined || value === '') return NaN;
  const n = parseFloat(value);
  return Number.isNaN(n) || n < min || n > max ? NaN : n;
}

/**
 * A slider within the input's limits with its labels and, beside it, the value it is at, also while it is dragged; it
 * is at the default value while unset, choosing the default removes the tag, and a value it doesn't recognise stops
 * it and shows beside it (Potlatch 3 SliderEditor).
 */
function slider(input: Input, value: string | undefined, set: (v: string | null) => void): HTMLElement {
  const min = parseFloat(input.attr('minimum', '0'));
  const max = parseFloat(input.attr('maximum', '100'));
  const fallback = parseFloat(input.attr('default', '0'));
  const labels = input.attr('labels', `${min},${max}`).split(',');
  const defaultName = input.attr('defaultName', String(fallback));
  const parsed = value === undefined || value === '' ? fallback : validNumber(value, min, max);
  const range = fieldFor(input);
  range.type = 'range';
  Object.assign(range, { min: String(min), max: String(max), step: input.attr('snapInterval', '1') });
  range.value = String(Number.isNaN(parsed) ? fallback : parsed);
  range.disabled = Number.isNaN(parsed);
  const shown = element('span', 'ed-value');
  const tip = () => {
    const n = Number(range.value);
    shown.textContent = range.disabled ? value! : n === min ? labels[0] : n === max ? labels.at(-1)! : n === fallback ? defaultName : range.value;
  };
  tip();
  range.oninput = tip;
  range.onchange = () => set(Number(range.value) === fallback ? null : range.value);
  return element('div', 'ed-slider', element('div', 'ed-range', range, element('div', 'ed-labels', ...labels.map(l => element('span', '', l)))), shown);
}

/** Speed limit signs to choose from, with "Unset" and any other value the tag has (Potlatch 3 SpeedEditor and RestrictionRenderer). */
function speed(input: Input, value: string | undefined, set: (v: string | null) => void): HTMLElement {
  const values: (string | null)[] = [...SPEEDS.map(s => normalSpeed(s)), null];
  let selected = values.findIndex(v => v === null ? value === undefined : value !== undefined && isSpeedMatch(v, value));
  if (selected < 0) {
    values.push(value!);
    selected = values.length - 1;
  }
  const items: Item[] = values.map(v => {
    const s = v === null ? null : parseSpeed(v);
    const sign = element('span', `ed-sign${v === null ? ' ed-unset' : ''}`, element('b', '', v === null ? '--' : s ? String(s.scalar) : v), element('small', '', s?.unit ?? ''));
    return { content: [sign], title: s ? `${s.scalar} ${s.unit}` : '', value: v };
  });
  return dropdown(input.key, items, selected, 'ed-list ed-signs', set);
}

/** A speed as a number and unit, km/h when none is given (Potlatch 3 SpeedChoice.parseSpeedString). */
function parseSpeed(speed: string): { scalar: number; unit: string } | null {
  const m = /^([0-9.]+)\s*(.*)$/.exec(speed);
  if (!m || Number.isNaN(Number(m[1]))) return null;
  const unit = m[2].replace(/\s/g, '');
  return { scalar: Number(m[1]), unit: unit === '' || unit === 'kph' || unit === 'kmh' ? 'km/h' : unit };
}

/** A speed as it is tagged: km/h without a unit (Potlatch 3 SpeedChoice.value). */
function normalSpeed(speed: string): string {
  const s = parseSpeed(speed)!;
  return `${s.scalar}${s.unit === 'km/h' ? '' : ` ${s.unit}`}`;
}

/** Whether a tag value is a speed (Potlatch 3 SpeedChoice.isTagMatch). */
function isSpeedMatch(speed: string, value: string): boolean {
  if (speed === value) return true;
  const a = parseSpeed(speed);
  const b = parseSpeed(value);
  return !!a && !!b && a.scalar === b.scalar && a.unit === b.unit;
}

/** A field of an input, found again after a redraw by its key. */
function fieldFor(input: Input): HTMLInputElement {
  const field = document.createElement('input');
  field.dataset.key = input.key;
  field.dataset.field = 'editor';
  field.className = 'ed-field';
  return field;
}

/**
 * A button showing the selected item, which opens a list of the items, above the button when there is no room below.
 * The arrow keys move through the list, Enter chooses and Esc or a click elsewhere closes it.
 */
export function dropdown(key: string, items: Item[], selected: number, listClass: string, set: (v: string | null) => void): HTMLElement {
  const button = element('button', 'ed-dropdown', element('span', 'ed-item', ...items[selected].content), element('span', 'ed-arrow', '▾'));
  button.type = 'button';
  button.title = items[selected].title;
  button.dataset.key = key;
  button.dataset.field = 'editor';
  let list: HTMLElement | null = null;
  let current = selected;
  const close = () => {
    list?.remove();
    list = null;
    document.removeEventListener('mousedown', outside, true);
  };
  const outside = (e: MouseEvent) => {
    if (list && !list.contains(e.target as Node) && !button.contains(e.target as Node)) close();
  };
  const choose = (i: number) => {
    close();
    if (items[i].value !== items[selected].value) set(items[i].value);
  };
  const highlight = (i: number) => {
    current = i;
    list?.querySelectorAll('.ed-option').forEach((o, j) => o.classList.toggle('current', j === i));
    list?.children[i].scrollIntoView({ block: 'nearest' });
  };
  const open = () => {
    list = element('div', listClass, ...items.map((item, i) => {
      const option = element('div', 'ed-option', ...item.content.map(n => (typeof n === 'string' ? n : n.cloneNode(true))));
      option.title = item.title;
      option.onclick = () => choose(i);
      return option;
    }));
    list.onmousedown = e => e.preventDefault();
    const box = button.getBoundingClientRect();
    list.style.left = `${box.left}px`;
    list.style.minWidth = `${box.width}px`;
    (button.closest('dialog') ?? document.body).append(list);
    list.style.top = `${box.bottom + list.offsetHeight <= window.innerHeight ? box.bottom : Math.max(0, box.top - list.offsetHeight)}px`;
    highlight(selected);
    document.addEventListener('mousedown', outside, true);
  };
  button.onclick = () => (list ? close() : open());
  button.onkeydown = e => {
    if (e.key === 'Escape' && list) {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!list) open();
      else highlight((current + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length);
    } else if (e.key === 'Enter' && list) {
      e.preventDefault();
      choose(current);
    }
  };
  button.addEventListener('blur', close);
  return button;
}
