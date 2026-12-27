import { afterEach, describe, expect, it, vi } from 'vitest';
import { SERVERS } from '../src/osm/api';
import { login, logout, storedToken } from '../src/osm/auth';

/** Site storage that the browser blocks, as it throws then. */
(globalThis as unknown as { localStorage: unknown }).localStorage = {
  getItem: () => { throw new DOMException('The operation is insecure.', 'SecurityError'); },
  removeItem: () => { throw new DOMException('The operation is insecure.', 'SecurityError'); }
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Stored login', () => {
  it('reads no token and forgets none, without failing, when site storage is blocked', () => {
    expect(storedToken(SERVERS[0])).toBeNull();
    expect(() => logout(SERVERS[0])).not.toThrow();
  });
});

describe('Login (OAuth2 with PKCE)', () => {
  const server = { ...SERVERS[0], clientId: 'test-client' };
  const never = new Promise<void>(() => {});
  /** Start a login, and answer it as land.html does with what `reply` makes of its state. */
  const answer = async (reply: (state: string) => object[], popup = { closed: false, close: vi.fn(), location: { href: '' } }) => {
    vi.stubGlobal('location', { href: 'https://example.org/' });
    vi.stubGlobal('window', { open: () => popup });
    const result = login(server, never);
    result.catch(() => {});
    await vi.waitFor(() => expect(popup.location.href).not.toBe(''));
    const channel = new BroadcastChannel('potlatch4-login');
    for (const message of reply(new URL(popup.location.href).searchParams.get('state')!)) channel.postMessage(message);
    await result.catch(() => {});
    channel.close();
    return { result, popup };
  };

  it('fails in a build without a client ID', async () => {
    await expect(login({ ...server, clientId: '' }, never)).rejects.toThrow('Login is not set up for OpenStreetMap in this build.');
  });

  it('ignores the answer to another login, and reports the error in its own', async () => {
    const { result, popup } = await answer(state => [{ state: 'other', error: 'other' }, { state, error: 'access_denied' }]);
    await expect(result).rejects.toThrow('access_denied');
    expect(popup.close).toHaveBeenCalled();
  });

  it('reports an answer with neither a code nor an error, and leaves a closed window', async () => {
    const { result, popup } = await answer(state => [{ state }], { closed: true, close: vi.fn(), location: { href: '' } });
    await expect(result).rejects.toThrow('Login failed.');
    expect(popup.close).not.toHaveBeenCalled();
  });

  it('reports why the server gives no token for the code', async () => {
    vi.stubGlobal('fetch', async () => new Response('invalid_grant', { status: 400 }));
    const { result } = await answer(state => [{ state, code: 'c0de' }]);
    await expect(result).rejects.toThrow('Login failed: invalid_grant');
  });
});
