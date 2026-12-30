export const API_URL = 'https://api.openstreetmap.org/api/0.6/';

/** An OSM server to load from and save to, with the site that logs users in and this app's client ID there. */
export interface Server {
  id: 'live' | 'dev';
  name: string;
  api: string;
  web: string;
  clientId: string;
}

/** The main OpenStreetMap server and its development server; the client IDs come from the build. */
export const SERVERS: Server[] = [
  { id: 'live', name: 'OpenStreetMap', api: API_URL, web: 'https://www.openstreetmap.org', clientId: import.meta.env.VITE_OSM_CLIENT_ID ?? '' },
  { id: 'dev', name: 'OpenStreetMap dev server', api: 'https://master.apis.dev.openstreetmap.org/api/0.6/', web: 'https://master.apis.dev.openstreetmap.org', clientId: import.meta.env.VITE_OSM_DEV_CLIENT_ID ?? '' }
];

/** An API error, with its HTTP status and the server's message. */
export class ApiError extends Error {
  status: number;

  /** Make an error from a status and message. */
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Send an authorized request to the API, failing with an `ApiError` unless it succeeds, and return the response text. */
export async function apiRequest(server: Server, token: string, method: string, path: string, body?: string): Promise<string> {
  const response = await fetch(`${server.api}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'text/xml' }) },
    body
  });
  const text = await response.text();
  if (!response.ok) throw new ApiError(response.status, text);
  return text;
}

/** Objects asked for at once, which keeps the address under the server's limit of about 8,000 characters. */
const MAX_OBJECTS = 500;

/** Fetch JSON from the API, failing with an `ApiError` unless it succeeds. */
export async function fetchJSON<T>(path: string, apiUrl: string): Promise<T> {
  const response = await fetch(`${apiUrl}${path}`);
  if (!response.ok) throw new ApiError(response.status, `OSM API ${response.status}: ${await response.text()}`);
  return response.json();
}

/** Fetch the current versions of objects of a type, also of deleted ones, which are not `visible`. */
export async function fetchMany<T>(type: 'node' | 'way' | 'relation', ids: number[], apiUrl: string): Promise<T[]> {
  const elements: T[] = [];
  for (let i = 0; i < ids.length; i += MAX_OBJECTS) {
    elements.push(...(await fetchJSON<{ elements: T[] }>(`${type}s.json?${type}s=${ids.slice(i, i + MAX_OBJECTS)}`, apiUrl)).elements);
  }
  return elements;
}

export interface BBox {
  west: number;
  south: number;
  east: number;
  north: number;
}

/** Fetch the OSM data in a bounding box with the API's map call, as JSON. */
export async function fetchMap(bbox: BBox, apiUrl = API_URL): Promise<{ elements: never[] }> {
  const box = [bbox.west, bbox.south, bbox.east, bbox.north].map(v => v.toFixed(7)).join(',');
  const response = await fetch(`${apiUrl}map.json?bbox=${box}`);
  if (!response.ok) throw new Error(`OSM API ${response.status}: ${await response.text()}`);
  return response.json();
}

/** Fetch one entity as JSON: a node alone, or a way or relation with everything it needs to be drawn (`full`). */
export async function fetchEntity(type: 'node' | 'way' | 'relation', id: number, apiUrl = API_URL): Promise<{ elements: never[] }> {
  const response = await fetch(`${apiUrl}${type}/${id}${type === 'node' ? '' : '/full'}.json`);
  if (!response.ok) throw new Error(`OSM API ${response.status}: ${await response.text()}`);
  return response.json();
}
