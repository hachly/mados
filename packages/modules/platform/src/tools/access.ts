// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { AppReachRefused, putAppReach, revokeAppReach, secrets } from '@mados/db';
import { markGrantRevoked } from '@mados/engine';
import { allows, builtInRole, findRole, missingRights, normaliseRights, wideningReason, type BuiltInRole, type Role } from '@mados/roles';
import { rightInWords, ToolError, kept, toolName, type AnyTool, type RoleAction, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import { normaliseEmail, sendLimitMayHold } from '@mados/shared';
import { readSetting, writeSetting } from '../settings.ts';
import { phonesOf } from './people.ts';
import { DELIVERY, SIGNING_SECRET, SUBSCRIPTION, WEBHOOK_EVENTS, subscriberReader, type DeliveryData, type SubscriptionData } from '../webhooks.ts';
import { grantSpentSql } from '../grant-spent.ts';
import { IN_LIVE_PLACE, create, find, findHere, list, save, type PlatformObject } from '../store.ts';
import { notifyNow } from './notifications.ts';
import {
  EXAMPLE_ID,
  Id,
  Instant,
  PEOPLE,
  Scope,
  actingUser,
  dbOf,
  derivedId,
  forbidden,
  hash,
  invalid,
  isHttps,
  may,
  omit,
  notFound,
  one,
  platformTool,
  requireUser,
  roleHere,
  rows,
  secret,
  txOf,
} from '../util.ts';

const PERMISSIONS = { kind: 'keys-permissions-payments' } as const;
const LIVE_NOTE = 'A Live AI agent sends only to the Contact it is talking to, at what is stored for them, whatever the Send limit.';

interface StoredAddresses {
  email?: unknown;
  phone?: unknown;
  emails?: unknown;
  phones?: unknown;
}

function addressesOf(held: StoredAddresses): string[] {
  const values = (list: unknown): unknown[] => (Array.isArray(list) ? list.map((v: unknown) => (v !== null && typeof v === 'object' ? (v as { value?: unknown }).value : v)) : []);
  return [held.email, held.phone, ...values(held.emails), ...values(held.phones)].filter((v): v is string => typeof v === 'string' && v.trim() !== '').map(addressKey);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const addressKey = (address: string): string => normaliseEmail(address) ?? address.trim();
const Currency = z.string().regex(/^[A-Z]{3}$/);
const Money = z.object({ amountMicros: z.number().int(), currency: Currency });
const Action = z.enum(['view', 'create', 'edit', 'delete', 'export', 'send', 'publish', 'refund', 'manage-settings']);
const Rights = z.record(z.string(), z.array(Action));
const SensitiveKind = z.enum(['bulk-export', 'bulk-send', 'bulk-delete', 'permanent', 'keys-permissions-payments']);

async function reachable(context: ToolContext): Promise<string[]> {
  return (await rows<{ id: string }>(dbOf(context), 'SELECT id FROM sub_accounts WHERE account_id = tenancy.account_id() AND id = ANY ((SELECT tenancy.sub_account_ids())::uuid[])')).map((r) => r.id);
}

async function userReachesWholeAccount(context: ToolContext): Promise<boolean> {
  const user = actingUser(context.tenant);
  if (user === null) return false;
  return (await one(dbOf(context), "SELECT 1 FROM users WHERE account_id = tenancy.account_id() AND id = $1 AND reach = 'all'", [user])) !== undefined;
}

export async function reachesWholeAccount(context: ToolContext): Promise<boolean> {
  const { principal } = context.tenant;
  if (principal.kind !== 'app') return userReachesWholeAccount(context);
  const own = await one<{ whole: boolean }>(
    dbOf(context),
    "SELECT data->'subAccountIds' IS NULL OR data->'subAccountIds' = 'null'::jsonb AS whole FROM platform_objects WHERE account_id = tenancy.account_id() AND id = $1 AND kind IN ('key', 'app') AND deleted_at IS NULL",
    [principal.id],
  );
  return own?.whole === true;
}

async function reachOfNew(context: ToolContext, named: readonly string[] | undefined): Promise<string[] | null> {
  const reach = await reachable(context);
  if (named !== undefined) {
    if (named.some((id) => !reach.includes(id))) throw notFound();
    return [...named];
  }
  if (context.tenant.subAccountId !== null) return [context.tenant.subAccountId];
  return (await userReachesWholeAccount(context)) ? null : reach;
}

async function holdReach(write: () => Promise<void>): Promise<void> {
  try {
    await write();
  } catch (err) {
    if (!(err instanceof AppReachRefused)) throw err;
    throw forbidden(`${err.message.charAt(0).toUpperCase()}${err.message.slice(1)}.`);
  }
}

function refuseBeyond(role: Role | null, rights: Record<string, readonly RoleAction[]>, what: string): void {
  if (role === null) throw forbidden(`Only a User with a Role here may give ${what}.`);
  const missing = missingRights(role, normaliseRights(rights));
  if (missing.length > 0) throw forbidden(`You may not give ${what} beyond your own Role: ${missing.map((m) => rightInWords(m.module, m.action)).join(', ')}.`);
}

async function refuseWiderSight(context: ToolContext, key: KeyData): Promise<void> {
  const tx = txOf(context);
  const cap = key.cappedByRoleId ? await findRole(tx, { roleId: key.cappedByRoleId }) : null;
  const sees = { rights: {}, onlyAssigned: cap?.onlyAssigned ?? false, hiddenFields: cap?.hiddenFields ?? [] };
  const theirs = await rows<{ built_in: BuiltInRole | null; role_id: string | null }>(
    dbOf(context),
    'SELECT built_in, role_id::text AS role_id FROM sub_account_user_roles WHERE account_id = tenancy.account_id() AND user_id = $1 AND ($2::uuid[] IS NULL OR sub_account_id = ANY ($2::uuid[]))',
    [requireUser(context.tenant), key.subAccountIds],
  );
  const held: (Role | null)[] = [await roleHere(context)];
  for (const r of theirs) held.push(r.built_in !== null ? builtInRole(r.built_in) : r.role_id !== null ? await findRole(tx, { roleId: r.role_id }) : null);
  for (const role of held) {
    const reason = role === null ? 'you hold no Role here' : wideningReason(sees, role);
    if (reason !== null) throw forbidden(`You cannot rotate this key, as it sees more than your Role does: ${reason}.`);
  }
}

const GRANT = 'grant';
interface GrantData {
  sponsorId: string;
  clientId: string;
  subAccountIds: string[];
  access: 'read-draft' | 'full';
  withoutTools: string[];
  spendingCap: { amountMicros: number; currency: string } | null;
  expiresAt: string | null;
  sendLimit: 'inherit' | 'on' | 'off';
  status: 'active' | 'revoked' | 'ended';
  tools?: string[];
  accountScope?: boolean;
  heldSince?: string;
}
const Grant = z.object({
  id: Id,
  sponsorId: Id,
  clientId: z.string(),
  subAccountIds: z.array(Id),
  access: z.enum(['read-draft', 'full']),
  withoutTools: z.array(z.string()),
  spendingCap: Money.nullable(),
  spent: Money,
  expiresAt: Instant.nullable(),
  sendLimit: z.enum(['inherit', 'on', 'off']),
  status: z.enum(['active', 'expired', 'revoked', 'ended']),
  tools: z.array(z.string()).nullable(),
  accountScope: z.boolean(),
  heldSince: Instant.nullable().optional(),
});

function grantStatus(g: PlatformObject<GrantData>, now: number): z.output<typeof Grant>['status'] {
  const expired = g.data.status === 'active' && g.data.expiresAt !== null && Date.parse(g.data.expiresAt) <= now;
  return expired ? 'expired' : g.data.status;
}

async function grantsOut(context: ToolContext, grants: readonly PlatformObject<GrantData>[]): Promise<z.output<typeof Grant>[]> {
  const spent = new Map(
    grants.length === 0
      ? []
      : (
          await rows<{ grant_id: string; spent: string }>(
            dbOf(context),
            grantSpentSql('account_id = tenancy.account_id() AND grant_id = ANY ($1::text[])', 'NULL::uuid'),
            [grants.map((g) => g.id)],
          )
        ).map((r) => [r.grant_id, Number(r.spent)]),
  );
  return grants.map((g) => {
    return {
      id: g.id,
      ...omit(g.data as GrantData & { spent?: unknown }, 'spent'),
      spent: { amountMicros: Math.max(0, spent.get(g.id) ?? 0), currency: g.data.spendingCap?.currency ?? 'USD' },
      tools: g.data.tools ?? null,
      accountScope: g.data.accountScope === true,
      status: grantStatus(g, context.now()),
      heldSince: g.data.heldSince ?? null,
    };
  });
}

async function grantOut(context: ToolContext, g: PlatformObject<GrantData>): Promise<z.output<typeof Grant>> {
  const [out] = await grantsOut(context, [g]);
  if (out === undefined) throw new Error('grantsOut answered no Grant for one');
  return out;
}

function grantReaches(g: PlatformObject<GrantData>, here: string | null): boolean {
  return here === null || g.data.accountScope === true || g.subAccountId === here || g.data.subAccountIds.includes(here);
}

async function refuseWiderTools(context: ToolContext, catalog: () => readonly AnyTool[], tools: readonly string[]): Promise<void> {
  const known = new Map(catalog().map((tool) => [tool.name, tool]));
  const fields: { path: string; message: string }[] = [];
  for (const [n, name] of tools.entries()) {
    const tool = known.get(name);
    if (tool === undefined) fields.push({ path: `tools.${n}`, message: `${name} is not a tool.` });
    else if (!(await may(context, tool.permission.module, tool.permission.action))) {
      fields.push({ path: `tools.${n}`, message: `${name} needs the right to ${rightInWords(tool.permission.module, tool.permission.action)}, which your Role does not allow.` });
    }
  }
  if (fields.length === 0) return;
  const names = fields.map((f) => tools[Number(f.path.slice('tools.'.length))]).join(', ');
  throw new ToolError({ code: 'invalid_input', message: `A Grant cannot be wider than your own rights: ${names} ${fields.length === 1 ? 'is' : 'are'} beyond them.`, fields });
}

async function visibleGrant(context: ToolContext, id: string, lock = false): Promise<PlatformObject<GrantData>> {
  const g = await findHere<GrantData>(context, GRANT, id, { lock });
  const here = context.tenant.subAccountId;
  if (!g || !grantReaches(g, here)) throw notFound();
  return g;
}

async function isAdminHere(context: ToolContext): Promise<boolean> {
  return may(context, 'users', 'manage-settings');
}

const KEY = 'key';
interface KeyData {
  name: string;
  kind: 'master' | 'scoped';
  subAccountIds: string[] | null;
  rights: Record<string, RoleAction[]> | null;
  sensitive: z.infer<typeof SensitiveKind>[];
  lastFour: string;
  secretHash: string;
  previousSecretHash: string | null;
  previousValidUntil: string | null;
  apiVersion: string;
  expiresAt: string | null;
  createdBy: string;
  approvedBy?: string;
  cappedByRoleId?: string | null;
  cappedByBuiltIn?: BuiltInRole | null;
  approvedIn?: string;
  status: 'active' | 'revoked' | 'stopped';
  heldSince?: string;
}
const Key = z.object({
  id: Id,
  name: z.string(),
  kind: z.enum(['master', 'scoped']),
  subAccountIds: z.array(Id).nullable(),
  rights: Rights.nullable(),
  sensitive: z.array(SensitiveKind),
  lastFour: z.string().length(4),
  apiVersion: z.string(),
  expiresAt: Instant.nullable(),
  createdBy: Id,
  status: z.enum(['active', 'expired', 'revoked', 'stopped']),
  heldSince: Instant.nullable().optional(),
});
const API_VERSION = '2026-11-01';

function keyOut(k: PlatformObject<KeyData>, now: number) {
  const expired = k.data.status === 'active' && k.data.expiresAt !== null && Date.parse(k.data.expiresAt) <= now;
  return {
    id: k.id,
    name: k.data.name,
    kind: k.data.kind,
    subAccountIds: k.data.subAccountIds,
    rights: k.data.rights,
    sensitive: k.data.sensitive,
    lastFour: k.data.lastFour,
    apiVersion: k.data.apiVersion,
    expiresAt: k.data.expiresAt,
    createdBy: k.data.createdBy,
    status: expired ? ('expired' as const) : k.data.status,
    heldSince: k.data.heldSince ?? null,
  };
}

const DEVELOPER_APP = 'developer-app';
interface DeveloperAppData {
  clientId: string;
  clientSecretHash: string;
  name: string;
  redirectUris: string[];
  scopes: string[];
  webhookUrl: string | null;
  uninstallUrl: string | null;
  installsOn: 'sub-account' | 'account' | 'both';
  listing: 'private' | 'in-review' | 'listed' | 'unlisted';
  brandId?: string | null;
}
const DeveloperApp = z.object({
  id: Id,
  clientId: z.string(),
  name: z.string(),
  redirectUris: z.array(z.string()),
  scopes: z.array(Scope),
  webhookUrl: z.string().nullable(),
  uninstallUrl: z.string().nullable(),
  installsOn: z.enum(['sub-account', 'account', 'both']),
  listing: z.enum(['private', 'in-review', 'listed', 'unlisted']),
});
function developerAppOut(d: PlatformObject<DeveloperAppData>) {
  return { id: d.id, ...omit(omit(d.data, 'clientSecretHash'), 'brandId') };
}

const INSTALLABLE = 'marketplace.apps.installable';

interface Installable {
  blocked: boolean;
  reason?: string | null;
  listing: { name: string; scopes: string[]; accountId: string } | null;
}

const APP = 'app';
interface AppData {
  name: string;
  kind: 'oauth' | 'marketplace' | 'automation';
  developerAppId: string;
  subAccountIds: string[] | null;
  installedBy: string;
  approvedBy?: string;
  cappedByRoleId: string | null;
  cappedByBuiltIn?: BuiltInRole | null;
  approvedIn?: string;
  scopes: string[];
  status: 'active' | 'needs-approval' | 'uninstalled';
  credentialHash: string;
  developerAccountId?: string;
  asked?: string[];
}

function cappedBy(role: Role | null, context: ToolContext): { cappedByRoleId: string | null; cappedByBuiltIn: BuiltInRole | null; approvedIn: string } {
  return { cappedByRoleId: role?.id ?? null, cappedByBuiltIn: role?.builtIn ?? null, approvedIn: context.tenant.accountId };
}
const App = z.object({
  id: Id,
  name: z.string(),
  kind: z.enum(['key', 'oauth', 'marketplace', 'automation']),
  developerAppId: Id.nullable(),
  subAccountIds: z.array(Id).nullable(),
  installedBy: Id,
  cappedByRoleId: Id.nullable(),
  scopes: z.array(Scope),
  status: z.enum(['active', 'needs-approval', 'uninstalled']),
});
function appOut(a: PlatformObject<AppData>) {
  return { id: a.id, ...omit(omit(a.data, 'credentialHash'), 'cappedByBuiltIn') };
}
function keyAsApp(k: PlatformObject<KeyData>) {
  const scopes = [
    ...Object.entries(k.data.rights ?? {}).flatMap(([module, actions]) => actions.map((action) => `${module}.${action}`)),
    ...k.data.sensitive.map((kind) => `sensitive.${kind}`),
  ];
  return {
    id: k.id,
    name: k.data.name,
    kind: 'key' as const,
    developerAppId: null,
    subAccountIds: k.data.subAccountIds,
    installedBy: k.data.createdBy,
    cappedByRoleId: k.data.cappedByRoleId ?? null,
    scopes,
    status: k.data.status === 'revoked' ? ('uninstalled' as const) : ('active' as const),
  };
}

const SCOPE_TITLES: Record<string, string> = { view: 'See', create: 'Add', edit: 'Change', delete: 'Delete', export: 'Export', send: 'Send', publish: 'Publish', refund: 'Refund', 'manage-settings': 'Manage settings of' };
function screenOf(scopes: readonly string[]) {
  return scopes.map((scope) => {
    const [module = '', action = ''] = scope.split('.');
    const sensitive = module === 'sensitive';
    return { scope, title: sensitive ? `A Sensitive action: ${action.replace(/-/g, ' ')}` : `${SCOPE_TITLES[action] ?? action} ${module.replace(/-/g, ' ')}`, sensitive };
  });
}

function scopesBeyond(role: Role | null, scopes: readonly string[]): string[] {
  return scopes.filter((scope) => {
    const [module = '', action = ''] = scope.split('.');
    if (role === null) return true;
    if (module === 'sensitive') return role.builtIn !== 'owner' && role.builtIn !== 'admin';
    return !(Action.options as readonly string[]).includes(action) || !allows(role, module, action as RoleAction);
  });
}

const Subscription = z.object({ id: Id, appId: Id, events: z.array(z.string()), url: z.string(), version: z.string(), status: z.enum(['active', 'failing']) });
function subscriptionOut(s: PlatformObject<SubscriptionData>) {
  const { appId, events, url, version, status } = s.data;
  return { id: s.id, appId, events, url, version, status };
}

export function accessTools(options: { catalog: () => readonly AnyTool[] }): AnyTool[] {
  const grantCreate = platformTool({
    name: 'grants.create',
    title: 'Give an assistant a Grant',
    description:
      "Gives an outside assistant (by its client) a Grant to act for you: which Sub-accounts (or, from Account scope, the whole Account: accountScope), read and draft or full access, a spending cap, an expiry and the Send limit. It is never wider than your own rights, and you can narrow or revoke it at any time.",
    input: z.object({
      clientId: z.string().min(1),
      subAccountIds: z.array(Id).optional(),
      accountScope: z.boolean().optional(),
      access: z.enum(['read-draft', 'full']).optional(),
      spendingCap: Money.optional(),
      expiresAt: Instant.optional(),
      sendLimit: z.enum(['inherit', 'on', 'off']).optional(),
      tools: z.array(toolName()).min(1).optional(),
    }),
    output: Grant,
    tables: ['platform_objects'],
    actionClass: 'reversible',
    sensitive: PERMISSIONS,
    permission: { module: 'contacts', action: 'view' },
    examples: [{ clientId: 'https://assistant.example/client-metadata.json' }],
    handler: async (input, context) => {
      const sponsorId = requireUser(context.tenant);
      const reach = await reachable(context);
      const accountScope = input.accountScope === true;
      if (accountScope && context.tenant.subAccountId !== null) throw invalid('accountScope', 'A Grant for the whole Account is given from Account scope.');
      if (accountScope && input.subAccountIds !== undefined) throw invalid('subAccountIds', 'A Grant for the whole Account reaches every Sub-account you reach; leave out subAccountIds, or leave out accountScope to name them.');
      const wanted = input.subAccountIds ?? (context.tenant.subAccountId === null ? reach : [context.tenant.subAccountId]);
      if (wanted.some((id) => !reach.includes(id))) throw notFound();
      if (input.expiresAt !== undefined && Date.parse(input.expiresAt) <= context.now()) throw invalid('expiresAt', `${input.expiresAt} is in the past.`);
      if (input.tools !== undefined) await refuseWiderTools(context, options.catalog, input.tools);
      const made = await create<GrantData>(context, {
        kind: GRANT,
        userId: sponsorId,
        data: {
          sponsorId,
          clientId: input.clientId,
          subAccountIds: [...new Set(wanted)],
          access: input.access ?? 'read-draft',
          withoutTools: [],
          spendingCap: input.spendingCap ?? null,
          expiresAt: input.expiresAt ?? null,
          sendLimit: input.sendLimit ?? 'inherit',
          status: 'active',
          ...(input.tools === undefined ? {} : { tools: [...new Set(input.tools)] }),
          ...(accountScope ? { accountScope: true } : {}),
        },
      });
      return grantOut(context, made);
    },
  });

  const grantList = platformTool({
    name: 'grants.list',
    title: 'List Grants',
    description: "Your own Grants; an Admin also sees every Grant in the Sub-account. Each says what it reaches, what it spent and when it expires.",
    input: z.object({ userId: Id.optional() }),
    output: z.object({ grants: z.array(Grant) }),
    tables: [],
    actionClass: 'read',
    principals: PEOPLE,
    permission: { module: 'contacts', action: 'view' },
    examples: [{}],
    handler: async (input, context) => {
      const me = requireUser(context.tenant);
      const admin = await isAdminHere(context);
      const here = context.tenant.subAccountId;
      const all = await list<GrantData>(dbOf(context), GRANT, IN_LIVE_PLACE);
      const grants = all
        .filter((g) => grantReaches(g, here))
        .filter((g) => (admin ? true : g.data.sponsorId === me))
        .filter((g) => input.userId === undefined || g.data.sponsorId === input.userId);
      return { grants: await grantsOut(context, grants) };
    },
  });

  const grantGet = platformTool({
    name: 'grants.get',
    title: 'Read a Grant',
    description: "One Grant: what it reaches, its tools, what it spent and when it expires. Your own; an Admin's, any in the Sub-account; an agent's, the Grant it acts on.",
    input: z.object({ id: Id }),
    output: Grant,
    tables: [],
    actionClass: 'read',
    principals: ['user', 'connected-assistant', 'in-app-assistant', 'routine'],
    permission: { module: 'contacts', action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const g = await visibleGrant(context, input.id);
      const { principal } = context.tenant;
      const sees = principal.id === g.id || g.data.sponsorId === actingUser(context.tenant) || (await isAdminHere(context));
      if (!sees) throw notFound();
      return grantOut(context, g);
    },
  });

  const grantStateIn = (scope: 'sub-account' | 'account') =>
    platformTool({
      name: scope === 'account' ? 'grants.account.state' : 'grants.state',
      title: scope === 'account' ? "Read whether an Account's Grant stands" : 'Read whether a Grant stands',
      description:
        scope === 'account'
          ? "For the platform's own jobs at Account scope (an Account's Routine at its time): one Grant of the Account, with its status (active, expired, revoked, or ended with its User), its tools and its spending cap."
          : "For the platform's own jobs: one Grant of the Sub-account, with its status (active, expired, revoked, or ended with its User), its tools and its spending cap.",
      input: z.object({ id: Id }),
      output: Grant,
      tables: [],
      actionClass: 'read',
      scope,
      principals: ['system'],
      permission: { module: 'contacts', action: 'view' },
      examples: [{ id: EXAMPLE_ID }],
      handler: async (input, context) => grantOut(context, await visibleGrant(context, input.id)),
    });

  const grantUpdate = platformTool({
    name: 'grants.update',
    title: 'Narrow a Grant',
    description:
      'Narrows one of your Grants: takes tools or Sub-accounts out of it (naming Sub-accounts on a Grant for the whole Account leaves it those alone, no longer at Account scope), lowers its spending cap or changes its Send limit. A Grant never gains anything.',
    input: z.object({ id: Id, withoutTools: z.array(z.string()).optional(), subAccountIds: z.array(Id).optional(), spendingCap: Money.optional(), sendLimit: z.enum(['inherit', 'on', 'off']).optional() }),
    output: Grant,
    tables: ['platform_objects'],
    actionClass: 'reversible',
    sensitive: PERMISSIONS,
    principals: PEOPLE,
    permission: { module: 'contacts', action: 'view' },
    examples: [{ id: EXAMPLE_ID, withoutTools: ['conversations.send'] }],
    handler: async (input, context) => {
      const me = requireUser(context.tenant);
      const g = await visibleGrant(context, input.id, true);
      if (g.data.sponsorId !== me) throw forbidden("You may change only your own Grants, not another User's.");
      const status = grantStatus(g, context.now());
      if (status !== 'active') throw invalid('id', `This Grant is ${status}; connect the assistant again instead.`);
      if (input.subAccountIds && input.subAccountIds.some((id) => !g.data.subAccountIds.includes(id))) throw invalid('subAccountIds', 'That widens the Grant; a Grant can only lose Sub-accounts.');
      const withoutTools = input.withoutTools ? [...new Set([...g.data.withoutTools, ...input.withoutTools])].sort() : g.data.withoutTools;
      if (input.spendingCap && g.data.spendingCap && input.spendingCap.amountMicros > g.data.spendingCap.amountMicros) throw invalid('spendingCap', 'That raises the spending cap; a Grant can only be narrowed.');
      const scoped = input.subAccountIds !== undefined ? {} : g.data.accountScope === true ? { accountScope: true } : {};
      const next = {
        ...omit(g.data, 'accountScope'),
        ...scoped,
        withoutTools,
        subAccountIds: input.subAccountIds ?? g.data.subAccountIds,
        spendingCap: input.spendingCap ?? g.data.spendingCap,
        sendLimit: input.sendLimit ?? g.data.sendLimit,
      };
      const saved = await save(context, g, next);
      return saved === g ? kept(context, await grantOut(context, saved)) : grantOut(context, saved);
    },
  });

  const grantRevoke = platformTool({
    name: 'grants.revoke',
    endsAccess: { journaled: 'grants.revoked' },
    title: 'Revoke a Grant',
    description: "Revokes a Grant at once: the assistant's next call is refused. You may revoke your own; an Admin may revoke any in their Sub-account, and its User is told.",
    input: z.object({ id: Id }),
    output: Grant,
    tables: ['platform_objects'],
    actionClass: 'irreversible',
    principals: PEOPLE,
    permission: { module: 'contacts', action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const me = requireUser(context.tenant);
      const g = await visibleGrant(context, input.id, true);
      if (g.data.sponsorId !== me && !(await isAdminHere(context))) throw forbidden("You may revoke only your own Grants, unless you are an Admin of its Sub-account.");
      if (g.data.status !== 'active') return kept(context, await grantOut(context, g));
      const saved = await save(context, g, { ...g.data, status: 'revoked' as const });
      await markGrantRevoked(dbOf(context), g.id);
      context.activity.event({ type: 'grants.revoked', schemaVersion: 1, data: { grantId: g.id } });
      await notifyNow(context, g.data.sponsorId, 'grant.revoked', 'An assistant lost its access', `The Grant for ${g.data.clientId} was revoked.`);
      return grantOut(context, saved);
    },
  });

  const grantConfirm = platformTool({
    name: 'grants.confirm',
    title: 'Confirm a Grant after a restore',
    description:
      "Lets one of your Grants act again after a restore paused it: we restored your data after an outage and could not prove every revocation was kept, so assistants connected before it wait until their User confirms them. Revoke it instead if the assistant should not act.",
    input: z.object({ id: Id }),
    output: Grant,
    tables: ['platform_objects'],
    actionClass: 'irreversible',
    sensitive: PERMISSIONS,
    principals: PEOPLE,
    permission: { module: 'contacts', action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const me = requireUser(context.tenant);
      const g = await visibleGrant(context, input.id, true);
      if (g.data.sponsorId !== me) throw forbidden('Only the User who connected the assistant may confirm its Grant.');
      if (g.data.heldSince === undefined || g.data.status !== 'active') return kept(context, await grantOut(context, g));
      const saved = await save(context, g, omit(g.data, 'heldSince'));
      return grantOut(context, saved);
    },
  });

  const NOTE = 'When the Send limit is on, an agent run started on one Record reads only that Record and sends only to its stored addresses and the Sub-account’s Users; anything else waits for a person. Turn it on when agents run unattended.';

  async function sendLimits(context: ToolContext, grantId: string | undefined) {
    const db = dbOf(context);
    const { accountId, subAccountId } = context.tenant;
    const accountRead = await readSetting(db, accountId, null, 'send-limit');
    const account = accountRead.value === 'on' ? ('on' as const) : ('off' as const);
    let subAccount: 'on' | 'off' | null = null;
    if (subAccountId !== null) {
      const own = await find<{ value: string }>(db, 'setting', derivedId('setting', accountId, subAccountId, 'send-limit'));
      subAccount = own?.data.value === 'on' ? 'on' : 'off';
    }
    let grant: 'on' | 'off' | null = null;
    if (grantId !== undefined) {
      const g = await visibleGrant(context, grantId);
      grant = g.data.sendLimit === 'inherit' ? null : g.data.sendLimit;
    }
    const effective = account === 'on' || subAccount === 'on' || grant === 'on' ? ('on' as const) : ('off' as const);
    return { account, subAccount, grant, effective };
  }

  const limitSet = platformTool({
    name: 'send-limits.set',
    title: 'Set the Send limit',
    description: 'Turns the Send limit on or off for the Account (from Account scope), this Sub-account, or one Grant. It is off by default; when it is on anywhere above an agent, it applies to that agent.',
    input: z.object({ limit: z.string(), grantId: Id.optional() }),
    output: z.object({ level: z.enum(['account', 'sub-account', 'grant']), limit: z.enum(['on', 'off']), effective: z.enum(['on', 'off']), note: z.string() }),
    tables: ['platform_objects'],
    actionClass: 'reversible',
    sensitive: PERMISSIONS,
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [{ limit: 'on' }, { limit: 'off' }, { limit: 'on' }],
    handler: async (input, context) => {
      if (input.limit !== 'on' && input.limit !== 'off') throw invalid('limit', 'The Send limit is either on or off.');
      const limit: 'on' | 'off' = input.limit === 'on' ? 'on' : 'off';
      if (input.grantId !== undefined) {
        const g = await visibleGrant(context, input.grantId, true);
        if (g.data.sponsorId !== actingUser(context.tenant) && !(await isAdminHere(context))) throw forbidden("You may change only your own Grants' Send limit.");
        const saved = await save(context, g, { ...g.data, sendLimit: limit });
        if (saved === g) context.activity.keep();
        return { level: 'grant' as const, limit, effective: (await sendLimits(context, input.grantId)).effective, note: NOTE };
      }
      await writeSetting(context, 'send-limit', limit);
      const level = context.tenant.subAccountId === null ? ('account' as const) : ('sub-account' as const);
      return { level, limit, effective: (await sendLimits(context, undefined)).effective, note: NOTE };
    },
  });

  const limitGet = platformTool({
    name: 'send-limits.get',
    title: 'Read the Send limit',
    description: "The Send limit of the Account, this Sub-account and, when named, one Grant, and the one in force.",
    input: z.object({ grantId: Id.optional() }),
    output: z.object({ account: z.enum(['on', 'off']), subAccount: z.enum(['on', 'off']).nullable(), grant: z.enum(['on', 'off']).nullable(), effective: z.enum(['on', 'off']), note: z.string() }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'contacts', action: 'view' },
    examples: [{}],
    handler: async (input, context) => ({ ...(await sendLimits(context, input.grantId)), note: NOTE }),
  });

  async function usersAddresses(context: ToolContext): Promise<Set<string>> {
    const db = dbOf(context);
    const users = await rows<{ id: string; email: string }>(
      db,
      `SELECT u.id, u.email FROM users u
        WHERE u.account_id = tenancy.account_id() AND u.deactivated_at IS NULL
          AND (u.reach = 'all' OR EXISTS (SELECT 1 FROM user_reach r WHERE r.account_id = u.account_id AND r.user_id = u.id AND r.sub_account_id = $1::uuid))`,
      [context.tenant.subAccountId],
    );
    const phones = await phonesOf(db, users.map((u) => u.id));
    return new Set([...users.map((u) => addressKey(u.email)), ...[...phones.values()].map(addressKey)]);
  }

  async function addressesAtStart(context: ToolContext, run: { recordId: string; at: string }): Promise<string[]> {
    type Held = StoredAddresses | null;
    const db = dbOf(context);
    const lines = (since: boolean) =>
      one<{ before: Held; after: Held }>(
        db,
        `SELECT l.before, l.after FROM activity_log_lines l JOIN activity_log e ON e.account_id = l.account_id AND e.id = l.entry_id
          WHERE l.account_id = tenancy.account_id() AND l.sub_account_id = $1 AND l.record_kind = 'contact' AND l.record_id = $2 AND l.after ? 'email'
            AND ${since ? 'e.at > $3::timestamptz ORDER BY e.at, e.id, l.line' : 'e.at <= $3::timestamptz ORDER BY e.at DESC, e.id DESC, l.line DESC'} LIMIT 1`,
        [context.tenant.subAccountId, run.recordId, run.at],
      );
    const first = await lines(true);
    const held: Held = first ? (first.before ?? first.after) : ((await lines(false))?.after ?? null);
    if (held === null) return first ? [] : addressesNow(context, run.recordId);
    return addressesOf(held);
  }

  async function addressesNow(context: ToolContext, contactId: string): Promise<string[]> {
    const now = await context.tools.call('contacts.get', { id: contactId });
    return now.ok ? addressesOf(now.data as StoredAddresses) : [];
  }

  async function grantLimit(context: ToolContext): Promise<'on' | 'off' | null> {
    const { kind, id } = context.tenant.principal;
    const grantId = context.grantId ?? (kind === 'workflow-ai-step' || !UUID.test(id) ? undefined : id);
    if (grantId === undefined) return null;
    try {
      return (await sendLimits(context, grantId)).grant;
    } catch (error) {
      if (!(error instanceof ToolError && error.body.code === 'not_found')) throw error;
      return context.grantId === undefined ? null : 'on';
    }
  }

  const limitCheck = platformTool({
    name: 'send-limits.check',
    title: 'Check a send against the Send limit',
    description:
      "Whether the Send limit holds a send for a person, naming the destinations outside it. It holds only an agent's sends (and a workflow an agent published), while the Account's, the Sub-account's or its Grant's limit is on: then a send goes without a person only to the Sub-account's Users and, for a run started on a Record, to that Record's stored addresses as they were when the run started. An AI agent, whatever the limit, sends only to the Contact it is talking to, at what is stored for them.",
    input: z.object({
      to: z.array(z.string().trim().min(1)).max(1000).default([]),
      handleOf: Id.optional(),
    }),
    output: z.object({ holds: z.boolean(), outside: z.array(z.string()), note: z.string() }),
    tables: [],
    actionClass: 'read',
    scope: 'sub-account',
    permission: { module: 'contacts', action: 'view' },
    includes: ['contacts.get'],
    examples: [{ to: ['ada@example.com'] }],
    handler: async (input, context) => {
      const { principal, talkingTo, startedOn } = context.tenant;
      const judged = (allowed: ReadonlySet<string>, contact: string | undefined, note: string) => {
        const outside = [...new Set(input.to.filter((to) => !allowed.has(addressKey(to))))];
        if (input.handleOf !== undefined && input.handleOf !== contact) outside.push(`the Channel handle of Contact ${input.handleOf}`);
        return { holds: outside.length > 0, outside, note };
      };
      if (principal.kind === 'live-ai-agent') return judged(new Set(talkingTo === undefined ? [] : await addressesNow(context, talkingTo)), talkingTo, LIVE_NOTE);
      const none = { holds: false, outside: [], note: NOTE };
      if (!sendLimitMayHold(context.tenant, context.grantId)) return none;
      const here = await sendLimits(context, undefined);
      const grant = await grantLimit(context);
      if (here.effective !== 'on' && grant !== 'on') return none;
      const allowed = await usersAddresses(context);
      if (startedOn !== undefined) for (const address of await addressesAtStart(context, startedOn)) allowed.add(address);
      return judged(allowed, startedOn?.recordId, NOTE);
    },
  });

  const usersHeld = platformTool({
    name: 'users.addresses.held',
    title: "Tell whether an address is a User's",
    description:
      "Whether an email or phone is one of this Sub-account's own Users' (their sign-in email or the phone in their profile). Conversations and the phone module ask it before they make a Contact from a message or call that came in, so a User writing or calling from their own address never becomes a Contact. It runs only inside those tools and answers nothing else.",
    input: z.object({ address: z.string().trim().min(1).max(320) }),
    output: z.object({ held: z.boolean() }),
    tables: [],
    actionClass: 'read',
    scope: 'sub-account',
    principals: ['app', 'provider'],
    nestedIn: ['conversations.events.receive', 'conversations.inbound.add', 'calls.status.report'],
    permission: { module: 'contacts', action: 'view' },
    examples: [{ address: 'sam@example.com' }, { address: '+12025550143' }],
    handler: async (input, context) => ({ held: (await usersAddresses(context)).has(addressKey(input.address)) }),
  });

  const keyCreate = platformTool({
    name: 'keys.create',
    title: 'Create a key',
    description: "Creates a master key (the whole Account; Owners only) or a scoped key (chosen Sub-accounts and rights, never beyond your own). The secret is shown once. Keys belong to the Account and keep working when their maker leaves. An internal agent needs a person's approval.",
    input: z.object({
      name: z.string().trim().min(1),
      kind: z.enum(['master', 'scoped']),
      subAccountIds: z.array(Id).optional(),
      rights: Rights.optional(),
      sensitive: z.array(SensitiveKind).optional(),
      expiresAt: Instant.optional(),
      apiVersion: z.string().optional(),
    }),
    output: z.object({ id: Id, key: Key, secret: z.string().min(24) }),
    shownOnce: ['secret'],
    tables: ['platform_objects'],
    actionClass: 'reversible',
    sensitive: PERMISSIONS,
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [{ name: 'reporting script', kind: 'scoped', rights: { contacts: ['view'] } }],
    handler: async (input, context) => {
      const maker = requireUser(context.tenant);
      const role = await roleHere(context);
      if (input.expiresAt !== undefined && Date.parse(input.expiresAt) <= context.now()) throw invalid('expiresAt', `${input.expiresAt} is in the past; choose a later date.`);
      let subAccountIds: string[] | null = null;
      let rights: Record<string, RoleAction[]> | null = null;
      if (input.kind === 'master') {
        if (role?.builtIn !== 'owner' || !(await userReachesWholeAccount(context))) throw forbidden('Only an Owner who reaches every Sub-account may create a master key.');
      } else {
        if (!input.rights || Object.values(input.rights).every((a) => a.length === 0)) throw invalid('rights', 'A scoped key needs at least one right.');
        refuseBeyond(role, input.rights, 'a key');
        subAccountIds = await reachOfNew(context, input.subAccountIds);
        rights = normaliseRights(input.rights) as Record<string, RoleAction[]>;
      }
      if ((input.sensitive ?? []).length > 0 && role?.builtIn !== 'owner' && role?.builtIn !== 'admin') throw forbidden('Only an Owner or Admin may approve Sensitive actions for a key.');
      const value = secret('psk');
      const made = await create<KeyData>(context, {
        kind: KEY,
        ...(subAccountIds === null ? { subAccountId: null } : {}),
        data: {
          name: input.name,
          kind: input.kind,
          subAccountIds,
          rights,
          sensitive: [...new Set(input.sensitive ?? [])],
          lastFour: value.slice(-4),
          secretHash: hash(value),
          previousSecretHash: null,
          previousValidUntil: null,
          apiVersion: input.apiVersion ?? API_VERSION,
          expiresAt: input.expiresAt ?? null,
          createdBy: maker,
          approvedBy: maker,
          ...cappedBy(role, context),
          status: 'active',
        },
      });
      await holdReach(() => putAppReach(dbOf(context), { appId: made.id, subAccountIds }));
      return { id: made.id, key: keyOut(made, context.now()), secret: value };
    },
  });

  const keyList = platformTool({
    name: 'keys.list',
    title: 'List keys',
    description: 'Lists the keys here with their reach, rights, last four characters and status. Secrets are never shown again.',
    input: z.object({}),
    output: z.object({ keys: z.array(Key) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [{}],
    handler: async (_input, context) => ({ keys: (await list<KeyData>(dbOf(context), KEY, IN_LIVE_PLACE)).map(keyOut) }),
  });

  async function liveKey(context: ToolContext, id: string) {
    const k = await findHere<KeyData>(context, KEY, id, { lock: true });
    if (!k) throw notFound();
    return k;
  }

  const keyRevoke = platformTool({
    name: 'keys.revoke',
    endsAccess: { journaled: 'keys.revoked' },
    title: 'Revoke a key',
    description: 'Revokes a key at once: its next request is refused. This cannot be undone; make a new key instead.',
    input: z.object({ id: Id }),
    output: Key,
    tables: ['platform_objects'],
    actionClass: 'irreversible',
    sensitive: PERMISSIONS,
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const k = await liveKey(context, input.id);
      if (k.data.status === 'revoked') return kept(context, keyOut(k, context.now()));
      await holdReach(() => revokeAppReach(dbOf(context), k.id));
      const saved = await save(context, k, { ...k.data, status: 'revoked' as const });
      context.activity.event({ type: 'keys.revoked', schemaVersion: 1, data: { keyId: k.id } });
      return keyOut(saved, context.now());
    },
  });

  const keyConfirm = platformTool({
    name: 'keys.confirm',
    title: 'Confirm a key after a restore',
    description:
      'Lets a key work again after a restore paused it: we restored your data after an outage and could not prove every revocation was kept, so keys made before it wait until someone who manages keys confirms each (a master key, an Owner who reaches every Sub-account). Revoke it instead if it should not work.',
    input: z.object({ id: Id }),
    output: Key,
    tables: ['platform_objects'],
    actionClass: 'irreversible',
    sensitive: PERMISSIONS,
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const k = await liveKey(context, input.id);
      if (k.data.heldSince === undefined || k.data.status !== 'active') return kept(context, keyOut(k, context.now()));
      if (k.data.kind === 'master') {
        const role = await roleHere(context);
        if (role?.builtIn !== 'owner' || !(await userReachesWholeAccount(context))) throw forbidden('Only an Owner who reaches every Sub-account may confirm a master key.');
      }
      const saved = await save(context, k, omit(k.data, 'heldSince'));
      return keyOut(saved, context.now());
    },
  });

  const keyRotate = platformTool({
    name: 'keys.rotate',
    endsAccess: { journaled: 'keys.rotated' },
    title: 'Rotate a key',
    description: 'Gives a key a new secret, shown once. The old secret keeps working for 24 hours so scripts can switch.',
    input: z.object({ id: Id }),
    output: z.object({ key: Key, secret: z.string().min(24), oldSecretValidUntil: Instant }),
    shownOnce: ['secret'],
    tables: ['platform_objects'],
    actionClass: 'irreversible',
    sensitive: PERMISSIONS,
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const k = await liveKey(context, input.id);
      if (k.data.status === 'revoked') throw invalid('id', 'This key is revoked; make a new key instead.');
      await refuseWiderSight(context, k.data);
      const value = secret('psk');
      const until = new Date(context.now() + 86_400_000).toISOString();
      const next = { lastFour: value.slice(-4), secretHash: hash(value), previousSecretHash: k.data.secretHash, previousValidUntil: until };
      const saved = await save(context, k, { ...k.data, ...next });
      context.activity.event({ type: 'keys.rotated', schemaVersion: 1, data: { keyId: k.id, ...next } });
      return { key: keyOut(saved, context.now()), secret: value, oldSecretValidUntil: until };
    },
  });

  const DeveloperAppInput = {
    name: z.string().trim().min(1),
    redirectUris: z.array(z.string()).min(1),
    scopes: z.array(Scope).min(1),
    webhookUrl: z.string().optional(),
    uninstallUrl: z.string().optional(),
    installsOn: z.enum(['sub-account', 'account', 'both']).optional(),
  };
  function checkUrls(input: { redirectUris?: string[] | undefined; webhookUrl?: string | undefined; uninstallUrl?: string | undefined }): void {
    (input.redirectUris ?? []).forEach((uri, n) => {
      if (!isHttps(uri)) throw invalid(`redirectUris.${n}`, `${uri} is not an https address.`);
    });
    if (input.webhookUrl !== undefined && !isHttps(input.webhookUrl)) throw invalid('webhookUrl', `${input.webhookUrl} is not an https address.`);
    if (input.uninstallUrl !== undefined && !isHttps(input.uninstallUrl)) throw invalid('uninstallUrl', `${input.uninstallUrl} is not an https address.`);
  }

  const devCreate = platformTool({
    name: 'developer-apps.create',
    title: 'Register a developer app',
    description: 'Registers an OAuth app you build: its redirect addresses (https only), the scopes it asks for, its webhook and uninstall addresses. It starts private to this Account. The client secret is shown once.',
    input: z.object(DeveloperAppInput),
    output: z.object({ id: Id, developerApp: DeveloperApp, clientSecret: z.string().min(24) }),
    shownOnce: ['clientSecret'],
    tables: ['platform_objects'],
    actionClass: 'reversible',
    permission: { module: 'apps', action: 'manage-settings' },
    examples: [{ name: 'Bookings sync', redirectUris: ['https://apps.example/callback'], scopes: ['calendars.view'] }],
    handler: async (input, context) => {
      checkUrls(input);
      const clientSecret = secret('pss');
      const made = await create<DeveloperAppData>(context, {
        kind: DEVELOPER_APP,
        data: {
          clientId: `app_${derivedId('client', context.tenant.accountId, input.name, String(context.now())).replace(/-/g, '').slice(0, 24)}`,
          clientSecretHash: hash(clientSecret),
          name: input.name,
          redirectUris: input.redirectUris,
          scopes: [...new Set(input.scopes)],
          webhookUrl: input.webhookUrl ?? null,
          uninstallUrl: input.uninstallUrl ?? null,
          installsOn: input.installsOn ?? 'both',
          listing: 'private',
          brandId: context.tenant.brandId ?? null,
        },
      });
      return { id: made.id, developerApp: developerAppOut(made), clientSecret };
    },
  });

  async function ownDeveloperApp(context: ToolContext, id: string) {
    const d = await findHere<DeveloperAppData>(context, DEVELOPER_APP, id, { lock: true });
    if (!d) throw notFound();
    return d;
  }

  const devUpdate = platformTool({
    name: 'developer-apps.update',
    title: 'Change a developer app',
    description: 'Changes a developer app’s name, redirect addresses, scopes or webhook address. Installed Apps keep the scopes they were approved for until approved again.',
    input: z.object({ id: Id, name: DeveloperAppInput.name.optional(), redirectUris: z.array(z.string()).optional(), scopes: z.array(Scope).optional(), webhookUrl: z.string().optional() }),
    output: DeveloperApp,
    tables: ['platform_objects'],
    actionClass: 'reversible',
    permission: { module: 'apps', action: 'manage-settings' },
    examples: [{ id: EXAMPLE_ID, name: 'Bookings sync 2' }],
    handler: async (input, context) => {
      checkUrls(input);
      const d = await ownDeveloperApp(context, input.id);
      const next = { ...d.data, name: input.name ?? d.data.name, redirectUris: input.redirectUris ?? d.data.redirectUris, scopes: input.scopes ?? d.data.scopes, webhookUrl: input.webhookUrl ?? d.data.webhookUrl };
      const saved = await save(context, d, next);
      return saved === d ? kept(context, developerAppOut(saved)) : developerAppOut(saved);
    },
  });

  const devGet = platformTool({
    name: 'developer-apps.get',
    title: 'Read a developer app',
    description:
      "One of your developer apps: its name, redirect addresses, scopes, webhook and uninstall addresses, where it installs, and the place it was registered in (subAccountId, null for the Account). From a Sub-account session, only that Sub-account's own.",
    input: z.object({ id: Id }),
    output: DeveloperApp.extend({ subAccountId: Id.nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'apps', action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const d = await findHere<DeveloperAppData>(context, DEVELOPER_APP, input.id);
      if (!d) throw notFound();
      return { ...developerAppOut(d), subAccountId: d.subAccountId };
    },
  });

  const devList = platformTool({
    name: 'developer-apps.list',
    title: 'List developer apps',
    description:
      'The developer apps registered here, oldest first: from a Sub-account session those registered in it, at Account scope the Account\'s own. Each as developer-apps.get reads it; client secrets are never shown again.',
    input: z.object({}),
    output: z.object({ apps: z.array(DeveloperApp.extend({ subAccountId: Id.nullable() })) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'apps', action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const here = context.tenant.subAccountId;
      const apps = (await list<DeveloperAppData>(dbOf(context), DEVELOPER_APP)).filter((d) => d.subAccountId === here);
      return { apps: apps.map((d) => ({ ...developerAppOut(d), subAccountId: d.subAccountId })) };
    },
  });

  const devRotate = platformTool({
    name: 'developer-apps.secret.rotate',
    endsAccess: { journaled: 'developer-apps.secret.rotated' },
    title: "Rotate a developer app's secret",
    description: 'Gives a developer app a new client secret, shown once. The old one stops working at once.',
    input: z.object({ id: Id }),
    output: z.object({ developerApp: DeveloperApp, clientSecret: z.string().min(24) }),
    shownOnce: ['clientSecret'],
    tables: ['platform_objects'],
    actionClass: 'irreversible',
    permission: { module: 'apps', action: 'manage-settings' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const d = await ownDeveloperApp(context, input.id);
      const clientSecret = secret('pss');
      const clientSecretHash = hash(clientSecret);
      const saved = await save(context, d, { ...d.data, clientSecretHash });
      context.activity.event({ type: 'developer-apps.secret.rotated', schemaVersion: 1, data: { developerAppId: d.id, clientSecretHash } });
      return { developerApp: developerAppOut(saved), clientSecret };
    },
  });

  async function installApp(
    context: ToolContext,
    d: { id: string; data: Pick<DeveloperAppData, 'name' | 'scopes'>; accountId?: string },
    input: { subAccountIds?: string[] | undefined; scopes?: string[] | undefined; preview?: boolean | undefined },
    from: 'own' | 'marketplace',
  ): Promise<{ screen: ReturnType<typeof screenOf>; app: PlatformObject<AppData> | null; token: string | null }> {
    const db = dbOf(context);
    const screen = screenOf(d.data.scopes);
    const scopes = input.scopes ?? d.data.scopes;
    const unknown = scopes.findIndex((s) => !d.data.scopes.includes(s));
    if (unknown >= 0) throw invalid(`scopes.${unknown}`, `The app does not ask for ${scopes[unknown] ?? ''}.`);
    const role = await roleHere(context);
    const beyond = scopesBeyond(role, scopes);
    if (beyond.length > 0) throw forbidden(`You may not approve scopes beyond your own Role: ${beyond.join(', ')}.`);
    if (input.preview === true) {
      context.activity.event({ type: 'apps.install.previewed', schemaVersion: 1, data: { developerAppId: d.id } });
      return { screen, app: null, token: null };
    }
    const subAccountIds = await reachOfNew(context, input.subAccountIds);
    const token = secret('psa');
    const made = await create<AppData>(context, {
      kind: APP,
      data: {
        name: d.data.name,
        kind: from === 'marketplace' ? 'marketplace' : d.data.scopes.some((s) => s.startsWith('workflows.')) && /zapier|n8n|automation/i.test(d.data.name) ? 'automation' : 'oauth',
        developerAppId: d.id,
        subAccountIds,
        installedBy: requireUser(context.tenant),
        ...cappedBy(role, context),
        scopes: [...new Set(scopes)],
        status: 'active',
        credentialHash: hash(token),
        ...(from === 'marketplace' && d.accountId !== undefined ? { developerAccountId: d.accountId } : {}),
        asked: [...new Set(d.data.scopes)].sort(),
      },
    });
    await holdReach(() => putAppReach(db, { appId: made.id, subAccountIds }));
    return { screen, app: made, token };
  }

  async function marketplaceSays(context: ToolContext, developerAppId: string, link?: string): Promise<Installable> {
    const answer = await context.tools.call(INSTALLABLE, { developerAppId, ...(link === undefined ? {} : { link }) });
    if (answer.ok) return answer.data as Installable;
    if (answer.error.code === 'unknown_tool') return { blocked: false, listing: null };
    throw new ToolError(answer.error);
  }

  const install = platformTool({
    name: 'apps.install',
    title: 'Install an App',
    description:
      "Installs a developer app or automation connection here, or from Account scope on chosen Sub-accounts, with the scopes you approve (all it asks for when none are named). Each scope is named on the install screen, Sensitive actions on their own. It belongs here, capped by your Role. Another Account's app installs at the version the marketplace lists, or, with its private link (link), at the version under review. An app the Account blocked cannot be installed. The App's credential is answered once. With preview, only the screen is answered.",
    input: z.object({ developerAppId: Id, subAccountIds: z.array(Id).optional(), scopes: z.array(Scope).optional(), preview: z.boolean().optional(), link: z.string().min(1).max(200).optional() }),
    output: z.object({ screen: z.array(z.object({ scope: Scope, title: z.string(), sensitive: z.boolean() })), app: App.nullable(), credential: z.object({ token: z.string().min(24) }).nullable() }),
    shownOnce: ['credential.token'],
    tables: ['platform_objects'],
    actionClass: 'reversible',
    sensitive: PERMISSIONS,
    permission: { module: 'apps', action: 'manage-settings' },
    accountShared: ['developerAppId'],
    includes: [INSTALLABLE],
    examples: [{ developerAppId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const own = await find<DeveloperAppData>(dbOf(context), DEVELOPER_APP, input.developerAppId);
      const says = await marketplaceSays(context, input.developerAppId, input.link);
      const d = own ?? (says.listing === null ? null : { id: input.developerAppId, accountId: says.listing.accountId, data: { name: says.listing.name, scopes: says.listing.scopes } });
      if (!d) throw notFound();
      if (says.blocked) throw forbidden(says.reason ?? 'The Account blocked this app.');
      const { screen, app, token } = await installApp(context, d, input, own ? 'own' : 'marketplace');
      return { screen, app: app === null ? null : appOut(app), credential: token === null ? null : { token } };
    },
  });

  const appGet = platformTool({
    name: 'apps.get',
    title: 'Read an App',
    description: 'Reads an App installed here, or a key, with its approved scopes, who installed it and the Role that caps it.',
    input: z.object({ id: Id }),
    output: App,
    tables: [],
    actionClass: 'read',
    permission: { module: 'apps', action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const app = await findHere<AppData>(context, APP, input.id);
      if (app) return appOut(app);
      const key = await findHere<KeyData>(context, KEY, input.id);
      if (key) return keyAsApp(key);
      throw notFound();
    },
  });

  const appList = platformTool({
    name: 'apps.list',
    title: 'List installed Apps',
    description:
      "The Apps installed here, oldest first: from a Sub-account session, those installed in it (as apps.get reads them); at Account scope, all of the Account's. developerAppId narrows them to one developer app; uninstalled ones show only with includeUninstalled. Keys are listed by keys.list.",
    input: z.object({ developerAppId: Id.optional(), includeUninstalled: z.boolean().optional() }),
    output: z.object({ apps: z.array(App) }),
    tables: [],
    actionClass: 'read',
    permission: { module: 'apps', action: 'view' },
    examples: [{}],
    handler: async (input, context) => {
      const here = context.tenant.subAccountId;
      const apps = (await list<AppData>(dbOf(context), APP, IN_LIVE_PLACE))
        .filter((a) => here === null || a.subAccountId === here)
        .filter((a) => input.developerAppId === undefined || a.data.developerAppId === input.developerAppId)
        .filter((a) => input.includeUninstalled === true || a.data.status !== 'uninstalled');
      return { apps: apps.map(appOut) };
    },
  });

  const approve = platformTool({
    name: 'apps.scopes.approve',
    title: "Approve an App's scopes",
    description: "Approves an App's scopes again under your own Role, which then caps it. A scope beyond your Role is refused, naming it.",
    input: z.object({ id: Id, scopes: z.array(Scope).optional() }),
    output: App,
    tables: ['platform_objects'],
    actionClass: 'reversible',
    sensitive: PERMISSIONS,
    permission: { module: 'apps', action: 'manage-settings' },
    includes: [INSTALLABLE],
    examples: [{ id: EXAMPLE_ID, scopes: [] }, { id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const key = await findHere<KeyData>(context, KEY, input.id, { lock: true });
      if (key) {
        if (key.data.status === 'revoked') throw notFound();
        const role = await roleHere(context);
        if (key.data.rights) refuseBeyond(role, key.data.rights, 'a key');
        const saved = await save(context, key, { ...key.data, approvedBy: requireUser(context.tenant), ...cappedBy(role, context) });
        return saved === key ? kept(context, keyAsApp(saved)) : keyAsApp(saved);
      }
      const app = await findHere<AppData>(context, APP, input.id, { lock: true });
      if (!app || app.data.status === 'uninstalled') throw notFound();
      const scopes = input.scopes ?? app.data.scopes;
      const own = await find<DeveloperAppData>(dbOf(context), DEVELOPER_APP, app.data.developerAppId, { deleted: true });
      const asked = own?.data.scopes ?? (await marketplaceSays(context, app.data.developerAppId)).listing?.scopes ?? app.data.scopes;
      const unknown = scopes.findIndex((s) => !asked.includes(s));
      if (unknown >= 0) throw invalid(`scopes.${unknown}`, `The app does not ask for ${scopes[unknown] ?? ''}.`);
      const role = await roleHere(context);
      const beyond = scopesBeyond(role, scopes);
      if (beyond.length > 0) throw forbidden(`You may not approve scopes beyond your own Role: ${beyond.join(', ')}.`);
      const saved = await save(context, app, { ...app.data, scopes: [...new Set(scopes)], approvedBy: requireUser(context.tenant), ...cappedBy(role, context), status: 'active' as const, asked: [...new Set(asked)].sort() });
      return saved === app ? kept(context, appOut(saved)) : appOut(saved);
    },
  });

  const uninstall = platformTool({
    name: 'apps.uninstall',
    endsAccess: { journaled: 'apps.uninstalled' },
    title: 'Uninstall an App',
    description: 'Uninstalls an App, which ends it at once: its credential stops working and its webhook subscriptions end. Install it again to bring it back.',
    input: z.object({ id: Id }),
    output: App,
    tables: ['platform_objects'],
    actionClass: 'irreversible',
    permission: { module: 'apps', action: 'manage-settings' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const app = await findHere<AppData>(context, APP, input.id, { lock: true });
      if (!app || app.data.status === 'uninstalled') throw notFound();
      if (context.tenant.principal.kind === 'system' && (context.tenant.subAccountId === null || app.subAccountId !== context.tenant.subAccountId)) throw notFound();
      await holdReach(() => revokeAppReach(db, app.id));
      const saved = await save(context, app, { ...app.data, status: 'uninstalled' as const });
      for (const sub of await list<SubscriptionData>(db, SUBSCRIPTION, `o.data->>'appId' = $2`, [app.id])) await save(context, sub, sub.data, { deleted: true });
      context.activity.event({ type: 'apps.uninstalled', schemaVersion: 1, data: { appId: app.id, developerAppId: app.data.developerAppId } });
      return appOut(saved);
    },
  });

  async function scopesOfCaller(context: ToolContext, id: string): Promise<(module: string, action: RoleAction) => boolean> {
    const db = dbOf(context);
    const app = await find<AppData>(db, APP, id);
    if (app) return (module, action) => app.data.scopes.includes(`${module}.${action}`);
    const key = await find<KeyData>(db, KEY, id);
    if (key?.data.kind === 'master') return () => true;
    return (module, action) => key?.data.rights?.[module]?.includes(action) === true;
  }

  async function capOf(context: ToolContext, id: string): Promise<NonNullable<SubscriptionData['cap']>> {
    const db = dbOf(context);
    const caller = (await find<AppData>(db, APP, id)) ?? (await find<KeyData>(db, KEY, id));
    if (caller) return { roleId: caller.data.cappedByRoleId ?? null, builtIn: caller.data.cappedByBuiltIn ?? null };
    const role = await roleHere(context);
    return { roleId: role?.builtIn ? null : (role?.id ?? null), builtIn: role?.builtIn ?? null };
  }

  function callingApp(context: ToolContext): string {
    const { kind, id } = context.tenant.principal;
    if (kind === 'app') return id;
    if (kind === 'connected-assistant') return derivedId('grant-app', context.tenant.accountId, id);
    const user = requireUser(context.tenant);
    return derivedId('user-app', context.tenant.accountId, user);
  }

  function ownsSubscription(context: ToolContext, data: SubscriptionData): boolean {
    const { kind, id } = context.tenant.principal;
    if (kind === 'app') return data.appId === id;
    if (kind === 'connected-assistant') return data.grantId === id;
    return true;
  }

  const subscribe = platformTool({
    name: 'webhooks.subscriptions.create',
    title: 'Subscribe to webhook events',
    description:
      "Called by an App: subscribes an https address to versioned events here, each needing the App's view scope in the module named: contact.created, contact.updated and contact.deleted (contacts); opportunity.created and opportunity.stage.changed (opportunities); task.created and task.completed (tasks); message.received and message.sent (conversations); appointment.booked, appointment.cancelled, appointment.rescheduled and appointment.status-changed (calendars); invoice.paid and payment.received (payments); form.submitted (sites). message.received carries the message (its conversation, Contact, Channel, subject, text, how many files and when it came), invoice.paid and payment.received their amounts as { amountMicros, currency }, form.submitted the form and its answers. Deliveries are signed with the signing secret, answered once; every attempt at one event carries the same event id.",
    input: z.object({ events: z.array(z.string()).min(1), url: z.string(), version: z.string().optional() }),
    output: z.object({ id: Id, subscription: Subscription, signingSecret: z.string().min(16) }),
    shownOnce: ['signingSecret'],
    tables: ['platform_objects'],
    actionClass: 'compensatable',
    scope: 'sub-account',
    principals: ['app', 'user', 'connected-assistant'],
    appOwn: true,
    permission: { module: 'apps', action: 'manage-settings' },
    examples: [{ events: ['contact.created'], url: 'https://hooks.example/contacts' }],
    handler: async (input, context) => {
      input.events.forEach((event, n) => {
        if (!(event in WEBHOOK_EVENTS)) throw invalid(`events.${n}`, `"${event}" is not an event. The events are: ${Object.keys(WEBHOOK_EVENTS).join(', ')}.`);
      });
      if (!isHttps(input.url)) throw invalid('url', `${input.url} is not an https address.`);
      const appId = callingApp(context);
      if (context.tenant.principal.kind === 'app') {
        const holds = await scopesOfCaller(context, appId);
        for (const event of input.events) {
          const module = WEBHOOK_EVENTS[event] ?? '';
          if (!holds(module, 'view')) throw forbidden(`The App needs the scope ${module}.view for ${event}.`);
        }
      }
      const { principal } = context.tenant;
      const own = principal.kind === 'app' ? {} : { subscribedBy: requireUser(context.tenant), ...(principal.kind === 'connected-assistant' ? { grantId: principal.id } : {}) };
      if (principal.kind === 'connected-assistant') {
        for (const event of input.events) {
          const module = WEBHOOK_EVENTS[event] ?? '';
          if ((await subscriberReader(context, { appId, ...own }, module)) === null) throw forbidden(`This assistant may not read ${module}, so it cannot subscribe to ${event}.`);
        }
      }
      const signingSecret = secret('whsec', 24);
      const signingSecretId = await secrets.put(dbOf(context), { purpose: SIGNING_SECRET, value: signingSecret });
      const made = await create<SubscriptionData>(context, {
        kind: SUBSCRIPTION,
        data: {
          appId,
          events: [...new Set(input.events)],
          url: input.url,
          version: input.version ?? API_VERSION,
          status: 'active',
          signingSecretHash: hash(signingSecret),
          signingSecretId,
          cap: await capOf(context, appId),
          ...own,
        },
      });
      return { id: made.id, subscription: subscriptionOut(made), signingSecret };
    },
  });

  const unsubscribe = platformTool({
    name: 'webhooks.subscriptions.delete',
    title: 'Delete a webhook subscription',
    description: 'Deletes a webhook subscription; nothing more is delivered to its address.',
    input: z.object({ id: Id }),
    output: Subscription,
    tables: ['platform_objects'],
    actionClass: 'compensatable',
    scope: 'sub-account',
    principals: ['app', 'user', 'connected-assistant'],
    appOwn: true,
    permission: { module: 'apps', action: 'manage-settings' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const s = await findHere<SubscriptionData>(context, SUBSCRIPTION, input.id, { lock: true });
      if (!s || !ownsSubscription(context, s.data)) throw notFound();
      return subscriptionOut(await save(context, s, s.data, { deleted: true }));
    },
  });

  const Delivery = z.object({
    id: Id,
    subscriptionId: Id,
    eventId: Id,
    event: z.string(),
    attempt: z.number().int().min(1),
    at: Instant,
    result: z.enum(['delivered', 'failed', 'timed-out']),
    status: z.number().int().nullable(),
  });

  const subscriptionList = platformTool({
    name: 'webhooks.subscriptions.list',
    title: 'List webhook subscriptions',
    description: "The webhook subscriptions here, oldest first, optionally one App's: the events each sends, its address, version and whether it is failing. An App lists only its own. Signing secrets are never shown again.",
    input: z.object({ appId: Id.optional() }),
    output: z.object({ subscriptions: z.array(Subscription) }),
    tables: [],
    actionClass: 'read',
    scope: 'sub-account',
    principals: ['app', 'user', 'connected-assistant'],
    appOwn: true,
    permission: { module: 'apps', action: 'view' },
    examples: [{}],
    handler: async (input, context) => {
      const here = context.tenant.subAccountId;
      const found = (await list<SubscriptionData>(dbOf(context), SUBSCRIPTION)).filter(
        (s) => s.subAccountId === here && ownsSubscription(context, s.data) && (input.appId === undefined || s.data.appId === input.appId),
      );
      return { subscriptions: found.map(subscriptionOut) };
    },
  });

  const deliveries = platformTool({
    name: 'webhooks.deliveries.list',
    title: 'List webhook deliveries',
    description: 'The delivery attempts for one subscription, newest first: the event, the attempt, the result and the receiver’s status.',
    input: z.object({ subscriptionId: Id, cursor: z.string().optional(), limit: z.coerce.number().int().min(1).max(200).optional() }),
    output: z.object({ deliveries: z.array(Delivery), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    scope: 'sub-account',
    principals: ['app', 'user'],
    appOwn: true,
    permission: { module: 'apps', action: 'view' },
    examples: [{ subscriptionId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const s = await find<SubscriptionData>(db, SUBSCRIPTION, input.subscriptionId, { deleted: true });
      if (!s || (context.tenant.principal.kind === 'app' && s.data.appId !== context.tenant.principal.id)) throw notFound();
      const limit = input.limit ?? 50;
      const offset = Number(input.cursor ?? 0) || 0;
      const all = (await list<DeliveryData>(db, DELIVERY, `o.data->>'subscriptionId' = $2 AND o.data->>'result' IS NOT NULL`, [s.id]))
        .map((d) => ({ id: d.id, subscriptionId: d.data.subscriptionId, eventId: d.data.eventId, event: d.data.event, attempt: d.data.attempt, at: d.data.at ?? d.createdAt, result: d.data.result ?? 'failed', status: d.data.status }))
        .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : b.attempt - a.attempt));
      return { deliveries: all.slice(offset, offset + limit), cursor: all.length > offset + limit ? String(offset + limit) : null };
    },
  });

  return [
    grantCreate, grantList, grantGet, grantStateIn('sub-account'), grantStateIn('account'), grantUpdate, grantRevoke, grantConfirm, limitSet, limitGet, limitCheck, usersHeld,
    keyCreate, keyList, keyRevoke, keyConfirm, keyRotate,
    devCreate, devUpdate, devGet, devList, devRotate, install, appGet, appList, approve, uninstall,
    subscribe, unsubscribe, subscriptionList, deliveries,
  ];
}

export { ToolError };
