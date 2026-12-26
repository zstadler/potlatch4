import type { Feature, FeatureType, MapFeatures } from '../presets/mapfeatures';
import { element } from './tagviewer';

/** The open menu and how to close it. */
let open: { menu: HTMLElement; close: () => void } | null = null;

/**
 * Open the feature menu below a button: the categories with features of a type down the left, and the features of
 * the chosen category as tiles with their icon and name. It opens at the current feature's first category with that
 * feature marked. Choosing another feature, Esc, a click elsewhere or on the button again closes it (Potlatch 3
 * CategorySelector).
 */
export function openFeatureMenu(button: HTMLElement, mapFeatures: MapFeatures, type: FeatureType, current: Feature | null, choose: (feature: Feature) => void): void {
  const shownBefore = open?.menu.isConnected;
  open?.close();
  if (shownBefore) return;
  const categories = mapFeatures.categoriesForType(type);
  if (categories.length === 0) return;
  const first = current ? mapFeatures.categories.find(c => current.categories.includes(c.id)) : undefined;
  const tabs = element('div', 'fm-categories');
  const tiles = element('div', 'fm-tiles');
  const menu = element('div', 'fm-menu', tabs, tiles);
  const close = () => {
    open = null;
    menu.remove();
    document.removeEventListener('mousedown', outside, true);
    document.removeEventListener('keydown', escape, true);
  };
  const outside = (e: MouseEvent) => {
    if (!menu.contains(e.target as Node) && !button.contains(e.target as Node)) close();
  };
  const escape = (e: KeyboardEvent) => {
    if (!menu.isConnected) close();
    if (e.key !== 'Escape' || !menu.isConnected) return;
    e.preventDefault();
    e.stopPropagation();
    close();
  };
  const show = (index: number) => {
    tabs.querySelectorAll('button').forEach((b, i) => b.classList.toggle('current', i === index));
    tiles.replaceChildren(...categories[index].features.map(feature => {
      const tile = element('button', 'fm-tile', element('span', 'fm-image'), element('span', 'fm-name', feature.name ?? ''));
      tile.type = 'button';
      if (feature.image) tile.firstElementChild!.append(Object.assign(document.createElement('img'), { src: feature.image, alt: '' }));
      if (feature.description) tile.title = feature.description;
      tile.classList.toggle('current', feature === current);
      tile.onclick = () => {
        close();
        if (feature !== current) choose(feature);
      };
      return tile;
    }));
  };
  categories.forEach(({ category }, i) => {
    const tab = element('button', 'fm-category', category.name);
    tab.type = 'button';
    tab.onclick = () => show(i);
    tabs.append(tab);
  });
  show(Math.max(0, categories.findIndex(c => c.category === first)));
  (button.closest('dialog') ?? document.body).append(menu);
  open = { menu, close };
  const box = button.getBoundingClientRect();
  menu.style.left = `${box.left}px`;
  menu.style.top = `${Math.max(0, Math.min(box.bottom, window.innerHeight - menu.offsetHeight))}px`;
  document.addEventListener('mousedown', outside, true);
  document.addEventListener('keydown', escape, true);
}
