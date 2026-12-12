/**
 * The optional limit on which Node-RED usernames may sign in.
 */

import { afterEach, describe, expect, it } from 'vitest';

import { API_TOKEN_USER_ID, allowedSignInUsers, isSignInAllowed } from './signin-allowlist.js';

describe('sign-in allowlist', () => {
  const saved = process.env.OAUTH_ALLOWED_USERS;

  afterEach(() => {
    if (saved === undefined) delete process.env.OAUTH_ALLOWED_USERS;
    else process.env.OAUTH_ALLOWED_USERS = saved;
  });

  it('allows everyone, API tokens included, when unset or empty', () => {
    delete process.env.OAUTH_ALLOWED_USERS;
    expect(allowedSignInUsers()).toBeNull();
    expect(isSignInAllowed('anyone')).toBe(true);
    expect(isSignInAllowed(API_TOKEN_USER_ID)).toBe(true);

    process.env.OAUTH_ALLOWED_USERS = ' , ,';
    expect(allowedSignInUsers()).toBeNull();
    expect(isSignInAllowed('anyone')).toBe(true);
  });

  it('allows only the listed usernames, matched exactly', () => {
    process.env.OAUTH_ALLOWED_USERS = ' alice , bob ';
    expect(isSignInAllowed('alice')).toBe(true);
    expect(isSignInAllowed('bob')).toBe(true);
    expect(isSignInAllowed('carol')).toBe(false);
    expect(isSignInAllowed('Alice')).toBe(false);
    expect(isSignInAllowed('')).toBe(false);
  });

  it('refuses API-token sign-ins while the list is set, even if listed', () => {
    process.env.OAUTH_ALLOWED_USERS = `alice,${API_TOKEN_USER_ID}`;
    expect(isSignInAllowed(API_TOKEN_USER_ID)).toBe(false);
  });
});
