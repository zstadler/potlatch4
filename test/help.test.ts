import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import help from '../src/ui/help.html?raw';

/** Names in the help of the keys that the code compares `event.code` or `event.key` with; the others are the same. */
const NAMES: Record<string, string> = {
  Slash: '/', Comma: ',', Period: '.', Minus: '-', NumpadSubtract: '-', Equal: '=', NumpadAdd: '+', NumpadEnter: 'Enter', Escape: 'Esc', PageUp: 'Page Up', PageDown: 'Page Down'
};
/** The text of a source file. */
const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
/** The first group of all matches. */
const all = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map(m => m[1]);

describe('Help', () => {
  it('has every key that the map uses', () => {
    const code = ['src/edit/controller.ts', 'src/main.ts', 'src/map/mapview.ts'].map(source).join();
    const letters = all(code, /(?:keyCode === |case )(\d+)/g).map(n => String.fromCharCode(Number(n)));
    const others = all(code, /(?:e(?:vent)?\.(?:code|key) === |case )'([A-Z]\w+)'/g).map(k => NAMES[k] ?? k);
    const keys = [...new Set([...letters, ...others])];
    expect(keys.length).toBeGreaterThan(30);
    expect(keys.filter(k => !help.includes(`<kbd>${k}</kbd>`))).toEqual([]);
  });

  it('has every button and setting of the toolbox, the toolbar and the options', () => {
    const page = source('index.html');
    const tools = all(source('src/ui/toolbox.ts'), /this\.button\('(\w+\.svg)'/g).map(icon => `embedded/${icon}`);
    const labels = all(page, /<(?:button|label)[^>]*>(?:<input[^>]*> )?([^<]+)/g).map(t => t.trim()).filter(t => t !== 'Help' && t !== 'Options');
    expect([tools.length, labels.length]).toEqual([8, 15]);
    expect([...tools, ...labels].filter(t => !help.includes(t))).toEqual([]);
  });
});
