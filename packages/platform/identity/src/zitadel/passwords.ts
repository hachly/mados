// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createLocalJWKSet, decodeJwt, jwtVerify, type JSONWebKeySet } from 'jose';
import { Secret, TOTP } from 'otpauth';
import { SignInRefusal, issuedTo, type PasswordService } from '../provider.ts';
import { ZitadelError, instanceHost, type ZitadelClient } from './client.ts';
import { idempotent, type Instances } from './instances.ts';
import { isEmailShaped } from '@mados/shared';

export const LOCKOUT_MS = 5 * 60_000;
const SESSION_SECONDS = 300;
const HOLD_MS = 60_000;

export interface HostPlace {
  accountId: string;
  kind: 'app' | 'portal';
}

export type OutsideRead = (url: string) => Promise<{ status: number; json: unknown }>;

function seal(key: Buffer, handle: string): string {
  return createHmac('sha256', key).update(handle).digest('base64url');
}

function sameSeal(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export interface SocialClient {
  clientId: string;
  clientSecret: string;
}

export interface SocialClients {
  google?: SocialClient | null | undefined;
  microsoft?: SocialClient | null | undefined;
}

export interface ZitadelPasswordOptions {
  zitadel: ZitadelClient;
  instances: Instances;
  place(host: string): Promise<HostPlace | null>;
  outside?: OutsideRead;
  floorMs?: number;
  now?: () => number;
  sealKey?: Buffer;
  social?: { hosts: readonly string[]; clients: SocialClients; failed?: (error: unknown) => void };
  lock?: <T>(key: string, fn: () => Promise<T>) => Promise<T>;
}

export interface ZitadelSignIn extends PasswordService {
  refuse(host: string): Promise<void>;
  authRequest(host: string, id: string): Promise<{ clientId: string } | null>;
  finishSignIn(host: string, id: string, email: string): Promise<{ callbackUrl: string } | null>;
  socialProviders(host: string): Promise<('google' | 'microsoft' | 'apple')[]>;
  startExternal(host: string, provider: string, urls: { success: string; failure: string }): Promise<{ url: string } | null>;
  startPasskey(host: string, email: string): Promise<{ passkeyId: string; options: unknown } | null>;
  startPasskeyCheck(host: string, email: string): Promise<{ session: string; options: unknown } | null>;
}

interface Held {
  sessionId: string;
  sessionToken: string;
  userId: string;
  until: number;
}

interface ZitadelUser {
  userId: string;
  state?: string;
  details?: { resourceOwner?: string; changeDate?: string };
  human?: { email?: { email?: string } };
}

const SOCIAL = new Set(['google', 'microsoft', 'apple']);
const GOOGLE_ISSUER = 'https://accounts.google.com';
const GOOGLE_ISSUERS = [GOOGLE_ISSUER, 'accounts.google.com'];
const normalEmail = (email: string) => email.trim().toLowerCase();

async function unlessGone(call: Promise<unknown>): Promise<void> {
  try {
    await call;
  } catch (error) {
    if (!(error instanceof ZitadelError && error.refused && (error.notFound || /NotExist|not exist|NotReady|not ready/i.test(error.message)))) throw error;
  }
}

export function personId(org: string, email: string): string {
  return `u${createHash('sha256').update(`${org}\n${normalEmail(email)}`).digest('hex').slice(0, 40)}`;
}

function zitadelCore(options: { zitadel: ZitadelClient; floorMs?: number; now?: () => number }) {
  const { zitadel } = options;
  const now = options.now ?? Date.now;
  const floorMs = options.floorMs ?? 350;
  const held = new Map<string, Held>();
  const heldKey = (org: string, email: string) => `${org}\n${normalEmail(email)}`;

  async function atLeast<T>(started: number, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } finally {
      const left = started + floorMs - now();
      if (left > 0) await new Promise((resolve) => setTimeout(resolve, left));
    }
  }

  async function person(at: string, org: string, email: string): Promise<ZitadelUser | null> {
    try {
      const found = await zitadel.call<{ user: ZitadelUser }>(at, 'GET', `/v2/users/${personId(org, email)}`);
      if (found.user.details?.resourceOwner === undefined || found.user.details.resourceOwner === org) return found.user;
    } catch (error) {
      if (!(error instanceof ZitadelError && error.notFound)) throw error;
    }
    const listed = await zitadel.call<{ result?: ZitadelUser[] }>(at, 'POST', '/v2/users', {
      queries: [{ emailQuery: { emailAddress: normalEmail(email) } }, { organizationIdQuery: { organizationId: org } }],
    });
    const exact = (listed.result ?? []).filter((u) => normalEmail(u.human?.email?.email ?? '') === normalEmail(email));
    return exact.length === 1 ? (exact[0] ?? null) : null;
  }

  async function unlockIfDue(at: string, userId: string): Promise<'unlocked' | 'locked' | 'inactive'> {
    const found = await zitadel.call<{ user: ZitadelUser }>(at, 'GET', `/v2/users/${userId}`);
    if (found.user.state !== 'USER_STATE_LOCKED') return found.user.state === 'USER_STATE_ACTIVE' ? 'unlocked' : 'inactive';
    const lockedAt = Date.parse(found.user.details?.changeDate ?? '');
    if (Number.isFinite(lockedAt) && now() - lockedAt < LOCKOUT_MS) return 'locked';
    await idempotent(zitadel.call(at, 'POST', `/v2/users/${userId}/unlock`, {}));
    return 'unlocked';
  }

  const notActive = (error: unknown) => error instanceof ZitadelError && /NotActive|locked/i.test(error.message);

  async function session(at: string, userId: string, checks: Record<string, unknown>, extra: Record<string, unknown> = {}): Promise<{ sessionId: string; sessionToken: string; challenges?: Record<string, unknown> } | 'locked' | 'missing' | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await zitadel.call(at, 'POST', '/v2/sessions', { checks: { user: { userId }, ...checks }, lifetime: `${SESSION_SECONDS}s`, ...extra });
      } catch (error) {
        if (!(error instanceof ZitadelError && error.refused)) throw error;
        if (error.status === 404) return 'missing';
        if (!notActive(error) || attempt > 0) return null;
        const state = await unlockIfDue(at, userId);
        if (state === 'locked') return 'locked';
        if (state === 'inactive') return null;
      }
    }
    return null;
  }

  async function drop(at: string, sessionId: string, sessionToken: string): Promise<void> {
    try {
      await zitadel.call(at, 'DELETE', `/v2/sessions/${sessionId}`, { sessionToken });
    } catch (error) {
      if (!(error instanceof ZitadelError && error.refused)) throw error;
    }
  }

  async function hold(org: string, email: string, at: string, value: Omit<Held, 'until'>): Promise<void> {
    const key = heldKey(org, email);
    const old = held.get(key);
    held.set(key, { ...value, until: now() + HOLD_MS });
    if (old && old.sessionId !== value.sessionId) await drop(at, old.sessionId, old.sessionToken);
    for (const [k, v] of held) if (v.until <= now()) held.delete(k);
  }

  const fresh = (org: string, email: string): Held | null => {
    const found = held.get(heldKey(org, email));
    return found && found.until > now() ? found : null;
  };

  const release = (org: string, email: string): void => {
    held.delete(heldKey(org, email));
  };

  async function finish(at: string, org: string, id: string, email: string): Promise<{ callbackUrl: string } | null> {
    const ongoing = fresh(org, email);
    if (ongoing === null) return null;
    try {
      const done = await zitadel.call<{ callbackUrl?: string }>(at, 'POST', `/v2/oidc/auth_requests/${encodeURIComponent(id)}`, { session: { sessionId: ongoing.sessionId, sessionToken: ongoing.sessionToken } });
      release(org, email);
      return typeof done.callbackUrl === 'string' ? { callbackUrl: done.callbackUrl } : null;
    } catch (error) {
      if (error instanceof ZitadelError && error.refused) return null;
      throw error;
    }
  }

  async function waiting(at: string, id: string): Promise<{ clientId: string; redirectUri?: string } | null> {
    try {
      const found = await zitadel.call<{ authRequest?: { clientId?: string; redirectUri?: string } }>(at, 'GET', `/v2/oidc/auth_requests/${encodeURIComponent(id)}`);
      const clientId = found.authRequest?.clientId;
      const redirectUri = found.authRequest?.redirectUri;
      return typeof clientId === 'string' ? { clientId, ...(typeof redirectUri === 'string' ? { redirectUri } : {}) } : null;
    } catch (error) {
      if (error instanceof ZitadelError && error.refused) return null;
      throw error;
    }
  }

  return { now, atLeast, person, unlockIfDue, notActive, session, drop, hold, fresh, finish, waiting };
}

export function zitadelPasswords(options: ZitadelPasswordOptions): ZitadelSignIn {
  const { zitadel, instances } = options;
  const { now, atLeast, person, unlockIfDue, notActive, session, drop, hold, fresh, finish, waiting } = zitadelCore(options);

  async function where(host: string): Promise<{ at: string; org: string; place: HostPlace } | null> {
    const place = await options.place(host);
    if (place === null || place.kind !== 'app') return null;
    await instances.ensure(place.accountId);
    return { at: instanceHost(place.accountId), org: await instances.staffOrg(place.accountId), place };
  }

  const socialHosts = new Set((options.social?.hosts ?? []).map((h) => h.trim().toLowerCase()).filter((h) => h !== ''));
  const kept = new Map<string, Promise<boolean>>();
  const lock = options.lock ?? (<T>(_key: string, fn: () => Promise<T>) => fn());

  function ensureSocial(at: string): Promise<boolean> {
    const clients = options.social?.clients;
    if (clients === undefined) return Promise.resolve(true);
    const known = kept.get(at);
    if (known) return known;
    const work = lock(`zitadel-social:${at}`, async () => {
      const listed = await zitadel.call<{ result?: { id: string; name?: string; type?: string }[] }>(at, 'POST', '/admin/v1/idps/templates/_search', {});
      for (const provider of ['google', 'microsoft'] as const) {
        const wanted = clients[provider];
        if (wanted === undefined) continue;
        const kind = provider === 'microsoft' ? 'azure' : 'google';
        const ours = (listed.result ?? []).filter((t) => (t.type ?? '').toLowerCase().includes(kind));
        const name = wanted === null ? '' : `${provider === 'google' ? 'Google' : 'Microsoft'} ${createHmac('sha256', options.sealKey ?? 'social-sign-in').update(`${wanted.clientId}\n${wanted.clientSecret}`).digest('hex').slice(0, 12)}`;
        const keep = wanted === null ? undefined : (ours.find((t) => t.name === name) ?? ours[0]);
        if (wanted !== null) {
          const providerOptions = { isLinkingAllowed: true, isCreationAllowed: false, isAutoCreation: false, isAutoUpdate: false };
          const body =
            provider === 'google'
              ? { name, clientId: wanted.clientId, clientSecret: wanted.clientSecret, scopes: ['openid', 'email', 'profile'], providerOptions }
              :
                { name, clientId: wanted.clientId, clientSecret: wanted.clientSecret, tenant: { tenantType: 'AZURE_AD_TENANT_TYPE_COMMON' }, emailVerified: false, scopes: ['openid', 'email', 'profile', 'User.Read'], providerOptions };
          if (keep === undefined) await zitadel.call(at, 'POST', `/admin/v1/idps/${kind}`, body);
          else if (keep.name !== name) await zitadel.call(at, 'PUT', `/admin/v1/idps/${kind}/${encodeURIComponent(keep.id)}`, body);
        }
        for (const extra of ours) if (extra !== keep) await unlessGone(zitadel.call(at, 'DELETE', `/admin/v1/idps/templates/${encodeURIComponent(extra.id)}`));
      }
      return true;
    }).catch((error: unknown) => {
      kept.delete(at);
      options.social?.failed?.(error);
      return false;
    });
    kept.set(at, work);
    return work;
  }

  async function socialWhere(host: string): Promise<{ at: string; org: string; place: HostPlace } | null> {
    const w = await where(host);
    if (w !== null && socialHosts.has(host.toLowerCase())) await ensureSocial(w.at);
    return w;
  }

  async function endAllSessions(at: string, userId: string): Promise<void> {
    const listed = await zitadel.call<{ sessions?: { id: string }[] }>(at, 'POST', '/v2/sessions/search', { queries: [{ userIdQuery: { id: userId } }] });
    for (const found of listed.sessions ?? []) {
      try {
        await zitadel.call(at, 'DELETE', `/v2/sessions/${found.id}`, {});
      } catch (error) {
        if (!(error instanceof ZitadelError && error.refused)) throw error;
      }
    }
  }

  function passwordRefusal(error: unknown): never {
    if (error instanceof ZitadelError && error.refused && /password|complexity|MinLength|too short/i.test(`${error.id ?? ''} ${error.message}`)) {
      throw new SignInRefusal(/MinLength|too short|length/i.test(error.message) ? 'The password must be at least 8 characters.' : 'The sign-in service did not accept this password; choose another.');
    }
    throw error;
  }

  async function makePerson(w: { at: string; org: string }, email: string, password: string): Promise<{ subject: string }> {
    const address = normalEmail(email);
    const name = address.split('@')[0] || address;
    const userId = personId(w.org, address);
    try {
      await zitadel.call(w.at, 'POST', '/v2/users/human', {
        userId,
        organization: { orgId: w.org },
        username: address,
        profile: { givenName: name, familyName: name },
        email: { email: address, isVerified: true },
        password: { password, changeRequired: false },
      });
      return { subject: userId };
    } catch (error) {
      if (!(error instanceof ZitadelError && error.alreadyExists)) passwordRefusal(error);
    }
    const existing = await person(w.at, w.org, address);
    if (existing === null) throw new Error(`${address} exists in the sign-in service but could not be read`);
    await zitadel.call(w.at, 'POST', `/v2/users/${existing.userId}/password`, { newPassword: { password, changeRequired: false } }).catch(passwordRefusal);
    return { subject: existing.userId };
  }

  async function required(host: string, email: string): Promise<{ at: string; user: ZitadelUser }> {
    const w = await where(host);
    if (w === null) throw new Error(`the sign-in service serves no host ${host}`);
    const user = await person(w.at, w.org, email);
    if (user === null) throw new Error(`no person ${normalEmail(email)} signs in on ${host}`);
    return { at: w.at, user };
  }

  async function identityProvider(at: string, provider: string): Promise<{ id: string; clientId: string; issuer: string | null } | null> {
    const listed = await zitadel.call<{ result?: { id: string; name?: string; type?: string; config?: Record<string, { clientId?: string; issuer?: string } | undefined> }[] }>(at, 'POST', '/admin/v1/idps/templates/_search', {});
    const all = listed.result ?? [];
    const found = SOCIAL.has(provider) ? all.find((p) => (p.type ?? '').toLowerCase().includes(provider === 'microsoft' ? 'azure' : provider)) : all.find((p) => p.id === provider);
    if (!found) return null;
    const config = Object.values(found.config ?? {}).find((c) => c !== undefined && typeof c === 'object' && 'clientId' in c);
    if (!config?.clientId) return null;
    return { id: found.id, clientId: config.clientId, issuer: config.issuer ?? (provider === 'google' ? GOOGLE_ISSUER : null) };
  }

  async function intent(at: string, provider: string, code: string): Promise<{ idpId: string; claims: Record<string, unknown>; externalId: string; userName: string; linkedUser: string | null } | null> {
    const split = code.indexOf(':');
    if (split < 1) return null;
    const intentId = code.slice(0, split);
    const intentToken = code.slice(split + 1);
    const idp = await identityProvider(at, provider);
    if (idp === null) return null;
    let answer: { idpInformation?: { idpId?: string; userId?: string; userName?: string; oauth?: { idToken?: string }; rawInformation?: Record<string, unknown> }; userId?: string };
    try {
      answer = await zitadel.call(at, 'POST', `/v2/idp_intents/${encodeURIComponent(intentId)}`, { idpIntentToken: intentToken });
    } catch (error) {
      if (error instanceof ZitadelError && error.refused) return null;
      throw error;
    }
    const info = answer.idpInformation;
    if (!info || info.idpId !== idp.id || typeof info.userId !== 'string' || info.userId === '') return null;
    const idToken = info.oauth?.idToken;
    if (provider === 'microsoft' && (typeof idToken !== 'string' || idToken === '')) {
      const raw = info.rawInformation ?? {};
      const text = (key: string) => (typeof raw[key] === 'string' && raw[key].trim() !== '' ? raw[key].trim() : undefined);
      const email = text('mail') ?? text('userPrincipalName');
      const claims: Record<string, unknown> = {
        ...(email !== undefined && !email.includes('#') && isEmailShaped(email) ? { email } : {}),
        ...(text('displayName') === undefined ? {} : { name: text('displayName') }),
        ...(text('givenName') === undefined ? {} : { given_name: text('givenName') }),
        ...(text('surname') === undefined ? {} : { family_name: text('surname') }),
      };
      return { idpId: idp.id, claims, externalId: info.userId, userName: info.userName ?? '', linkedUser: answer.userId ?? null };
    }
    if (typeof idToken !== 'string') return null;
    let claims: Record<string, unknown>;
    if (idp.issuer !== null && options.outside) {
      try {
        const discovery = (await options.outside(`${idp.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`)).json as { jwks_uri?: unknown };
        if (typeof discovery.jwks_uri !== 'string') return null;
        const keys = (await options.outside(discovery.jwks_uri)).json as JSONWebKeySet;
        const issuer = idp.issuer.replace(/\/+$/, '');
        ({ payload: claims } = await jwtVerify(idToken, createLocalJWKSet(keys), { issuer: issuer === GOOGLE_ISSUER ? GOOGLE_ISSUERS : issuer, audience: idp.clientId, clockTolerance: 30 }));
      } catch {
        return null;
      }
    } else {
      claims = decodeJwt(idToken);
      const exp = typeof claims['exp'] === 'number' ? claims['exp'] : 0;
      if (exp * 1000 + 30_000 < now()) return null;
    }
    if (!issuedTo(claims, idp.clientId)) return null;
    return { idpId: idp.id, claims, externalId: info.userId, userName: info.userName ?? '', linkedUser: answer.userId ?? null };
  }

  const service: ZitadelSignIn = {
    async checkPassword(host, email, password) {
      return atLeast(now(), async () => {
        const w = await where(host);
        if (w === null) return false;
        let userId = personId(w.org, email);
        let made = await session(w.at, userId, { password: { password } });
        if (made === 'missing') {
          const user = await person(w.at, w.org, email);
          if (user === null) return false;
          userId = user.userId;
          made = await session(w.at, userId, { password: { password } });
        }
        if (typeof made !== 'object' || made === null) return false;
        await hold(w.org, email, w.at, { sessionId: made.sessionId, sessionToken: made.sessionToken, userId });
        return true;
      });
    },

    refuse() {
      return atLeast(now(), () => Promise.resolve());
    },

    async addPerson(host, email, password) {
      const w = await where(host);
      if (w === null) throw new Error(`the sign-in service serves no host ${host}`);
      return makePerson(w, email, password);
    },

    async endSessions(host, email) {
      const w = await where(host);
      if (w === null) return;
      const user = await person(w.at, w.org, email);
      if (user === null) return;
      await endAllSessions(w.at, user.userId);
    },

    async setActive(host, email, active) {
      const w = await where(host);
      if (w === null) return;
      const user = await person(w.at, w.org, email);
      if (user === null) return;
      try {
        await idempotent(zitadel.call(w.at, 'POST', `/v2/users/${user.userId}/${active ? 'reactivate' : 'deactivate'}`, {}));
      } catch (error) {
        if (!(error instanceof ZitadelError && error.refused && /already|NotInactive|not inactive|NotActive/i.test(`${error.id ?? ''} ${error.message}`))) throw error;
      }
    },

    async setName(host, email, name) {
      const w = await where(host);
      if (w === null) return;
      const user = await person(w.at, w.org, email);
      if (user === null) return;
      const given = name.firstName || name.lastName;
      const family = name.lastName || name.firstName;
      await idempotent(zitadel.call(w.at, 'PUT', `/v2/users/human/${user.userId}`, { profile: { givenName: given, familyName: family, displayName: name.displayName || `${given} ${family}` } }));
    },

    async addPersonOf(accountId, email, password) {
      await instances.ensure(accountId);
      return makePerson({ at: instanceHost(accountId), org: await instances.staffOrg(accountId) }, email, password);
    },

    async addAuthenticator(host, email) {
      const { at, user } = await required(host, email);
      try {
        await zitadel.call(at, 'DELETE', `/v2/users/${user.userId}/totp`);
      } catch (error) {
        if (!(error instanceof ZitadelError && error.refused)) throw error;
      }
      const { secret } = await zitadel.call<{ secret: string }>(at, 'POST', `/v2/users/${user.userId}/totp`, {});
      const code = new TOTP({ secret: Secret.fromBase32(secret), algorithm: 'SHA1', digits: 6, period: 30 }).generate({ timestamp: now() - 30_000 });
      await zitadel.call(at, 'POST', `/v2/users/${user.userId}/totp/verify`, { code });
      return { secret };
    },

    async addRecoveryCodes(host, email) {
      const { at, user } = await required(host, email);
      try {
        await zitadel.call(at, 'DELETE', `/v2/users/${user.userId}/recovery_codes`);
      } catch (error) {
        if (!(error instanceof ZitadelError && error.refused)) throw error;
      }
      const made = await zitadel.call<{ recoveryCodes?: string[] }>(at, 'POST', `/v2/users/${user.userId}/recovery_codes`, { count: 8 });
      return { codes: made.recoveryCodes ?? [] };
    },

    async removeAuthenticator(host, email) {
      const { at, user } = await required(host, email);
      await unlessGone(zitadel.call(at, 'DELETE', `/v2/users/${user.userId}/totp`));
    },

    async removeRecoveryCodes(host, email) {
      const { at, user } = await required(host, email);
      await unlessGone(zitadel.call(at, 'DELETE', `/v2/users/${user.userId}/recovery_codes`));
    },

    async removePasskeys(host, email, which) {
      const { at, user } = await required(host, email);
      const ids =
        'passkeyId' in which
          ? [which.passkeyId]
          : ((await zitadel.call<{ result?: { id?: string }[] }>(at, 'POST', `/v2/users/${user.userId}/passkeys/_search`, {})).result ?? [])
              .map((p) => p.id ?? '')
              .filter((id) => id !== '' && !which.keep.includes(id));
      for (const id of ids) await unlessGone(zitadel.call(at, 'DELETE', `/v2/users/${user.userId}/passkeys/${encodeURIComponent(id)}`));
    },

    async checkSecondFactor(host, email, code) {
      const w = await where(host);
      if (w === null) return 'wrong';
      const value = code.trim();
      const check = /^\d{6}$/.test(value) ? { totp: { code: value } } : { recoveryCode: { code: value.toLowerCase() } };
      const ongoing = fresh(w.org, email);
      if (ongoing) {
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const patched = await zitadel.call<{ sessionToken: string }>(w.at, 'PATCH', `/v2/sessions/${ongoing.sessionId}`, { sessionToken: ongoing.sessionToken, checks: check });
            await hold(w.org, email, w.at, { sessionId: ongoing.sessionId, sessionToken: patched.sessionToken, userId: ongoing.userId });
            return 'passed';
          } catch (error) {
            if (!(error instanceof ZitadelError && error.refused)) throw error;
            if (!notActive(error) || attempt > 0) return 'wrong';
            const state = await unlockIfDue(w.at, ongoing.userId);
            if (state !== 'unlocked') return state === 'locked' ? 'paused' : 'wrong';
          }
        }
        return 'wrong';
      }
      const user = await person(w.at, w.org, email);
      if (user === null) return 'wrong';
      const made = await session(w.at, user.userId, check);
      if (made === 'locked') return 'paused';
      if (typeof made !== 'object' || made === null) return 'wrong';
      await drop(w.at, made.sessionId, made.sessionToken);
      return 'passed';
    },

    async addIdentityProvider(host, provider) {
      const w = await where(host);
      if (w === null) throw new Error(`the sign-in service serves no host ${host}`);
      if (!options.outside) throw new SignInRefusal('company sign-in is not set up on this server');
      const issuer = provider.issuer.trim().replace(/\/+$/, '');
      let doc: Record<string, unknown>;
      try {
        const answer = await options.outside(`${issuer}/.well-known/openid-configuration`);
        if (answer.status !== 200) throw new SignInRefusal(`its discovery document answered ${answer.status}`);
        doc = (answer.json ?? {}) as Record<string, unknown>;
      } catch (error) {
        if (error instanceof SignInRefusal) throw error;
        throw new SignInRefusal(`its discovery document could not be read (${error instanceof Error ? error.message : String(error)})`);
      }
      if (typeof doc['issuer'] !== 'string' || doc['issuer'].replace(/\/+$/, '') !== issuer) throw new SignInRefusal(`its discovery document names another issuer (${String(doc['issuer'])})`);
      if (typeof doc['authorization_endpoint'] !== 'string' || typeof doc['token_endpoint'] !== 'string' || typeof doc['jwks_uri'] !== 'string') {
        throw new SignInRefusal('its discovery document lacks the authorization, token or keys endpoint');
      }
      const made = await zitadel.call<{ id: string }>(w.at, 'POST', '/admin/v1/idps/generic_oidc', {
        name: `Company sign-in ${createHash('sha256').update(`${issuer} ${provider.clientId}`).digest('hex').slice(0, 8)}`,
        issuer,
        clientId: provider.clientId,
        clientSecret: provider.clientSecret,
        scopes: ['openid', 'profile', 'email'],
        isIdTokenMapping: true,
        providerOptions: { isLinkingAllowed: true, isCreationAllowed: false, isAutoCreation: false, isAutoUpdate: false },
      });
      return { id: made.id };
    },

    async socialProviders(host) {
      const w = await where(host);
      if (w === null) return [];
      if (socialHosts.has(host.toLowerCase()) && !(await ensureSocial(w.at))) return [];
      const listed = await zitadel.call<{ result?: { type?: string }[] }>(w.at, 'POST', '/admin/v1/idps/templates/_search', {});
      const types = (listed.result ?? []).map((p) => (p.type ?? '').toLowerCase());
      return (['google', 'microsoft', 'apple'] as const).filter((name) => types.some((type) => type.includes(name === 'microsoft' ? 'azure' : name)));
    },

    async startExternal(host, provider, urls) {
      const w = await socialWhere(host);
      if (w === null) return null;
      const idp = await identityProvider(w.at, provider);
      if (idp === null) return null;
      const started = await zitadel.call<{ authUrl?: string }>(host, 'POST', '/v2/idp_intents', { idpId: idp.id, urls: { successUrl: urls.success, failureUrl: urls.failure } }, { publicHost: host });
      return typeof started.authUrl === 'string' ? { url: started.authUrl } : null;
    },

    async signInExternally(host, provider, code) {
      const w = await where(host);
      if (w === null) return null;
      const found = await intent(w.at, provider, code);
      if (found === null) return null;
      if (SOCIAL.has(provider)) {
        if (found.linkedUser === null) return null;
        try {
          const user = (await zitadel.call<{ user: ZitadelUser }>(w.at, 'GET', `/v2/users/${found.linkedUser}`)).user;
          if (user.details?.resourceOwner !== w.org) return null;
          const email = user.human?.email?.email;
          if (typeof email !== 'string') return null;
          const made = await session(w.at, user.userId, { idpIntent: { idpIntentId: code.slice(0, code.indexOf(':')), idpIntentToken: code.slice(code.indexOf(':') + 1) } });
          if (typeof made === 'object' && made !== null) await hold(w.org, email, w.at, { sessionId: made.sessionId, sessionToken: made.sessionToken, userId: user.userId });
          return { email: normalEmail(email) };
        } catch (error) {
          if (error instanceof ZitadelError && error.refused) return null;
          throw error;
        }
      }
      const email = found.claims['email'];
      if (typeof email !== 'string' || found.claims['email_verified'] === false) return null;
      const user = await person(w.at, w.org, email);
      if (user !== null) {
        await idempotent(zitadel.call(w.at, 'POST', `/v2/users/${user.userId}/links`, { idpLink: { idpId: found.idpId, userId: found.externalId, userName: found.userName || normalEmail(email) } }));
        const made = await session(w.at, user.userId, { idpIntent: { idpIntentId: code.slice(0, code.indexOf(':')), idpIntentToken: code.slice(code.indexOf(':') + 1) } });
        if (typeof made === 'object' && made !== null) await hold(w.org, email, w.at, { sessionId: made.sessionId, sessionToken: made.sessionToken, userId: user.userId });
      }
      return { email: normalEmail(email) };
    },

    async identifyExternally(host, provider, code) {
      const w = await socialWhere(host);
      if (w === null) return null;
      const found = await intent(w.at, provider, code);
      if (found === null) return null;
      const email = found.claims['email'];
      if (typeof email !== 'string' || email.trim() === '') return null;
      const given = [found.claims['given_name'], found.claims['family_name']].filter((part): part is string => typeof part === 'string' && part.trim() !== '').join(' ');
      const name = typeof found.claims['name'] === 'string' && found.claims['name'].trim() !== '' ? found.claims['name'].trim() : given === '' ? null : given;
      return { email: normalEmail(email), name, verified: provider !== 'microsoft' && found.claims['email_verified'] === true };
    },

    async linkExternal(host, email, provider, code) {
      const w = await where(host);
      if (w === null) return false;
      const found = await intent(w.at, provider, code);
      if (found === null) return false;
      const user = await person(w.at, w.org, email);
      if (user === null) return false;
      await idempotent(zitadel.call(w.at, 'POST', `/v2/users/${user.userId}/links`, { idpLink: { idpId: found.idpId, userId: found.externalId, userName: found.userName || normalEmail(email) } }));
      return true;
    },

    async startPasskey(host, email) {
      const w = await where(host);
      if (w === null) return null;
      const user = await person(w.at, w.org, email);
      if (user === null) return null;
      const started = await zitadel.call<{ passkeyId: string; publicKeyCredentialCreationOptions: unknown }>(w.at, 'POST', `/v2/users/${user.userId}/passkeys`, { domain: host.replace(/:\d+$/, ''), authenticator: 'PASSKEY_AUTHENTICATOR_UNSPECIFIED' });
      return { passkeyId: started.passkeyId, options: started.publicKeyCredentialCreationOptions };
    },

    async addPasskey(host, email, registration) {
      const w = await where(host);
      if (w === null) return false;
      const user = await person(w.at, w.org, email);
      if (user === null) return false;
      const given = (registration ?? {}) as { passkeyId?: unknown; credential?: unknown };
      if (typeof given.passkeyId !== 'string' || given.credential === undefined) return false;
      try {
        await zitadel.call(w.at, 'POST', `/v2/users/${user.userId}/passkeys/${encodeURIComponent(given.passkeyId)}`, { publicKeyCredential: given.credential, passkeyName: 'Passkey' });
        return true;
      } catch (error) {
        if (error instanceof ZitadelError && error.refused) return false;
        throw error;
      }
    },

    async startPasskeyCheck(host, email) {
      const w = await where(host);
      if (w === null) return null;
      const user = await person(w.at, w.org, email);
      if (user === null) return null;
      const made = await session(w.at, user.userId, {}, { challenges: { webAuthN: { domain: host.replace(/:\d+$/, ''), userVerificationRequirement: 'USER_VERIFICATION_REQUIREMENT_REQUIRED' } } });
      if (typeof made !== 'object' || made === null) return null;
      const challenge = (made.challenges?.['webAuthN'] as { publicKeyCredentialRequestOptions?: unknown } | undefined)?.publicKeyCredentialRequestOptions;
      const handle = Buffer.from(JSON.stringify([made.sessionId, made.sessionToken, host])).toString('base64url');
      return { session: options.sealKey === undefined ? handle : `${handle}.${seal(options.sealKey, handle)}`, options: challenge };
    },

    async checkPasskey(host, email, assertion) {
      const w = await where(host);
      if (w === null) return false;
      const given = (assertion ?? {}) as { session?: unknown; credential?: unknown };
      if (typeof given.session !== 'string' || given.credential === undefined) return false;
      const [handle = '', sealed] = given.session.split('.');
      if (options.sealKey !== undefined && (sealed === undefined || !sameSeal(seal(options.sealKey, handle), sealed))) return false;
      let sessionId: unknown;
      let sessionToken: unknown;
      let madeFor: unknown;
      try {
        [sessionId, sessionToken, madeFor] = JSON.parse(Buffer.from(handle, 'base64url').toString('utf8')) as unknown[];
      } catch {
        return false;
      }
      if (typeof sessionId !== 'string' || typeof sessionToken !== 'string' || madeFor !== host) return false;
      const user = await person(w.at, w.org, email);
      if (user === null) return false;
      try {
        const current = await zitadel.call<{ session?: { factors?: { user?: { id?: string } } } }>(w.at, 'GET', `/v2/sessions/${encodeURIComponent(sessionId)}`);
        if (current.session?.factors?.user?.id !== user.userId) return false;
        const patched = await zitadel.call<{ sessionToken: string }>(w.at, 'PATCH', `/v2/sessions/${encodeURIComponent(sessionId)}`, { sessionToken, checks: { webAuthN: { credentialAssertionData: given.credential } } });
        await hold(w.org, email, w.at, { sessionId, sessionToken: patched.sessionToken, userId: user.userId });
        return true;
      } catch (error) {
        if (error instanceof ZitadelError && error.refused) return false;
        throw error;
      }
    },

    async authRequest(host, id) {
      const w = await where(host);
      return w === null ? null : waiting(w.at, id);
    },

    async finishSignIn(host, id, email) {
      const w = await where(host);
      return w === null ? null : finish(w.at, w.org, id, email);
    },

    async finishSignInVouched(host, id, email) {
      const w = await where(host);
      if (w === null) return null;
      const user = await person(w.at, w.org, email);
      if (user === null) return null;
      await idempotent(zitadel.call(w.at, 'POST', `/v2/users/${user.userId}/otp_email`, {}));
      const started = await session(w.at, user.userId, {}, { challenges: { otpEmail: { returnCode: {} } } });
      if (typeof started !== 'object' || started === null) return null;
      const code = (started.challenges?.['otpEmail'] as string | undefined) ?? null;
      if (typeof code !== 'string') return null;
      const checked = await zitadel.call<{ sessionToken: string }>(w.at, 'PATCH', `/v2/sessions/${started.sessionId}`, { sessionToken: started.sessionToken, checks: { otpEmail: { code } } });
      await hold(w.org, email, w.at, { sessionId: started.sessionId, sessionToken: checked.sessionToken, userId: user.userId });
      return finish(w.at, w.org, id, email);
    },
  };
  return service;
}

export interface PortalPlace {
  accountId: string;
  portalId: string;
  brandId: string;
}

export interface ZitadelMemberPasswords {
  setPassword(portal: PortalPlace, email: string, password: string): Promise<{ subject: string }>;
  checkPassword(portal: PortalPlace, email: string, password: string): Promise<string | null>;
  endSessions(account: { accountId: string }, subject: string): Promise<void>;
  finishSignIn(portal: PortalPlace, authRequest: string, email: string, proof?: 'link'): Promise<{ callbackUrl: string } | null>;
}

export function zitadelMemberPasswords(options: {
  zitadel: ZitadelClient;
  instances: Instances;
  portalClient(accountId: string, brandId: string, clientId: string): Promise<boolean>;
  floorMs?: number;
  now?: () => number;
}): ZitadelMemberPasswords {
  const { zitadel, instances } = options;
  const { now, atLeast, person, session, hold, finish, waiting } = zitadelCore(options);
  const where = async (place: PortalPlace) => ({ at: instanceHost(place.accountId), org: await instances.portalOrg(place.accountId, place.portalId) });
  return {
    async setPassword(place, email, password) {
      const w = await where(place);
      const address = normalEmail(email);
      const name = address.split('@')[0] || address;
      const userId = personId(w.org, address);
      try {
        await zitadel.call(w.at, 'POST', '/v2/users/human', {
          userId,
          organization: { orgId: w.org },
          username: address,
          profile: { givenName: name, familyName: name },
          email: { email: address, isVerified: true },
          password: { password, changeRequired: false },
        });
        return { subject: userId };
      } catch (error) {
        if (!(error instanceof ZitadelError && error.alreadyExists)) throw error;
      }
      const existing = await person(w.at, w.org, address);
      if (existing === null) throw new Error(`${address} exists in the portal's sign-in but could not be read`);
      await zitadel.call(w.at, 'POST', `/v2/users/${existing.userId}/password`, { newPassword: { password, changeRequired: false } });
      return { subject: existing.userId };
    },
    checkPassword(place, email, password) {
      return atLeast(now(), async () => {
        const w = await where(place);
        let userId = personId(w.org, email);
        let made = await session(w.at, userId, { password: { password } });
        if (made === 'missing') {
          const user = await person(w.at, w.org, email);
          if (user === null) return null;
          userId = user.userId;
          made = await session(w.at, userId, { password: { password } });
        }
        if (typeof made !== 'object' || made === null) return null;
        await hold(w.org, email, w.at, { sessionId: made.sessionId, sessionToken: made.sessionToken, userId });
        return userId;
      });
    },
    async endSessions(place, subject) {
      const at = instanceHost(place.accountId);
      const listed = await zitadel.call<{ sessions?: { id: string }[] }>(at, 'POST', '/v2/sessions/search', { queries: [{ userIdQuery: { id: subject } }] });
      for (const found of listed.sessions ?? []) {
        try {
          await zitadel.call(at, 'DELETE', `/v2/sessions/${found.id}`, {});
        } catch (error) {
          if (!(error instanceof ZitadelError && error.refused)) throw error;
        }
      }
    },
    async finishSignIn(place, id, email, proof) {
      const w = await where(place);
      const request = await waiting(w.at, id);
      if (request === null || !(await options.portalClient(place.accountId, place.brandId, request.clientId))) return null;
      if (proof === 'link') {
        const user = await person(w.at, w.org, email);
        if (user === null) return null;
        await idempotent(zitadel.call(w.at, 'POST', `/v2/users/${user.userId}/otp_email`, {}));
        const started = await session(w.at, user.userId, {}, { challenges: { otpEmail: { returnCode: {} } } });
        if (typeof started !== 'object' || started === null) return null;
        const code = (started.challenges?.['otpEmail'] as string | undefined) ?? null;
        if (typeof code !== 'string') return null;
        const checked = await zitadel.call<{ sessionToken: string }>(w.at, 'PATCH', `/v2/sessions/${started.sessionId}`, { sessionToken: started.sessionToken, checks: { otpEmail: { code } } });
        await hold(w.org, email, w.at, { sessionId: started.sessionId, sessionToken: checked.sessionToken, userId: user.userId });
      }
      return finish(w.at, w.org, id, email);
    },
  };
}
