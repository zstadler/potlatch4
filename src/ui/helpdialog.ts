import help from './help.html?raw';
import { element, link, openDialog } from './tagviewer';

/** Show what Potlatch 4 can do, with links to the sections (Potlatch 3 HelpDialog, which shows a web page). */
export function showHelp(): void {
  const body = element('div', 'hp-body');
  body.innerHTML = help;
  body.tabIndex = 0;
  const links = [...body.querySelectorAll('h2')].map(h => link(h.textContent, () => h.scrollIntoView()));
  openDialog('Potlatch 4 help', element('div', 'hp-links', ...links), body).classList.add('hp-dialog');
  body.focus();
}
