// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { postgresError } from '@mados/db';
import { dbOf, forbidden, invalid, kept, notFound, one } from '@mados/record-core';
import { normaliseEmail } from '@mados/shared';
import { ToolError, TurnstilePrompt, defineAttemptLimit, requireTurnstile, visitorPrompt, type Turnstile, noSuchTool, notAGuess, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase, Pool } from 'pg';
import * as z from 'zod';
import type { workspaceAddresses } from '../workspace-address.ts';
import { raiseClientCreated } from '../store.ts';
import { CountryCode, Currency, Id, Instant, TimeZone, accountTool } from '../shapes.ts';

export async function firstRunAccount(migrator: { query: Pool['query'] }): Promise<string | null> {
  const { rows } = await migrator.query<{ id: string }>("SELECT id::text FROM account_creations WHERE made_by = 'first-run' ORDER BY created_at LIMIT 1");
  return rows[0]?.id ?? null;
}

export function signupOwnerHost(migrator: Pool, appHost: (place: { accountId: string; subAccountId: null }) => Promise<string | null>) {
  return async (installAccountId: string, email: string): Promise<string | null> => {
    const { rows } = await migrator.query<{ id: string }>('SELECT id FROM account_creations WHERE account_id = $1 AND owner_email = $2', [installAccountId, email]);
    const account = rows[0];
    return account ? appHost({ accountId: account.id, subAccountId: null }) : null;
  };
}

export function signupMade(migrator: Pool, appHost: (place: { accountId: string; subAccountId: null }) => Promise<string | null>) {
  return async (installAccountId: string, email: string): Promise<{ id: string; host: string; kind: string; fresh: boolean } | null> => {
    const { rows } = await migrator.query<{ id: string; kind: string; fresh: boolean }>(
      `SELECT c.id, a.kind, c.created_at > now() - interval '10 minutes' AS fresh
         FROM account_creations c JOIN accounts a ON a.id = c.id
        WHERE c.account_id = $1 AND c.owner_email = $2 AND c.made_by = 'signup'`,
      [installAccountId, email],
    );
    const made = rows[0];
    const host = made ? await appHost({ accountId: made.id, subAccountId: null }) : null;
    return made && host !== null ? { id: made.id, host, kind: made.kind, fresh: made.fresh } : null;
  };
}

const AGREE_TO_TERMS = 'Agree to the terms of service and privacy policy to sign up.';

const SIGNUP_EMAIL = 'account-emails.signup';

const SETS_UP = ['brands.update', 'users.owner.invite'] as const;
const TRIAL = 'billing.signup.start';
const ACCOUNT_ZONE_SET = 'settings.general.set';
const SIGNUP_CARD = 'billing.signup.card';
const SIGNUP_PLANS = 'billing.signup.plans';
const SIGNUP_IDENTITY = 'auth.signup-identity.check';
const WELCOME_LANDING = '/agency?welcome=1';

const CARD_ADDRESS = defineAttemptLimit({
  name: 'accounts.signup-card.address',
  per: 'account',
  rule: { slowAfter: null, pauseAfter: 10, pauseMs: 3_600_000, quietMs: 3_600_000 },
  past: 'refuse',
  onPass: 'none',
  message: 'Too many cards were tried from here. Try again in an hour.',
});
const CARD_EMAIL = defineAttemptLimit({
  name: 'accounts.signup-card.email',
  per: 'account',
  rule: { slowAfter: null, pauseAfter: 5, pauseMs: 3_600_000, quietMs: 3_600_000 },
  past: 'refuse',
  onPass: 'none',
  message: 'Too many cards were tried for this email. Try again in an hour.',
});

const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'Creating an Account makes the place a Snapshot would copy into.' } as const;

const Created = z.object({
  id: Id,
  name: z.string(),
  brand: z.object({ id: Id, name: z.string(), host: z.string() }),
  owner: z.object({ email: z.string(), invitationExpiresAt: Instant }),
});
type CreatedOut = z.output<typeof Created>;

function accountName(raw: string, path: string): string {
  const name = raw.trim();
  if (name === '') throw invalid(path, 'Give the Account a name.');
  if (name.length > 200) throw invalid(path, 'An Account name is at most 200 characters.');
  return name;
}

function ownerEmail(raw: string, path: string): string {
  const email = normaliseEmail(raw);
  if (email === null) throw invalid(path, `"${raw}" is not an email address.`);
  return email;
}

async function gate<T>(run: () => Promise<T>, closed: () => ToolError = notFound): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const pg = postgresError(error);
    const message = pg ? `${pg.message.charAt(0).toUpperCase()}${pg.message.slice(1)}.` : '';
    if (pg?.code === 'P0002') throw closed();
    if (pg?.code === '42501') throw forbidden(message);
    if (pg?.code === '23514') throw invalid('name', message);
    if (pg?.code === '22023') throw invalid('token', message);
    throw error;
  }
}

function newPassword(raw: string, path: string): string {
  if (raw.length < 8) throw invalid(path, 'A password has at least 8 characters.');
  if (raw.length > 200) throw invalid(path, 'A password has at most 200 characters.');
  return raw;
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

const SETUP_TOKEN_WHERE =
  "It is MADOS_SETUP_TOKEN in this install's settings: in selfhost/.env on a self-hosted install, where sh selfhost/init-env.sh wrote it, or, where the settings come from Google Cloud's Secret Manager, the secret whose name ends in -setup-token.";

function checkSetupToken(given: string | undefined, expected: Buffer): void {
  if (given === undefined || given.trim() === '') throw invalid('setupToken', `Give this install's setup token. ${SETUP_TOKEN_WHERE}`);
  const hash = createHash('sha256').update(given.trim(), 'utf8').digest();
  if (!timingSafeEqual(hash, expected)) throw invalid('setupToken', `That is not this install's setup token. ${SETUP_TOKEN_WHERE}`);
}

function setupTokenHash(hex: string | null | undefined): Buffer | null {
  if (hex === null || hex === undefined || hex.trim() === '') return null;
  const clean = hex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(clean)) throw new Error('createAccount: setupTokenSha256 must be the SHA-256 of the setup token, as 64 hex digits');
  return Buffer.from(clean, 'hex');
}

async function requestHost(db: ClientBase): Promise<string | null> {
  const row = await one<{ host: string | null }>(db, "SELECT current_setting('mados.request_host', true) AS host");
  return row?.host === undefined || row.host === null || row.host === '' ? null : row.host;
}

async function nested<T>(context: ToolContext, name: string, input: Record<string, unknown>): Promise<T> {
  const result = await context.tools.call(name, input);
  if (!result.ok) throw new ToolError(result.error);
  return result.data as T;
}

async function setUp(
  context: ToolContext,
  made: { accountId: string; brandId: string },
  owner: { email: string; answerLink?: boolean; password?: string; name?: string; unconfirmed?: boolean; handover?: string; passwordUnchosen?: boolean },
  madeBy: 'operator' | 'first-run' | 'signup',
  beforeBrand?: () => Promise<void>,
  trialDays: number | null = null,
  chosen?: () => Record<string, string | null>,
): Promise<{ answer: CreatedOut; link: string | null; handover: string | null }> {
  if (context.enterCreatedAccount === undefined) throw new Error('creating an Account needs the tools runtime');
  const installAccountId = context.tenant.accountId;
  await context.enterCreatedAccount(made.accountId);
  await beforeBrand?.();
  const brand = await nested<{ id: string; name: string; appHost: string }>(context, 'brands.update', { id: made.brandId });
  const invited = await nested<{ expiresAt: string; link: string | null; userId: string | null; handover?: string | null }>(context, 'users.owner.invite', {
    email: owner.email,
    brandId: brand.id,
    host: brand.appHost,
    ...(owner.answerLink === true ? { answerLink: true } : {}),
    ...(owner.password === undefined ? {} : { password: owner.password }),
    ...(owner.name === undefined ? {} : { name: owner.name }),
    ...(owner.unconfirmed === true ? { emailUnconfirmed: true } : {}),
    ...(owner.handover === undefined ? {} : { handover: owner.handover }),
    ...(owner.passwordUnchosen === true ? { passwordUnchosen: true } : {}),
  });
  context.activity.event({
    type: 'accounts.created', schemaVersion: 1, subAccountId: null,
    data: { accountId: made.accountId, name: brand.name, madeBy, ...(madeBy === 'operator' ? { trialDays } : {}), ...(madeBy === 'signup' ? { signupHost: brand.appHost, brandId: brand.id, ownerUserId: invited.userId, installAccountId, ...chosen?.() } : {}) },
  });
  const answer: CreatedOut = {
    id: made.accountId,
    name: brand.name,
    brand: { id: brand.id, name: brand.name, host: brand.appHost },
    owner: { email: owner.email, invitationExpiresAt: invited.expiresAt },
  };
  await dbOf(context).query('SELECT accounts_creation_answer($1::jsonb)', [JSON.stringify(answer)]);
  return { answer, link: invited.link, handover: invited.handover ?? null };
}

async function settle(context: ToolContext, chosen: { currency: string | null; country: string | null; zone: string | null }): Promise<{ operating_business_id: string | null } | null> {
  const db = dbOf(context);
  const agency = await one<{ operating_business_id: string | null }>(db, 'SELECT operating_business_id FROM accounts WHERE id = tenancy.account_id()');
  const own = agency?.operating_business_id ?? null;
  if (chosen.currency !== null) {
    const account = await db.query('UPDATE accounts SET currency = $1 WHERE id = tenancy.account_id()', [chosen.currency]);
    if (account.rowCount !== 1) throw new Error("the new Account was not there to take the sign-up's currency");
    if (own) {
      const set = await db.query('UPDATE client_settings SET currency = $1 WHERE account_id = tenancy.account_id() AND sub_account_id = $2', [chosen.currency, own]);
      if (set.rowCount !== 1) throw new Error("the agency's own business was not there to take the sign-up's currency");
    }
  }
  if (chosen.country !== null && own) {
    const set = await db.query('UPDATE client_settings SET country = $1 WHERE account_id = tenancy.account_id() AND sub_account_id = $2', [chosen.country, own]);
    if (set.rowCount !== 1) throw new Error("the agency's own business was not there to take its country");
  }
  if (chosen.zone !== null) {
    await nested(context, ACCOUNT_ZONE_SET, { key: 'general.time-zone', value: chosen.zone });
    if (own) {
      const set = await db.query('UPDATE client_settings SET time_zone = $1 WHERE account_id = tenancy.account_id() AND sub_account_id = $2', [chosen.zone, own]);
      if (set.rowCount !== 1) throw new Error("the agency's own business was not there to take its time zone");
    }
  }
  if (own) raiseClientCreated(context, own);
  return agency ?? null;
}

function visitorHost(context: ToolContext): string | null {
  const id = context.tenant.principal.id;
  return /^host:(.+):[0-9a-f]{32}$/.exec(id)?.[1] ?? null;
}

export interface CreatingOptions {
  workspaceAddresses?: ReturnType<typeof workspaceAddresses>;
  turnstile?: Turnstile;
  signupOwnerHost?: (installAccountId: string, email: string) => Promise<string | null>;
  signupHosts?: readonly string[];
  setupTokenSha256?: string | null;
  handoverKey?: Buffer;
  signupMade?: ReturnType<typeof signupMade>;
}

function signInLink(host: string, destination: string, handover: string | null): string {
  if (handover === null) return `https://${host}/sign-in${destination === '/' ? '' : `?next=${encodeURIComponent(destination)}`}`;
  return `https://${host}/sign-in?handover=${encodeURIComponent(handover)}${destination === '/' ? '' : `&next=${encodeURIComponent(destination)}`}`;
}

export function creatingTools(options: CreatingOptions = {}): AnyTool[] {
  const handoverOf = (operationId: string | null, accountId: string): { handover: string } | null =>
    options.handoverKey === undefined || operationId === null ? null : { handover: `pho_${createHmac('sha256', options.handoverKey).update(`accounts.signup.create:${operationId}:${accountId}`).digest('base64url')}` };
  const signupHosts = new Set((options.signupHosts ?? []).map((host) => host.trim().toLowerCase()).filter((host) => host !== ''));
  const signupHost = async (db: ClientBase): Promise<string> => {
    const host = await requestHost(db);
    if (host === null || !signupHosts.has(host.toLowerCase())) throw new ToolError({ code: 'unauthenticated', message: "Sign-up isn't open here." });
    return host;
  };
  const setupToken = setupTokenHash(options.setupTokenSha256);
  const unavailable = () => invalid('workspaceAddress', 'That workspace address is unavailable. Choose another.');
  const chosenHost = async (label: string | undefined) => {
    if (label === undefined) return undefined;
    if (!options.workspaceAddresses) throw unavailable();
    const address = await options.workspaceAddresses.check(label);
    if (!address.available) throw unavailable();
    return address.host;
  };
  const claim = (context: ToolContext, brandId: string, host: string | undefined) => async () => {
    if (host === undefined) return;
    const result = await dbOf(context).query(
      'INSERT INTO brand_settings (account_id, brand_id, neutral_host) VALUES (tenancy.account_id(), $1, $2) ON CONFLICT (neutral_host) DO NOTHING',
      [brandId, host],
    );
    if (result.rowCount !== 1) throw unavailable();
  };
  const checkAddress = accountTool({
    name: 'accounts.workspace-address.check',
    title: 'Check a workspace address',
    description: 'The shared workspace domain and whether the requested name is available. Creating the Account claims the name.',
    input: z.object({ workspaceAddress: z.string().optional() }),
    output: z.object({ domain: z.string().nullable(), available: z.boolean().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'users', action: 'create' },
    principals: ['visitor', 'operator'],
    operatorOwn: true,
    visitor: { host: true, token: () => null },
    examples: [{}],
    handler: async (input, context) => {
      if (context.tenant.principal.kind === 'visitor') await signupHost(dbOf(context));
      const addresses = options.workspaceAddresses;
      const checked = addresses && input.workspaceAddress !== undefined ? await addresses.check(input.workspaceAddress) : null;
      return { domain: addresses?.domain ?? null, available: checked?.available ?? null };
    },
  });
  const listForOperators = accountTool({
    name: 'accounts.list',
    title: 'List the Accounts',
    description:
      "Our Operators only, on our staff realm: every Account on this install (but those purged), oldest first, with its name, kind, when it was made, when it was closed, and the host its default Brand answers on, such as acme.example.com. The Operator page names the Account to give promotional credit to from it.",
    input: z.object({}),
    output: z.object({
      accounts: z.array(z.object({ id: Id, name: z.string(), kind: z.string(), createdAt: Instant, closedAt: Instant.nullable(), host: z.string().nullable() })),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'operations', action: 'view' },
    principals: ['operator'],
    operatorOwn: true,
    examples: [{}],
    handler: async (_input, context) => {
      const { rows } = await gate(() =>
        dbOf(context).query<{ id: string; name: string; kind: string; created_at: Date; closed_at: Date | null; host: string | null }>('SELECT id, name, kind, created_at, closed_at, host FROM accounts_for_operator()'),
      );
      return { accounts: rows.map((r) => ({ id: r.id, name: r.name, kind: r.kind, createdAt: r.created_at.toISOString(), closedAt: r.closed_at?.toISOString() ?? null, host: r.host })) };
    },
  });
  const create = accountTool({
    name: 'accounts.create',
    title: 'Create an Account',
    description:
      "Our Operators only: creates an Account for a new customer from its name and its Owner's email: the Account, its default Brand under its name on an app host of its own, and an email inviting the Owner, whose link works for 7 days. Without trialDays the Account is free: never billed, it needs no Plan. With trialDays it is paid: before anything else its Owner starts a Plan with a card, as a self-serve sign-up does (Plans that cost nothing are not offered to it), and the trial before the first charge lasts trialDays days instead of the Plan's own (0: charged at once; a month is 30 days). The same Owner email again answers the Account made first and changes nothing.",
    input: z.object({
      name: z.string(),
      ownerEmail: z.string(),
      kind: z.enum(['agency', 'single-business']).optional(),
      appHost: z.string().optional(),
      workspaceAddress: z.string().optional(),
      trialDays: z.number().int().min(0).max(3650).optional(),
    }),
    output: Created,
    tables: ['account_creations', 'accounts', 'brands', 'brand_settings'],
    actionClass: 'irreversible',
    undo: { none: 'An Account is not taken back once made; its Owner closes it.' },
    permission: { module: 'operations', action: 'create' },
    principals: ['operator'],
    copy: NOT_COPIED,
    includes: SETS_UP,
    examples: [{ name: 'Dunmore Digital', ownerEmail: 'owner@dunmore.example' }, { name: 'Northgate Media', ownerEmail: 'owner@northgate.example', trialDays: 30 }],
    handler: async (input, context) => {
      const name = accountName(input.name, 'name');
      const email = ownerEmail(input.ownerEmail, 'ownerEmail');
      if (input.appHost !== undefined) throw invalid('appHost', `This install offers no app host to choose, so ${input.appHost} is not one; the Account answers on a neutral host of its own.`);
      const made = await gate(() =>
        one<{ made_account: string; made_brand: string | null; first_answer: CreatedOut | null }>(
          dbOf(context),
          'SELECT made_account, made_brand, first_answer FROM accounts_create_by_operator($1, $2, $3, $4::int)',
          [name, input.kind ?? 'agency', email, input.trialDays ?? null],
        ),
      );
      if (!made) throw new Error('accounts_create_by_operator answered no row');
      if (made.made_brand === null) {
        if (made.first_answer === null) throw invalid('ownerEmail', `An Account for ${email} is still being set up; try again in a moment.`);
        return kept(context, made.first_answer);
      }
      const host = await chosenHost(input.workspaceAddress);
      const { answer } = await setUp(context, { accountId: made.made_account, brandId: made.made_brand }, { email, answerLink: false }, 'operator', claim(context, made.made_brand, host), input.trialDays ?? null);
      return answer;
    },
  });

  const firstRun = accountTool({
    name: 'accounts.first-run',
    title: "Create a self-hosted install's first Account",
    description:
      "The first-run page of a self-hosted install that holds no Account yet, on the install's own host: makes its first Agency Account from its name and the installer's email, its default Brand answering on the host this page is on, and the installer its Owner, signing in there with the password they choose here. It needs the install's setup token (setupToken: a long random value made with the install, never one a person chooses, so it is not guessed by trying; MADOS_SETUP_TOKEN in the install's settings, in selfhost/.env on a self-hosted install), so only whoever installed it can make the first Agency; without it, or with another, it is refused and nothing is made. Without a password it answers the Owner's invitation link once (never emailed or kept): open it to choose one. Once any Account exists, or where the install has no setup token, it answers as a page that does not exist.",
    input: z.object({
      name: z.string(),
      ownerEmail: z.string(),
      password: notAGuess(z.string()).optional(),
      setupToken: notAGuess(z.string()).optional(),
    }),
    output: Created.extend({
      next: z.string(),
      invitationLink: z.string().optional(),
    }),
    shownOnce: ['invitationLink'],
    tables: ['account_creations', 'accounts', 'brands'],
    actionClass: 'irreversible',
    undo: { none: 'An Account is not taken back once made; its Owner closes it.' },
    permission: { module: 'users', action: 'create' },
    principals: ['visitor'],
    visitor: { host: true, token: () => null },
    copy: NOT_COPIED,
    includes: SETS_UP,
    examples: [{ name: 'Northwind Digital', ownerEmail: 'pat@northwind.example', setupToken: 'setup-token-from-the-install-settings' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      if (setupToken === null) throw noSuchTool();
      if ((await one<{ open: boolean }>(db, 'SELECT accounts_first_run_open() AS open'))?.open !== true) throw noSuchTool();
      checkSetupToken(input.setupToken, setupToken);
      const name = accountName(input.name, 'name');
      const email = ownerEmail(input.ownerEmail, 'ownerEmail');
      const password = input.password === undefined ? undefined : newPassword(input.password, 'password');
      const made = await gate(() => one<{ made_account: string; made_brand: string }>(db, 'SELECT made_account, made_brand FROM accounts_first_run($1, $2)', [name, email]), noSuchTool);
      if (!made) throw new Error('accounts_first_run answered no row');
      const host = visitorHost(context);
      const takeHost =
        host !== null && !signupHosts.has(host)
          ? async (): Promise<void> => {
              await db.query('SELECT accounts_first_run_take_host()');
            }
          : undefined;
      const owner = password === undefined ? { email, answerLink: true } : { email, password };
      const { answer, link } = await setUp(context, { accountId: made.made_account, brandId: made.made_brand }, owner, 'first-run', takeHost);
      const next = `https://${answer.brand.host}/`;
      if (password !== undefined) return { ...answer, next };
      if (link === null) throw new ToolError({ code: 'internal', message: 'Invitation links are not set up on this server.' });
      return { ...answer, next, invitationLink: link };
    },
  });

  const signupCreate = accountTool({
    name: 'accounts.signup.create',
    title: 'Sign up with a card',
    description:
      "The one-page sign-up on our neutral host: makes the Account and starts its Plan in one call, with no password. It takes the business name, the name and email of whoever signs up (or identity, the proof auth.signup-identity.read gave of a Google or Microsoft sign-in's verified email), who the Account is for (kind, default agency), its currency (absent: US dollars; once the business has invoices, prices or payments it is never changed), time zone (a named one such as Europe/London; the Account's default and its own business's) and country (the one the browser names, such as GB), acceptTerms: true (the terms of service and privacy policy the host's Brand links to, and, when a card is given, saving it for the Plan's charges once its trial ends and for Wallet top-ups), the Plan (planId, one on offer; Free too), interval (month or year), acceptedPriceMicros (the price per period the page showed) and paymentMethodToken (from our payment provider's card fields; a paid Plan's trial takes a card, Free needs none). A card given is set up first, before anything is made: declined, it is refused at paymentMethodToken and nothing is made; when the bank asks for its own check, status check answers its page, nothing is made, and the same call again (a new Operation id, the same token) once it passed goes on. At most 10 cards an hour from one address and 5 for one email. Then the Account, its default Brand and its Owner are made, the Plan starts with the card on file (a paid Plan's free trial, taking its founding place; Free at once, with or without a card), and status created answers next: where the Owner lands signed in, once, within ten minutes. A price above acceptedPriceMicros (the founding places at the price shown went meanwhile) is refused at acceptedPriceMicros with the new price, and nothing is made. An email already in use makes nothing: status check-email, and that address is emailed an offer to sign in. A typed email answers status confirm-email instead of created: nobody is signed in until the link we email it is opened; an outside sign-in's is confirmed already. At most 5 sign-ups an hour from one address and 5 a day with one email. When accounts.signup.check gives a Turnstile prompt, supply a fresh proof in the Turnstile-Response header.",
    input: z.object({
      name: z.string(),
      accountName: z.string(),
      workspaceAddress: z.string().optional(),
      email: z.string(),
      kind: z.enum(['agency', 'single-business']).optional(),
      currency: Currency.optional(),
      timeZone: TimeZone.optional(),
      country: CountryCode.optional(),
      acceptTerms: z.boolean({ error: AGREE_TO_TERMS }).refine((agreed) => agreed, AGREE_TO_TERMS),
      planId: z.string().min(1).max(100).optional(),
      interval: z.enum(['month', 'year']).optional(),
      acceptedPriceMicros: z.number().int().nonnegative().optional(),
      paymentMethodToken: z.string().min(1).max(200).optional(),
      identity: z.string().min(1).max(4000).optional(),
    }),
    output: z.object({
      status: z.enum(['created', 'confirm-email', 'check', 'check-email']),
      email: z.string(),
      next: z.string().optional(),
      check: z.object({ url: z.string() }).optional(),
    }),
    shownOnce: ['next'],
    tables: ['account_signups', 'account_creations', 'accounts', 'brands', 'brand_settings', 'sub_accounts', 'client_settings'],
    actionClass: 'irreversible',
    undo: { none: 'An Account is not taken back once made; its Owner closes it.' },
    permission: { module: 'users', action: 'create' },
    principals: ['visitor'],
    visitor: { host: true, ...(options.turnstile ? { turnstile: true } : {}), token: () => null, mayCall: [SIGNUP_CARD, SIGNUP_EMAIL, SIGNUP_IDENTITY] },
    attemptLimits: [CARD_ADDRESS, CARD_EMAIL],
    copy: NOT_COPIED,
    includes: [SIGNUP_CARD, SIGNUP_IDENTITY, SIGNUP_EMAIL, ...SETS_UP, TRIAL, ACCOUNT_ZONE_SET],
    examples: [{ name: 'Pat', accountName: 'Northwind Digital', email: 'pat@northwind.example', acceptTerms: true, planId: 'agency', interval: 'month', acceptedPriceMicros: 99000000, paymentMethodToken: 'fake_pm_visa_4242' }],
    handler: async (input, context) => {
      const name = input.name.trim();
      if (name === '') throw invalid('name', 'Give your name.');
      const business = accountName(input.accountName, 'accountName');
      let email = ownerEmail(input.email, 'email');
      if (options.turnstile) {
        await signupHost(dbOf(context));
        await requireTurnstile(options.turnstile, context, 'signup');
      }
      const db = dbOf(context);
      const host = await signupHost(db);
      await chosenHost(input.workspaceAddress);
      let confirmed = false;
      let emailFrom = 'typed';
      if (input.identity !== undefined) {
        const proved = await nested<{ email: string; provider: string | null }>(context, SIGNUP_IDENTITY, { proof: input.identity });
        email = proved.email;
        confirmed = true;
        emailFrom = proved.provider ?? 'outside sign-in';
      }
      let card: { ref: string; brand: string; last4: string; expMonth: number; expYear: number } | null = null;
      if (input.paymentMethodToken !== undefined) {
        const address = context.clientAddress ?? null;
        if (address !== null) await context.attempts.count(CARD_ADDRESS, address);
        await context.attempts.count(CARD_EMAIL, email);
        const saved = await nested<{ card: typeof card; check?: { url: string } }>(context, SIGNUP_CARD, { paymentMethodToken: input.paymentMethodToken });
        if (saved.check) return { status: 'check' as const, email, check: saved.check };
        card = saved.card;
      }
      const address = context.clientAddress ?? null;
      const secret = randomBytes(32).toString('base64url');
      const started = await gate(() =>
        one<{ signup_id: string | null; in_use: boolean | null; retry_after: number | null }>(
          db,
          'SELECT signup_id, in_use, retry_after FROM accounts_signup_start($1, $2, $3, $4, $5, $6)',
          [email, name, business, address === null ? null : sha256(`account-signup\n${address}`), sha256(secret), input.kind ?? 'agency'],
        ),
      );
      if (started?.retry_after !== null && started?.retry_after !== undefined) {
        throw new ToolError({ code: 'quota_exceeded', message: `Too many sign-ups at once; try again in ${started.retry_after} seconds.`, retryAfterSeconds: started.retry_after });
      }
      if (!started?.signup_id) throw new Error('accounts_signup_start answered no sign-up');
      context.activity.event({ type: 'accounts.signup.started', schemaVersion: 1, subAccountId: null, data: { signupId: started.signup_id } });
      if (started.in_use === true) {
        const returnHost = await options.signupOwnerHost?.(context.tenant.accountId, email);
        await nested(context, SIGNUP_EMAIL, { to: email, accountName: business, host: returnHost ?? host });
        return { status: 'check-email' as const, email };
      }
      const made = await gate(() =>
        one<{ made_account: string; made_brand: string; owner_email: string; owner_name: string }>(db, 'SELECT made_account, made_brand, owner_email, owner_name FROM accounts_signup_verify($1)', [sha256(secret)]),
      );
      if (!made) throw new Error('accounts_signup_verify answered no row');
      const label = await chosenHost(input.workspaceAddress);
      let planId: string | null = null;
      const startPlan = async (): Promise<void> => {
        await claim(context, made.made_brand, label)();
        ({ planId } = await nested<{ planId: string | null }>(context, TRIAL, {
          ...(input.planId === undefined ? {} : { planId: input.planId }),
          ...(input.interval === undefined ? {} : { interval: input.interval }),
          ...(card === null ? {} : { card }),
          ...(input.acceptedPriceMicros === undefined ? {} : { acceptedPriceMicros: input.acceptedPriceMicros }),
        }));
      };
      const { answer, handover } = await setUp(
        context,
        { accountId: made.made_account, brandId: made.made_brand },
        { email: made.owner_email, password: randomBytes(32).toString('base64url'), passwordUnchosen: true, name: made.owner_name, ...(confirmed ? {} : { unconfirmed: true }), ...(handoverOf(context.operationId, made.made_account) ?? {}) },
        'signup',
        startPlan,
        null,
        () => ({ kind: input.kind ?? 'agency', planId, interval: planId === null ? null : (input.interval ?? 'month'), emailFrom, country: input.country ?? null, currency: input.currency ?? null, timeZone: input.timeZone ?? null }),
      );
      const agency = await settle(context, { currency: input.currency ?? null, country: input.country ?? null, zone: input.timeZone ?? null });
      if (!confirmed) return { status: 'confirm-email' as const, email: made.owner_email };
      const destination = (input.kind ?? 'agency') === 'agency' ? WELCOME_LANDING : agency?.operating_business_id ? `/s/${agency.operating_business_id}/home` : '/';
      const next = handover === null ? `https://${answer.brand.host}${destination}` : signInLink(answer.brand.host, destination, handover);
      return { status: 'created' as const, email: made.owner_email, next };
    },
    answerReplay: async (saved, context) => {
      if (saved.status !== 'created') return saved;
      const made = await options.signupMade?.(context.tenant.accountId, saved.email);
      if (!made) return saved;
      const destination = made.kind === 'agency' ? WELCOME_LANDING : '/';
      return { ...saved, next: signInLink(made.host, destination, made.fresh ? (handoverOf(context.operationId, made.id)?.handover ?? null) : null) };
    },
  });

  const signupCheck = accountTool({
    name: 'accounts.signup.check',
    title: 'Read the sign-up page',
    description:
      "What the sign-up page on a sign-up host shows first, with token 'host': the Plans on offer (billing.signup.plans: each one's price, the founding price its next place pays and how many founding places are left), where our payment provider's card fields are, the browser's wallets it offers on the page itself (wallets: Apple Pay, Google Pay; null for none), and the Turnstile widget settings if the install requires a visitor check. Carry the returned Visitor-Session and a fresh Turnstile-Response header when calling accounts.signup.create. Any other token answers gone: sign-up has no emailed link.",
    input: z.object({ token: z.string().min(1).max(200) }),
    output: z.object({
      status: z.enum(['valid', 'gone']),
      turnstile: TurnstilePrompt.optional(),
      plans: z.array(z.record(z.string(), z.unknown())).optional(),
      cardFields: z.string().nullable().optional(),
      wallets: z.object({ script: z.string(), key: z.string() }).nullable().optional(),
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'users', action: 'create' },
    principals: ['visitor'],
    visitor: { host: true, token: () => null, mayCall: [SIGNUP_PLANS] },
    includes: [SIGNUP_PLANS],
    examples: [{ token: 'host' }],
    handler: async (input, context) => {
      await signupHost(dbOf(context));
      if (input.token !== 'host') return { status: 'gone' as const };
      const { plans, cardFields, wallets } = await nested<{ plans: Record<string, unknown>[]; cardFields: string | null; wallets: { script: string; key: string } | null }>(context, SIGNUP_PLANS, {});
      return { status: 'gone' as const, plans, cardFields, wallets, ...(options.turnstile ? { turnstile: visitorPrompt(options.turnstile, context, 'signup') } : {}) };
    },
  });

  return [checkAddress, listForOperators, create, firstRun, signupCreate, signupCheck];
}
