/**
 * Answer the page's OSM API requests from recorded responses in test/fixtures, so that browser tests need no
 * network. Map calls get the recording for the area they ask for, the imagery index comes from a short copy, and
 * everything else outside localhost fails.
 */
import { readFileSync } from 'node:fs';

const fixture = name => readFileSync(new URL(`../test/fixtures/${name}.json`, import.meta.url), 'utf8');
const ENTITIES = {
  'relation/9351124/full.json': 'deadsea-relation-9351124',
  'node/802929214.json': 'node-802929214',
  'way/1078556618/full.json': 'way-1078556618'
};

/**
 * Serve recorded OSM API data to `page`, and return the list of API paths it requested. `handle` may answer a request
 * first, by returning a response for puppeteer's `request.respond`, or a promise of one, or 'abort' to fail as
 * when a server cannot be reached.
 */
export async function mockApi(page, handle = () => undefined) {
  const requests = [];
  await page.setRequestInterception(true);
  page.on('request', async request => {
    const url = new URL(request.url());
    if (url.hostname === 'localhost' || !url.protocol.startsWith('http')) return request.continue();
    const answer = await handle(request, url);
    if (answer === 'abort') return request.abort();
    if (answer) return request.respond(answer);
    if (url.hostname === 'osmlab.github.io') {
      return request.respond({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: fixture('imagery-index') });
    }
    const path = url.pathname.replace(/^\/api\/0\.6\//, '');
    requests.push(path + url.search);
    let name = ENTITIES[path];
    if (path === 'map.json') {
      const [, south] = url.searchParams.get('bbox').split(',').map(Number);
      name = south < 31.7 ? 'deadsea-map' : 'jerusalem';
    }
    if (!name) return request.respond({ status: 404, contentType: 'text/plain', headers: { 'Access-Control-Allow-Origin': '*' }, body: 'Not recorded' });
    request.respond({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: fixture(name) });
  });
  return requests;
}
