import type { Server } from './api';

/** The channel on which land.html passes the login's answer back. */
const CHANNEL = 'potlatch4-login';
/** Reading the user's details and editing the map. */
const SCOPE = 'read_prefs write_api';

/** The stored access token for a server, or null. */
export function storedToken(server: Server): string | null {
  try {
    return localStorage.getItem(`potlatch4.token.${server.id}`);
  } catch {
    return null;
  }
}

/** Forget the access token for a server (Potlatch 3 Connection.deleteAccessToken). */
export function logout(server: Server): void {
  try {
    localStorage.removeItem(`potlatch4.token.${server.id}`);
  } catch {
    // Storage may be unavailable; the token is then only in memory.
  }
}

/**
 * Log in with OAuth2 and PKCE in a popup window, which must open in response to a click or key, and return the access
 * token. The server sends the login to land.html next to this page, which passes the code back on a BroadcastChannel.
 * `cancelled` rejects the login when it resolves.
 */
export function login(server: Server, cancelled: Promise<void>): Promise<string> {
  if (!server.clientId) return Promise.reject(new Error(`Login is not set up for ${server.name} in this build.`));
  const popup = window.open('', 'potlatch4-login', 'width=600,height=650');
  if (!popup) return Promise.reject(new Error('The login window was blocked by the browser.'));
  const channel = new BroadcastChannel(CHANNEL);
  const redirect = new URL('land.html', location.href).href;
  const verifier = randomString(48);
  const state = randomString(16);
  const answer = new Promise<string>((resolve, reject) => {
    channel.onmessage = e => {
      if (e.data?.state !== state) return;
      if (e.data.code) resolve(e.data.code);
      else reject(new Error(e.data.error_description || e.data.error || 'Login failed.'));
    };
    cancelled.then(() => reject(new Error('Login cancelled.')));
  });
  answer.catch(() => {});
  return (async () => {
    try {
      const params = new URLSearchParams({
        response_type: 'code', client_id: server.clientId, redirect_uri: redirect, scope: SCOPE, state,
        code_challenge: await challenge(verifier), code_challenge_method: 'S256'
      });
      popup.location.href = `${server.web}/oauth2/authorize?${params}`;
      const code = await answer;
      const response = await fetch(`${server.web}/oauth2/token`, {
        method: 'POST',
        body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: server.clientId, code_verifier: verifier })
      });
      if (!response.ok) throw new Error(`Login failed: ${await response.text()}`);
      const token: string = (await response.json()).access_token;
      try {
        localStorage.setItem(`potlatch4.token.${server.id}`, token);
      } catch {
        // Storage may be unavailable; the token is then only in memory.
      }
      return token;
    } finally {
      channel.close();
      if (!popup.closed) popup.close();
    }
  })();
}

/** A random URL-safe string from `bytes` random bytes. */
function randomString(bytes: number): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** The S256 code challenge of a PKCE verifier. */
async function challenge(verifier: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
}

/** Base64url without padding. */
function base64url(data: Uint8Array): string {
  return btoa(String.fromCharCode(...data)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
