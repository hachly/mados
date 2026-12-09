// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomBytes } from 'node:crypto';
import { addPublicToken } from '@mados/db';
import { SCOPED_PREFIX, lockSignIn } from '@mados/identity';
import { EXAMPLE_ID, Id, changed, dbOf, inputKey, kept, notFound, one, placeOf, readCursor, recordTool, writeCursor, type Place } from '@mados/record-core';
import { EventJobInput, ToolError, defineAttemptLimit, notAGuess, proofSecret, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { isoNow, openBackend, type Deps } from '../deps.ts';
import { AppUser, PageInput } from '../schemas.ts';
import {
  BACKEND_TOKEN,
  MODULE,
  USER_KIND,
  changeUser,
  clientOf,
  insertUser,
  listUsers,
  loadBackend,
  loadUser,
  projectOf,
  userByEmail,
  userStateOf,
  withinLimit,
  type BackendRow,
  type UserRecord,
  type UserState,
} from '../store.ts';
import { refuse } from '../values.ts';
import { APP_DATA } from './rows.ts';
import { isEmailShaped } from '@mados/shared';

export const LINK_TOKEN = 'sites.backend-link';
export const LINK_REQUESTED = 'sites.backend.link.requested';
export const LINK_KIND = 'sites-backend-link';

export const SESSION_TOOLS: readonly string[] = [
  'sites.backend.rows.list',
  'sites.backend.rows.write',
  'sites.backend.functions.invoke',
  'sites.backend.users.me',
  'sites.backend.users.sign-out',
  'sites.backend.users.delete-self',
];

const LINK_LIFETIME: Readonly<Record<'confirm' | 'reset', number>> = { confirm: 24 * 3_600_000, reset: 3_600_000 };
const LINK_TOKEN_LIFETIME = 30 * 86_400_000;
const SESSION_LIFETIME = 30 * 86_400_000;
const SIGN_UPS_PER_HOUR = 20;
const PAUSED = 'Too many attempts: sign-in is paused for a while. Try again later.';
const SIGN_IN_EMAIL = defineAttemptLimit({
  name: 'sites.backend.sign-in.email',
  per: 'place',
  rule: { slowAfter: 5, pauseAfter: 10, pauseMs: 15 * 60_000, quietMs: 365 * 86_400_000 },
  past: 'refuse',
  onPass: 'reset',
  message: PAUSED,
});
const SIGN_IN_ADDRESS = defineAttemptLimit({
  name: 'sites.backend.sign-in.address',
  per: 'place',
  rule: { slowAfter: null, pauseAfter: 50, pauseMs: 15 * 60_000, quietMs: 3_600_000 },
  past: 'refuse',
  onPass: 'give-back',
  message: PAUSED,
});

const LINKS_QUIET = 'Nothing is sent past this limit, and the answer is the same.';
const LINK_ADDRESS = defineAttemptLimit({
  name: 'sites.backend.links.address',
  per: 'place',
  rule: { slowAfter: null, pauseAfter: 5, pauseMs: 3_600_000, quietMs: 3_600_000 },
  past: 'quiet',
  onPass: 'none',
  message: LINKS_QUIET,
});
const LINK_EMAIL = defineAttemptLimit({
  name: 'sites.backend.links.email',
  per: 'place',
  rule: { slowAfter: null, pauseAfter: 5, pauseMs: 86_400_000, quietMs: 86_400_000 },
  past: 'quiet',
  onPass: 'none',
  message: LINKS_QUIET,
});

async function linksHeld(context: ToolContext, email: string): Promise<boolean> {
  const held = async (limit: typeof LINK_ADDRESS, key: string) => 'held' in (await context.attempts.count(limit, key));
  const address = context.clientAddress ?? null;
  return (address !== null && (await held(LINK_ADDRESS, address))) || (await held(LINK_EMAIL, email));
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const WRONG = () => new ToolError({ code: 'unauthenticated', message: 'The email or password is wrong.' });

const userOut = (row: UserRecord): z.input<typeof AppUser> => ({ id: row.id, email: row.email, confirmed: row.confirmed_at !== null, contactId: row.contact_id, createdAt: row.created_at.toISOString() });

function emailOf(raw: string): string {
  const email = raw.trim().toLowerCase();
  if (email.length > 320 || !isEmailShaped(email)) refuse([{ path: 'email', message: `"${raw.slice(0, 320)}" is not an email address.` }]);
  return email;
}

const passwordNobodyKnows = (): string => `${randomBytes(32).toString('base64url')}Aa1!`;

function strongEnough(password: string, path = 'password'): void {
  if (password.length < 8) refuse([{ path, message: 'Choose a password of at least 8 characters.' }]);
}

async function startSession(context: ToolContext, db: ClientBase, place: Place, user: UserRecord): Promise<string> {
  const secret = `${SCOPED_PREFIX}${randomBytes(32).toString('base64url')}`;
  await db.query(
    'INSERT INTO app_backend_sessions (sub_account_id, account_id, id, user_id, project_id, session_sha256, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
    [place.subAccountId, place.accountId, uuidv7(), user.id, user.project_id, sha256(secret), new Date(context.now() + SESSION_LIFETIME), new Date(context.now())],
  );
  return secret;
}

async function requestLink(context: ToolContext, db: ClientBase, place: Place, user: UserRecord, purpose: 'confirm' | 'reset'): Promise<void> {
  const id = uuidv7();
  await db.query('INSERT INTO app_backend_links (sub_account_id, account_id, id, user_id, purpose, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)', [
    place.subAccountId,
    place.accountId,
    id,
    user.id,
    purpose,
    new Date(context.now() + LINK_LIFETIME[purpose]),
    new Date(context.now()),
  ]);
  context.activity.event({ type: LINK_REQUESTED, schemaVersion: 1, recordKind: LINK_KIND, recordId: id, data: { purpose } });
}

const USER_REMOVED = 'sites.backend.user.removed';
const USER_DELETED = 'sites.backend.user.deleted';
const SIGNED_OUT = 'sites.backend.signed-out';

function accessEnded(context: ToolContext, type: string, userId: string, projectId: string, at: string): void {
  context.activity.event({ type, schemaVersion: 1, recordKind: USER_KIND, recordId: userId, data: { userId, projectId, at } });
}

async function ownUser(context: ToolContext, projectId: string, lock: boolean): Promise<{ db: ClientBase; place: Place; now: string; backend: BackendRow; user: UserRecord }> {
  const { db, place, now, backend, caller } = await openBackend(context, projectId);
  if (caller.kind !== 'app-user') throw notFound();
  const user = await loadUser(db, place, caller.userId, lock);
  if (!user) throw notFound();
  return { db, place, now, backend, user };
}

async function projectName(db: ClientBase, place: Place, projectId: string): Promise<string> {
  const row = await one<{ name: string }>(db, 'SELECT name FROM sites_projects WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, projectId]);
  return row?.name ?? 'the app';
}

export function userTools(deps: Deps): AnyTool[] {
  const passwordsOrFail = () => {
    if (deps.passwords === null) throw new ToolError({ code: 'unauthenticated', message: 'Sign-in is not available here.' });
    return deps.passwords;
  };

  const list = recordTool({
    name: 'sites.backend.users.list',
    title: "List an app's users",
    description: "Lists the people signed up to a site project's backend, newest first: their email, whether they confirmed it, and the Contact they are linked to, if any.",
    input: z.object({ projectId: Id, ...PageInput }),
    output: z.object({ users: z.array(AppUser), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    copy: APP_DATA,
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, place, backend } = await openBackend(context, input.projectId);
      const limit = input.limit ?? 50;
      const key = inputKey('sites.backend.users.list', input);
      const offset = input.cursor === undefined ? 0 : readCursor(input.cursor, key);
      const found = await listUsers(db, place, backend.project_id, limit, offset);
      return { users: found.slice(0, limit).map(userOut), cursor: found.length > limit ? writeCursor(offset + limit, key) : null };
    },
  });

  const remove = recordTool({
    name: 'sites.backend.users.remove',
    title: "Remove an app's user",
    description: "Removes someone from a site project's app: their sign-in ends at once and they can sign up again. Their rows stay. Undo puts them back.",
    input: z.object({ projectId: Id, userId: Id }),
    output: AppUser,
    tables: ['app_backend_users', 'app_backend_sessions'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    endsAccess: { journaled: USER_REMOVED },
    copy: APP_DATA,
    examples: [{ projectId: EXAMPLE_ID, userId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, place, now, backend } = await openBackend(context, input.projectId);
      const user = await loadUser(db, place, input.userId, true);
      if (!user || user.project_id !== backend.project_id || user.status === 'deleted') throw notFound();
      if (user.status === 'removed') return kept(context, userOut(user));
      const saved = await changeUser(context, db, place, user, { ...userStateOf(user), status: 'removed' }, now);
      accessEnded(context, USER_REMOVED, user.id, backend.project_id, now);
      if (user.subject !== null && deps.passwords) await deps.passwords.endSessions({ accountId: place.accountId }, user.subject);
      return userOut(saved);
    },
  });

  const signUp = recordTool({
    name: 'sites.backend.users.sign-up',
    title: 'Sign up to an app',
    description:
      "A visitor on a published project's pages signs up with an email and password; a link to confirm the email goes to it, which works once for 24 hours. Signing up again sends a new link and never changes the password an unconfirmed address holds: the same one again changes nothing, a different one leaves none, so whoever opens the link chooses one with sites.backend.users.reset-password. The answer is the same whether or not the address has an account. At most five asks an hour from one address and five a day for one email send anything; past them the answer is the same.",
    input: z.object({ projectId: Id, email: z.string().max(320), password: notAGuess(z.string().max(1000)) }),
    output: z.object({ pending: z.boolean() }),
    tables: ['app_backend_users', 'app_backend_links'],
    actionClass: 'irreversible',
    undo: { none: 'A sign-up sends a link; remove the app user to undo it.' },
    permission: { module: MODULE, action: 'create' },
    principals: ['visitor'],
    visitor: { token: (input) => ({ kind: BACKEND_TOKEN, value: input.projectId }) },
    attemptLimits: [LINK_ADDRESS, LINK_EMAIL],
    copy: APP_DATA,
    examples: [{ projectId: EXAMPLE_ID, email: 'ada@example.com', password: 'correct horse battery 42' }],
    handler: async (input, context) => {
      const { db, place, now, backend, caller } = await openBackend(context, input.projectId);
      if (caller.kind !== 'visitor') throw notFound();
      const email = emailOf(input.email);
      strongEnough(input.password);
      if (await linksHeld(context, email)) return kept(context, { pending: true });
      const service = passwordsOrFail();
      await lockSignIn(db, place.accountId, email, `app:${backend.project_id}`);
      const existing = await userByEmail(db, place, backend.project_id, email, true);
      if (existing?.status === 'active') {
        context.activity.event({ type: 'sites.backend.sign-up-repeated', schemaVersion: 1, recordKind: USER_KIND, recordId: existing.id, data: {} });
        return { pending: true };
      }
      const client = clientOf(context);
      if (!existing) await withinLimit(db, place, 'app_backend_users', backend.project_id, client, 1, SIGN_UPS_PER_HOUR, 3600, now, 'sign-ups');
      const at = { accountId: place.accountId, organizationId: backend.portal_id };
      let user: UserRecord;
      if (existing) {
        const held = existing.subject !== null && (await service.checkPassword(at, email, input.password)) === existing.subject ? existing.subject : null;
        const subject = held ?? (await service.setPassword(at, email, passwordNobodyKnows())).subject;
        await db.query('UPDATE app_backend_users SET subject = $4 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, existing.id, subject]);
        user = existing;
        const recent = await one<{ id: string }>(db, 'SELECT id FROM app_backend_links WHERE sub_account_id = $1 AND account_id = $2 AND user_id = $3 AND created_at > $4 LIMIT 1', [
          place.subAccountId,
          place.accountId,
          user.id,
          new Date(context.now() - 60_000),
        ]);
        if (recent) {
          context.activity.event({ type: 'sites.backend.sign-up-repeated', schemaVersion: 1, recordKind: USER_KIND, recordId: user.id, data: {} });
          return { pending: true };
        }
      } else {
        const { subject } = await service.setPassword(at, email, input.password);
        const id = uuidv7();
        const state: UserState = { projectId: backend.project_id, email, contactId: null, status: 'pending', confirmedAt: null };
        user = await insertUser(db, place, id, state, subject, now, client);
        changed(context, USER_KIND, id, null, { value: state, version: 1 });
      }
      await requestLink(context, db, place, user, 'confirm');
      return { pending: true };
    },
  });

  const confirm = recordTool({
    name: 'sites.backend.users.confirm',
    title: "Confirm an app user's email",
    description:
      "The emailed link's token: confirms the app user's email, links them to the Contact with that email when the author chose so (made if none), and signs them in to that one project. A link works once and for 24 hours; an expired one is refused with a way to get a new link.",
    input: z.object({ token: z.string().min(10).max(200) }),
    output: z.object({ user: AppUser, sessionToken: z.string() }),
    tables: ['app_backend_users', 'app_backend_links', 'app_backend_sessions'],
    actionClass: 'irreversible',
    undo: { none: 'A confirmed email stays confirmed; remove the app user to end their access.' },
    shownOnce: ['sessionToken'],
    permission: { module: MODULE, action: 'create' },
    principals: ['visitor'],
    visitor: { token: (input) => ({ kind: LINK_TOKEN, value: input.token }), mayCall: ['contacts.upsert'] },
    copy: APP_DATA,
    examples: [{ token: 'aW52YWxpZC1leGFtcGxlLXRva2Vu' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = isoNow(context);
      const link = await one<{ id: string; user_id: string; purpose: string; expires_at: Date; used_at: Date | null }>(
        db,
        'SELECT id, user_id, purpose, expires_at, used_at FROM app_backend_links WHERE sub_account_id = $1 AND account_id = $2 AND link_sha256 = $3 FOR UPDATE',
        [place.subAccountId, place.accountId, sha256(input.token)],
      );
      const dead: (message: string) => never = (message) => refuse([{ path: 'token', message }]);
      if (!link || link.used_at !== null || link.purpose !== 'confirm') dead('This link does not work any more. Sign up again to get a new link.');
      if (link.expires_at.getTime() <= context.now()) dead('This link has expired. Sign up again with the same email to get a new link.');
      const user = await loadUser(db, place, link.user_id, true);
      if (!user || (user.status !== 'pending' && user.status !== 'active')) dead('This link does not work any more. Sign up again to get a new link.');
      const backend = await loadBackend(db, place, user.project_id);
      const project = await projectOf(db, place, user.project_id, now);
      if (!backend || !project?.live) dead('This app is not available any more.');
      await db.query('UPDATE app_backend_links SET used_at = $4 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, link.id, now]);
      let contactId = user.contact_id;
      if (backend.link_to_contacts && contactId === null) {
        const upserted = await context.tools.call('contacts.upsert', { email: user.email });
        if (!upserted.ok) throw new ToolError(upserted.error);
        const data = upserted.data as { id?: unknown; contact?: { id?: unknown } };
        const id = typeof data.id === 'string' ? data.id : typeof data.contact?.id === 'string' ? data.contact.id : null;
        contactId = id;
      }
      const next: UserState = { ...userStateOf(user), status: 'active', confirmedAt: user.confirmed_at?.toISOString() ?? now, contactId };
      const saved = user.status === 'active' && user.contact_id === contactId ? user : await changeUser(context, db, place, user, next, now);
      const sessionToken = await startSession(context, db, place, saved);
      context.activity.event({ type: 'sites.backend.signed-in', schemaVersion: 1, recordKind: USER_KIND, recordId: saved.id, data: { with: 'confirm' } });
      return { user: userOut(saved), sessionToken };
    },
  });

  const signIn = recordTool({
    name: 'sites.backend.users.sign-in',
    title: 'Sign in to an app',
    description:
      "An app user signs in on a published project's pages with their email and password, and gets a session for that project alone. A wrong password, an unknown address and an unconfirmed one get the same answer; repeated wrong passwords for an address slow down and then pause attempts.",
    input: z.object({ projectId: Id, email: z.string().max(320), password: proofSecret(z.string().max(1000)) }),
    output: z.object({ user: AppUser, sessionToken: z.string() }),
    tables: ['app_backend_sessions'],
    actionClass: 'irreversible',
    undo: { none: 'A sign-in cannot be undone; remove the app user to end their access.' },
    shownOnce: ['sessionToken'],
    permission: { module: MODULE, action: 'create' },
    principals: ['visitor'],
    visitor: { token: (input) => ({ kind: BACKEND_TOKEN, value: input.projectId }) },
    attemptLimits: [SIGN_IN_EMAIL, SIGN_IN_ADDRESS],
    copy: APP_DATA,
    examples: [{ projectId: EXAMPLE_ID, email: 'ada@example.com', password: 'correct horse battery 42' }],
    handler: async (input, context) => {
      const { db, place, backend, caller } = await openBackend(context, input.projectId);
      if (caller.kind !== 'visitor') throw notFound();
      const service = passwordsOrFail();
      const email = input.email.trim().toLowerCase();
      const address = context.clientAddress ?? null;
      const key = `${backend.portal_id} ${email}`;
      if (address !== null) await context.attempts.count(SIGN_IN_ADDRESS, address);
      await context.attempts.count(SIGN_IN_EMAIL, key);
      const [user, subject] = await Promise.all([userByEmail(db, place, backend.project_id, email), service.checkPassword({ accountId: place.accountId, organizationId: backend.portal_id }, email, input.password)]);
      if (!user || user.status !== 'active' || subject === null || user.subject !== subject) throw WRONG();
      await context.attempts.passed(SIGN_IN_EMAIL, key);
      if (address !== null) await context.attempts.passed(SIGN_IN_ADDRESS, address);
      const sessionToken = await startSession(context, db, place, user);
      context.activity.event({ type: 'sites.backend.signed-in', schemaVersion: 1, recordKind: USER_KIND, recordId: user.id, data: { with: 'password' } });
      return { user: userOut(user), sessionToken };
    },
  });

  const me = recordTool({
    name: 'sites.backend.users.me',
    title: 'Read your own app account',
    description: 'A signed-in app user reads their own account on the project: their email and whether it is linked to a Contact.',
    input: z.object({ projectId: Id }),
    output: AppUser,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    principals: ['member'],
    limitedObject: (input) => input.projectId,
    copy: APP_DATA,
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => userOut((await ownUser(context, input.projectId, false)).user),
  });

  const signOut = recordTool({
    name: 'sites.backend.users.sign-out',
    title: 'Sign out of an app',
    description: 'A signed-in app user signs out of the project: every session they hold there ends.',
    input: z.object({ projectId: Id }),
    output: z.object({ signedOut: z.literal(true) }),
    tables: ['app_backend_sessions'],
    actionClass: 'irreversible',
    undo: { none: 'Sign in again.' },
    permission: { module: MODULE, action: 'view' },
    endsAccess: { journaled: SIGNED_OUT },
    principals: ['member'],
    limitedObject: (input) => input.projectId,
    copy: APP_DATA,
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, place, now, user } = await ownUser(context, input.projectId, true);
      await db.query('UPDATE app_backend_sessions SET ended_at = $4 WHERE sub_account_id = $1 AND account_id = $2 AND user_id = $3 AND ended_at IS NULL', [place.subAccountId, place.accountId, user.id, now]);
      await db.query('UPDATE app_backend_users SET permission_version = permission_version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, user.id]);
      accessEnded(context, SIGNED_OUT, user.id, user.project_id, now);
      return { signedOut: true as const };
    },
  });

  const deleteSelf = recordTool({
    name: 'sites.backend.users.delete-self',
    title: 'Delete your app account',
    description:
      "A signed-in app user deletes their own account on the project: their sign-in ends at once and they can no longer use the app; the business gets an erasure request for their data in Needs attention, and completes it by erasing them (sites.backend.users.erase).",
    input: z.object({ projectId: Id }),
    output: z.object({ deleted: z.literal(true), kept: z.string() }),
    tables: ['app_backend_users', 'app_backend_sessions'],
    actionClass: 'irreversible',
    undo: { none: 'A deleted account cannot be restored by its owner; they can sign up again.' },
    permission: { module: MODULE, action: 'delete' },
    endsAccess: { journaled: USER_DELETED },
    principals: ['member'],
    limitedObject: (input) => input.projectId,
    copy: APP_DATA,
    examples: [{ projectId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, place, now, backend, user } = await ownUser(context, input.projectId, true);
      await changeUser(context, db, place, user, { ...userStateOf(user), status: 'deleted' }, now);
      accessEnded(context, USER_DELETED, user.id, backend.project_id, now);
      if (user.subject !== null && deps.passwords) await deps.passwords.endSessions({ accountId: place.accountId }, user.subject);
      const name = await projectName(db, place, backend.project_id);
      context.activity.event({
        type: 'sites.backend.erasure-requested',
        schemaVersion: 1,
        recordKind: USER_KIND,
        recordId: user.id,
        data: {
          projectId: backend.project_id,
          attention: {
            key: `app-user-erasure:${USER_KIND}:${user.id}`,
            kind: 'erasure-request',
            title: `Erasure request: an app user of ${name} deleted their account`,
            detail: `${user.email} deleted their account in ${name}. Their sign-in has ended. Erase their data (their account${user.contact_id === null ? '' : ', their linked Contact'} and the rows they own) within the legal deadline, or keep what the law requires.`,
            about: { kind: USER_KIND, id: user.id },
            fix: { label: 'Erase their data', tool: 'sites.backend.users.erase', input: { projectId: backend.project_id, userId: user.id }, url: null },
            right: { module: MODULE, action: 'delete' },
          },
        },
      });
      return { deleted: true as const, kept: `${name} keeps your rows until it completes your erasure request, as the law allows.` };
    },
  });

  const erase = recordTool({
    name: 'sites.backend.users.erase',
    title: "Erase an app user's data",
    description:
      "Erases an app user of a site project for good, on their request: their account (its email blanked) and every row they own. A linked Contact is erased with contacts.erase. It cannot be undone; an internal agent needs a person's approval.",
    input: z.object({ projectId: Id, userId: Id }),
    output: z.object({ userId: Id, rowsErased: z.number().int() }),
    tables: ['app_backend_users', 'app_backend_rows', 'app_backend_sessions'],
    actionClass: 'irreversible',
    undo: { none: 'Erasure is permanent.' },
    sensitive: { kind: 'permanent' },
    permission: { module: MODULE, action: 'delete' },
    copy: APP_DATA,
    examples: [{ projectId: EXAMPLE_ID, userId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, place, now, backend } = await openBackend(context, input.projectId);
      const user = await loadUser(db, place, input.userId, true);
      if (!user || user.project_id !== backend.project_id) throw notFound();
      const erased = await eraseUser(context, db, place, user, now);
      return { userId: user.id, rowsErased: erased };
    },
  });

  const send = recordTool({
    name: 'sites.backend.links.send',
    title: "Send an app user's link",
    description:
      "The platform's own job: once a confirmation link is asked for, gives it its secret (keeping only its SHA-256) and emails it to the app user's address once, as an informational message from the business. An email that cannot go yet (an empty Wallet, a limit) fails the job, so it is sent once it can.",
    input: EventJobInput,
    output: z.object({ linkId: Id.nullable(), sent: z.boolean(), skipped: z.string().nullable() }),
    tables: ['app_backend_links'],
    actionClass: 'irreversible',
    undo: { none: 'An email sent cannot be taken back.' },
    principals: ['system'],
    permission: { module: MODULE, action: 'view' },
    copy: APP_DATA,
    onEvents: [LINK_REQUESTED],
    platformCalls: ['email.send', 'sites.projects.get'],
    examples: [{ eventId: EXAMPLE_ID, type: LINK_REQUESTED, recordKind: LINK_KIND, recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const nothing = (skipped: string) => kept(context, { linkId: input.recordKind === LINK_KIND ? input.recordId : null, sent: false, skipped });
      if (input.recordKind !== LINK_KIND || input.recordId === null) return nothing('The event names no link.');
      const link = await one<{ id: string; user_id: string; purpose: string; expires_at: Date; used_at: Date | null; sent_at: Date | null }>(
        db,
        'SELECT id, user_id, purpose, expires_at, used_at, sent_at FROM app_backend_links WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE',
        [place.subAccountId, place.accountId, input.recordId],
      );
      if (!link || link.sent_at !== null || link.used_at !== null || link.expires_at.getTime() <= context.now()) return nothing('The link is gone, used, expired or sent already.');
      const user = await loadUser(db, place, link.user_id);
      if (!user || user.status !== (link.purpose === 'reset' ? 'active' : 'pending')) return nothing(link.purpose === 'reset' ? 'The app user is gone.' : 'The app user is gone or confirmed already.');
      const project = await context.tools.call('sites.projects.get', { id: user.project_id });
      if (!project.ok) return nothing('The project is gone.');
      const shown = project.data as { name?: unknown; live?: { url?: unknown } | null };
      const base = typeof shown.live?.url === 'string' ? shown.live.url : null;
      if (base === null) return nothing('The project is not published.');
      const secret = randomBytes(32).toString('base64url');
      await db.query('UPDATE app_backend_links SET link_sha256 = $4, sent_at = $5 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, link.id, sha256(secret), new Date(context.now())]);
      await addPublicToken(db, { kind: LINK_TOKEN, value: secret, expiresAt: new Date(context.now() + LINK_TOKEN_LIFETIME) });
      const name = typeof shown.name === 'string' ? shown.name : 'the app';
      const url = `${base.replace(/\/?$/, '/')}?token=${secret}&for=${link.purpose}`;
      const result = await context.tools.call(
        'email.send',
        link.purpose === 'reset'
          ? { to: user.email, subject: `Choose a new password for ${name}`, text: `Open this link to choose a new password for ${name}. It works once, for an hour, and signs you out everywhere else:\n\n${url}`, purpose: 'informational:app-access', system: { action: { label: 'Choose a new password', url } } }
          : { to: user.email, subject: `Confirm your email for ${name}`, text: `Open this link to confirm your email and sign in to ${name}. It works once, for 24 hours:\n\n${url}`, purpose: 'informational:app-access', system: { action: { label: 'Confirm your email', url } } },
        { key: `link-${link.id}` },
      );
      if (!result.ok && result.error.code === 'quota_exceeded') throw new ToolError(result.error);
      if (!result.ok) return { linkId: link.id, sent: false, skipped: result.error.message };
      return { linkId: link.id, sent: true, skipped: null };
    },
  });

  const resetAsk = recordTool({
    name: 'sites.backend.users.reset-password',
    title: 'Ask for a new app password',
    description:
      "An app user who forgot their password asks on the project's pages for a link to choose a new one, emailed to their address; it works once, for an hour. The answer is the same whether or not the address has an account, and one link a minute goes at most, from five asks an hour from one address and five a day for one email.",
    input: z.object({ projectId: Id, email: z.string().max(320) }),
    output: z.object({ sent: z.literal(true) }),
    tables: ['app_backend_links'],
    actionClass: 'irreversible',
    undo: { none: 'A link sent cannot be called back; it expires by itself.' },
    permission: { module: MODULE, action: 'create' },
    principals: ['visitor'],
    visitor: { token: (input) => ({ kind: BACKEND_TOKEN, value: input.projectId }) },
    attemptLimits: [LINK_ADDRESS, LINK_EMAIL],
    copy: APP_DATA,
    examples: [{ projectId: EXAMPLE_ID, email: 'ada@example.com' }],
    handler: async (input, context) => {
      const { db, place, backend, caller } = await openBackend(context, input.projectId);
      if (caller.kind !== 'visitor') throw notFound();
      if (await linksHeld(context, input.email.trim().toLowerCase())) return kept(context, { sent: true as const });
      const user = await userByEmail(db, place, backend.project_id, input.email.trim().toLowerCase(), true);
      const recent =
        user?.status === 'active'
          ? await one<{ id: string }>(db, "SELECT id FROM app_backend_links WHERE sub_account_id = $1 AND account_id = $2 AND user_id = $3 AND purpose = 'reset' AND created_at > $4 LIMIT 1", [
              place.subAccountId,
              place.accountId,
              user.id,
              new Date(context.now() - 60_000),
            ])
          : null;
      if (user?.status === 'active' && !recent) await requestLink(context, db, place, user, 'reset');
      else context.activity.event({ type: 'sites.backend.reset-asked', schemaVersion: 1, data: { projectId: backend.project_id } });
      return { sent: true as const };
    },
  });

  const resetSet = recordTool({
    name: 'sites.backend.users.set-password',
    title: 'Choose a new app password',
    description:
      "The emailed reset link's token and a new password: sets it with the sign-in service, ends every other session the app user holds, and signs them in to that one project. A link works once and for an hour; an expired one is refused with a way to ask for a new one.",
    input: z.object({ token: z.string().min(10).max(200), newPassword: notAGuess(z.string().max(1000)) }),
    output: z.object({ user: AppUser, sessionToken: z.string() }),
    tables: ['app_backend_users', 'app_backend_links', 'app_backend_sessions'],
    actionClass: 'irreversible',
    undo: { none: 'A new password stays; choose another with a new link.' },
    shownOnce: ['sessionToken'],
    permission: { module: MODULE, action: 'create' },
    principals: ['visitor'],
    visitor: { token: (input) => ({ kind: LINK_TOKEN, value: input.token }) },
    copy: APP_DATA,
    examples: [{ token: 'aW52YWxpZC1leGFtcGxlLXRva2Vu', newPassword: 'correct horse battery 43' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = isoNow(context);
      const service = passwordsOrFail();
      const dead: (message: string) => never = (message) => refuse([{ path: 'token', message }]);
      const link = await one<{ id: string; user_id: string; purpose: string; expires_at: Date; used_at: Date | null }>(
        db,
        'SELECT id, user_id, purpose, expires_at, used_at FROM app_backend_links WHERE sub_account_id = $1 AND account_id = $2 AND link_sha256 = $3 FOR UPDATE',
        [place.subAccountId, place.accountId, sha256(input.token)],
      );
      if (!link || link.used_at !== null || link.purpose !== 'reset') dead('This link does not work any more. Ask for a new one.');
      if (link.expires_at.getTime() <= context.now()) dead('This link has expired. Ask for a new one.');
      strongEnough(input.newPassword, 'newPassword');
      const user = await loadUser(db, place, link.user_id, true);
      const backend = user ? await loadBackend(db, place, user.project_id) : null;
      if (!user || user.status !== 'active' || !backend || !(await projectOf(db, place, user.project_id, now))?.live) dead('This link does not work any more. Ask for a new one.');
      const { subject } = await service.setPassword({ accountId: place.accountId, organizationId: backend.portal_id }, user.email, input.newPassword);
      if (user.subject !== null) await service.endSessions({ accountId: place.accountId }, user.subject);
      await db.query('UPDATE app_backend_links SET used_at = $4 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, link.id, now]);
      await db.query('UPDATE app_backend_sessions SET ended_at = coalesce(ended_at, $4::timestamptz) WHERE sub_account_id = $1 AND account_id = $2 AND user_id = $3', [place.subAccountId, place.accountId, user.id, now]);
      await db.query('UPDATE app_backend_users SET subject = $4, permission_version = permission_version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, user.id, subject]);
      const fresh = (await loadUser(db, place, user.id)) ?? user;
      const sessionToken = await startSession(context, db, place, fresh);
      context.activity.event({ type: 'sites.backend.password-reset', schemaVersion: 1, recordKind: USER_KIND, recordId: user.id, data: {} });
      return { user: userOut(fresh), sessionToken };
    },
  });

  return [list, remove, signUp, confirm, signIn, me, signOut, deleteSelf, erase, send, resetAsk, resetSet];
}

export async function eraseUser(context: ToolContext, db: ClientBase, place: Place, user: UserRecord, now: string): Promise<number> {
  const { rows: gone } = await db.query<{ id: string }>(
    `UPDATE app_backend_rows SET data = '{}'::jsonb, deleted_at = coalesce(deleted_at, $4::timestamptz), version = version + 1
      WHERE sub_account_id = $1 AND account_id = $2 AND owner_id = $3 RETURNING id`,
    [place.subAccountId, place.accountId, user.id, now],
  );
  await db.query(
    `UPDATE app_backend_users SET email = 'erased@erased.invalid', subject = NULL, status = 'deleted', permission_version = permission_version + 1, version = version + 1, updated_at = $4
      WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
    [place.subAccountId, place.accountId, user.id, now],
  );
  await db.query('UPDATE app_backend_sessions SET ended_at = coalesce(ended_at, $4::timestamptz) WHERE sub_account_id = $1 AND account_id = $2 AND user_id = $3', [place.subAccountId, place.accountId, user.id, now]);
  await db.query('UPDATE app_backend_links SET used_at = coalesce(used_at, $4::timestamptz) WHERE sub_account_id = $1 AND account_id = $2 AND user_id = $3', [place.subAccountId, place.accountId, user.id, now]);
  context.activity.change({ recordKind: 'sites-backend-erasure', recordId: user.id, before: null, after: { erasedAt: now, rows: gone.length }, versionBefore: null, versionAfter: Number(user.version) + 1 });
  context.activity.event({ type: 'sites.backend.user-erased', schemaVersion: 1, recordKind: USER_KIND, recordId: user.id, data: { attentionResolved: `app-user-erasure:${USER_KIND}:${user.id}` } });
  return gone.length;
}
