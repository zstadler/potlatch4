import { DrawWay, SelectedMultiple, SelectedRelation, SelectedWay, SelectedWayNode, type EditController } from '../edit/controller';
import { Node, Way } from '../osm/model';
import { element } from './tagviewer';

/** Where the choice to hide the toolbox is kept, as Potlatch 3 keeps toolbox_visible. */
const STORE = 'potlatch4.toolbox_visible';

/** The floating toolbox with buttons that act on the selection (Potlatch 3 Toolbox). */
export class Toolbox {
  readonly element: HTMLElement;
  private onToggle: (visible: boolean) => void;
  private buttons: { button: HTMLButtonElement; update: (button: HTMLButtonElement, icon: HTMLImageElement) => boolean }[] = [];

  /**
   * Create the toolbox for `controller`'s selection in the bottom right corner of `map`, hidden if it was closed before.
   * `onToggle` is called when it is shown or hidden.
   */
  constructor(map: HTMLElement, controller: EditController, onToggle: (visible: boolean) => void) {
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
      this.button('merge.svg', () => controller.mergeWays(), b => {
        b.title = 'Merge ways (J)';
        return controller.state instanceof SelectedMultiple && controller.state.hasAdjoiningWays();
      }));
    this.element = element('div', 'tb-panel', bar, row);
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

  /** Enable the buttons that can act on the selection. */
  update(): void {
    for (const { button, update } of this.buttons) button.disabled = !update(button, button.firstElementChild as HTMLImageElement);
  }

  /** A button with an icon; `update` sets its tooltip and icon, and returns whether it is enabled. */
  private button(icon: string, act: () => void, update: (button: HTMLButtonElement, icon: HTMLImageElement) => boolean): HTMLButtonElement {
    const button = element('button', 'tb-button', Object.assign(document.createElement('img'), { src: `embedded/${icon}`, alt: '' }));
    button.onclick = act;
    this.buttons.push({ button, update });
    return button;
  }

  /** Move the toolbox with its title bar. Its place is kept from the bottom right corner of the map, and inside the map when that shrinks. */
  private drag(down: PointerEvent, map: HTMLElement): void {
    if (down.target !== down.currentTarget) return;
    const bar = down.currentTarget as HTMLElement;
    const box = this.element.getBoundingClientRect();
    const area = map.getBoundingClientRect();
    bar.setPointerCapture(down.pointerId);
    bar.onpointermove = e => {
      const right = Math.max(0, area.right - box.right - (e.clientX - down.clientX));
      const bottom = Math.max(0, area.bottom - box.bottom - (e.clientY - down.clientY));
      this.element.style.right = `max(0px, min(${right}px, 100% - ${box.width}px))`;
      this.element.style.bottom = `max(0px, min(${bottom}px, 100% - ${box.height}px))`;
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
