import { DragWayNode, DrawWay, Measurement, SelectedMultiple, SelectedParallelWay, SelectedRelation, SelectedWay, SelectedWayNode, type EditController } from '../edit/controller';
import { Node, Way } from '../osm/model';
import { element } from './tagviewer';

/** Where the choice to hide the toolbox is kept, as Potlatch 3 keeps toolbox_visible. */
const STORE = 'potlatch4.toolbox_visible';

/** The floating toolbox with buttons that act on the selection (Potlatch 3 Toolbox). */
export class Toolbox {
  readonly element: HTMLElement;
  private controller: EditController;
  private onToggle: (visible: boolean) => void;
  private right = 5;
  private bottom = 30;
  private buttons: { button: HTMLButtonElement; update: (button: HTMLButtonElement, icon: HTMLImageElement) => boolean }[] = [];

  /**
   * Create the toolbox for `controller`'s selection in the bottom right corner of `map`, hidden if it was closed before.
   * `onToggle` is called when it is shown or hidden.
   */
  constructor(map: HTMLElement, controller: EditController, onToggle: (visible: boolean) => void) {
    this.controller = controller;
    this.onToggle = onToggle;
    const close = element('button', 'tb-close', Object.assign(document.createElement('img'), { src: 'embedded/close_small.png', alt: '' }));
    close.title = 'Close';
    close.onclick = () => this.show(false);
    const bar = element('div', 'tb-bar', close);
    bar.onpointerdown = e => this.drag(e, map);
    const row = element('div', 'tb-row',
      this.button('delete.svg', () => controller.deleteSelection(), b => {
        b.title = deleteTitle(controller);
        return controller.state.selection.length > 0 && !(controller.state instanceof SelectedRelation);
      }),
      this.button('arrow.svg', () => controller.reverseSelection(), (b, icon) => {
        b.title = 'Reverse direction (V)';
        showDirection(icon, controller.state instanceof SelectedWay ? controller.state.selectedWay : null);
        return !(controller.state instanceof DrawWay) && controller.state.selection.some(e => e instanceof Way);
      }),
      this.button('cut.svg', () => controller.splitWay(), b => {
        b.title = 'Split way (X)';
        return controller.state instanceof SelectedWayNode;
      }),
      this.button('merge.svg', () => controller.mergeWays(), (b, icon) => {
        const multiple = controller.state instanceof SelectedMultiple ? controller.state : null;
        const multipolygon = !!multiple?.multipolygonMembers();
        b.title = multipolygon ? 'Make multipolygon (H)' : 'Merge ways (J)';
        icon.src = `embedded/${multipolygon ? 'multipolygon' : 'merge'}.svg`;
        return multipolygon || !!multiple?.hasAdjoiningWays();
      }));
    const more = element('div', 'tb-row',
      this.button('straighten.svg', () => controller.straightenSelection(), b => {
        b.title = 'Straighten way';
        return controller.selectedWays.some(w => !w.isArea());
      }),
      this.button('circle.svg', () => controller.circulariseSelection(), b => {
        b.title = 'Make circular';
        return controller.selectedWays.some(w => w.isArea());
      }),
      this.button('quadrilateralise.svg', () => controller.quadrilateraliseSelection(), b => {
        b.title = 'Make right-angled (Q)';
        return !(controller.state instanceof DragWayNode) && controller.selectedAreas.length > 0;
      }),
      this.button('parallel.svg', () => controller.parallelWay(), b => {
        b.title = 'Create parallel way (P)';
        return controller.state instanceof SelectedWay && !(controller.state instanceof DrawWay);
      }));
    more.hidden = true;
    const expand = element('button', 'tb-expand', 'Show more');
    expand.onclick = () => {
      more.hidden = !more.hidden;
      expand.textContent = more.hidden ? 'Show more' : 'Show less';
      this.place();
    };
    this.element = element('div', 'tb-panel', bar, row, expand, more);
    this.element.hidden = localStorage.getItem(STORE) === 'false';
    map.append(this.element);
    this.update();
  }

  /** Show or hide the toolbox, and remember it. */
  show(visible: boolean): void {
    this.element.hidden = !visible;
    localStorage.setItem(STORE, String(visible));
    this.onToggle(visible);
  }

  /** Enable the buttons that can act on the selection, none while a parallel way follows the mouse or a distance is measured. */
  update(): void {
    for (const { button, update } of this.buttons) button.disabled = !update(button, button.firstElementChild as HTMLImageElement) || this.controller.state instanceof SelectedParallelWay || this.controller.state instanceof Measurement;
  }

  /** A button with an icon; `update` sets its tooltip and icon, and returns whether it is enabled. */
  private button(icon: string, act: () => void, update: (button: HTMLButtonElement, icon: HTMLImageElement) => boolean): HTMLButtonElement {
    const button = element('button', 'tb-button', Object.assign(document.createElement('img'), { src: `embedded/${icon}`, alt: '' }));
    button.onclick = act;
    this.buttons.push({ button, update });
    return button;
  }

  /** Put the toolbox at its place, from the bottom right corner of the map, but inside the map when that is too small. */
  private place(): void {
    const { width, height } = this.element.getBoundingClientRect();
    this.element.style.right = `max(0px, min(${this.right}px, 100% - ${width}px))`;
    this.element.style.bottom = `max(0px, min(${this.bottom}px, 100% - ${height}px))`;
  }

  /** Move the toolbox with its title bar. */
  private drag(down: PointerEvent, map: HTMLElement): void {
    if (down.target !== down.currentTarget) return;
    const bar = down.currentTarget as HTMLElement;
    const box = this.element.getBoundingClientRect();
    const area = map.getBoundingClientRect();
    bar.setPointerCapture(down.pointerId);
    bar.onpointermove = e => {
      this.right = area.right - box.right - (e.clientX - down.clientX);
      this.bottom = area.bottom - box.bottom - (e.clientY - down.clientY);
      this.place();
    };
    bar.onpointerup = () => { bar.onpointermove = null; };
  }
}

/** The delete button's tooltip for the selection (Potlatch 3 Toolbox.deleteToolTipText). */
function deleteTitle(controller: EditController): string {
  const entity = controller.state.selection[0];
  if (entity instanceof Node) return 'Delete Node (Delete)';
  if (entity instanceof Way) return `Delete ${entity.isArea() ? 'Area' : 'Way'} (Shift+Delete)`;
  return 'Delete Item';
}

/** Turn the arrow to the way's direction, or show which way round an area goes (Potlatch 3 Toolbox.updateDirectionArrow). */
function showDirection(icon: HTMLImageElement, way: Way | null): void {
  const area = !!way?.isArea();
  icon.src = `embedded/${!area ? 'arrow' : way!.clockwise ? 'clockwise' : 'anti-clockwise'}.svg`;
  icon.style.transform = way && !area ? `rotate(${way.angle}deg)` : '';
}
