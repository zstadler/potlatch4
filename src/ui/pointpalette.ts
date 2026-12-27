import type { Feature, MapFeatures } from '../presets/mapfeatures';
import { element } from './tagviewer';

/** Categories show this many rows of points until "Show all" is clicked (Potlatch 3 MINIMISED_ROWS). */
const ROWS = 2;

/**
 * The points of the map features file by category, shown while nothing is selected, to be dragged onto the map
 * (Potlatch 3 DragAndDropPanel).
 */
export class PointPalette {
  readonly element: HTMLElement;
  /** How far the list is scrolled, which a browser forgets while it is not shown. */
  private scroll = 0;

  /** List the points; `drop` gets a feature dropped at a position in the window. */
  constructor(mapFeatures: MapFeatures, drop: (feature: Feature, x: number, y: number) => void) {
    const categories = mapFeatures.categoriesForType('point').map(({ category, features }) => {
      const tiles = element('div', 'pp-tiles', ...features.filter(f => f.isDraggable).map(f => tile(f, drop)));
      const toggle = element('button', 'pp-toggle');
      toggle.type = 'button';
      toggle.onclick = () => {
        tiles.classList.toggle('all');
        update();
      };
      const update = () => {
        const all = tiles.classList.contains('all');
        toggle.textContent = all ? 'Collapse ▾' : 'Show all ▸';
        toggle.hidden = tiles.childElementCount <= ROWS * getComputedStyle(tiles).gridTemplateColumns.split(' ').length;
      };
      new ResizeObserver(update).observe(tiles);
      return element('div', '', element('div', 'pp-category', element('b', '', `${category.name}:`), toggle), tiles);
    });
    this.element = element('div', 'pp-panel', element('p', 'pp-help', 'Add new points by dragging them onto the map'), ...categories);
  }

  /** Keep the scroll position, before the palette is taken out of the page. */
  keepScroll(): void {
    if (this.element.isConnected) this.scroll = this.element.scrollTop;
  }

  /** Show the palette in `root`, scrolled as it was. */
  show(root: HTMLElement): void {
    const { scroll } = this;
    root.append(this.element);
    this.element.scrollTop = scroll;
  }
}

/** A feature's icon and name. While it is dragged, its icon follows the pointer (Potlatch 3 mouseDownHandler). */
function tile(feature: Feature, drop: (feature: Feature, x: number, y: number) => void): HTMLElement {
  const icon = Object.assign(document.createElement('img'), { alt: '', draggable: false, src: feature.dragImage ?? '' });
  const el = element('div', 'pp-tile', icon, element('span', '', feature.name ?? ''));
  el.title = feature.name ?? '';
  el.onpointerdown = down => {
    if (down.button !== 0) return;
    down.preventDefault();
    const dragged = element('div', 'pp-dragged', icon.cloneNode());
    const end = () => {
      dragged.remove();
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', end);
    };
    const move = (e: PointerEvent) => {
      if ((e.buttons & 1) === 0) {
        end();
        return;
      }
      dragged.style.left = `${e.clientX}px`;
      dragged.style.top = `${e.clientY}px`;
      document.body.append(dragged);
    };
    const up = (e: PointerEvent) => {
      end();
      drop(feature, e.clientX, e.clientY);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', end);
  };
  return el;
}
