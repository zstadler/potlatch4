export const API_URL = 'https://api.openstreetmap.org/api/0.6/';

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
