/**
 * Optional limit on who may sign in to the Claude.ai connector.
 *
 * By default anyone with a working Node-RED login can sign in. Some setups
 * accept more logins than should reach this server (for example, Node-RED
 * behind a shared login provider), so OAUTH_ALLOWED_USERS can name the only
 * Node-RED usernames that may sign in, comma separated, matched exactly.
 *
 * While the list is set, API-token sign-ins are refused, because a token
 * carries no username to check against the list.
 */

/** The user id given to sign-ins made with a Node-RED API token. */
export const API_TOKEN_USER_ID = 'api-token';

/** The allowed usernames, or null when no limit is set. */
export function allowedSignInUsers(): ReadonlySet<string> | null {
  const raw = process.env.OAUTH_ALLOWED_USERS ?? '';
  const users = raw
    .split(',')
    .map(name => name.trim())
    .filter(Boolean);
  return users.length > 0 ? new Set(users) : null;
}

/** Whether a sign-in by this user id may be used, under the current setting. */
export function isSignInAllowed(userId: string): boolean {
  const allowed = allowedSignInUsers();
  if (!allowed) return true;
  if (userId === API_TOKEN_USER_ID) return false;
  return allowed.has(userId);
}
