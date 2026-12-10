// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash, randomUUID } from 'node:crypto';
import { productName } from '@mados/shared';
import type { ErrorContext } from '@mados/shared/log';
import { AsyncLocalStorage } from 'node:async_hooks';
import { promises as dns } from 'node:dns';
import { createAccount, createAiSwitches, createModuleSwitches, createPlanPrincipals, firstRunAccount, signupMade, signupOwnerHost, workspaceAddresses, startPlanSetup } from '@mados/account';
import { createAgentRunner, createAi, createLiveAgentSource, liveKitRoomsPortFromEnv, liveKitSipCarrier, ownKeyModelPort, roomSipLogin, relayModelPort, vertexModelPort, vertexGroundedSearch, DEFAULT_MODELS, type ModelPort } from '@mados/ai';
import { createApprovalSource, createApprovalTools } from '@mados/approvals';
import { cardOnFile, createBilling, planMargins, plansFromSettings, type PlanMargins } from '@mados/billing';
import { brandAppHost, brandLinkHost, brandPaymentAccount, brandSender, brandSystemEmails, createBrands, linkDomainAppHost, signInRecipient, systemDns } from '@mados/brands';
import { createBuilder } from '@mados/builder';
import { GOOGLE_CALENDAR_SCOPES, GOOGLE_MEET_SCOPES, calendarAppsFromEnv, createCalendarProviders } from '@mados/calendar-providers';
import { CALENDAR_CALLBACK_PATH, createCalendars, outsideEither, startMetricsBackfill as startBookingMetricsBackfill, type OutsideProvider } from '@mados/calendars';
import { NO_NETWORK, createCodeRuntime, internetNetwork, reachOut, scriptRunner, type Network } from '@mados/code-runtime';
import { createCompanies } from '@mados/companies';
import { CONFIRM_PATH as CONSENT_CONFIRM_PATH, createConsent } from '@mados/consent';
import { contactFileOwners, createContacts } from '@mados/contacts';
import { channelEither, channelSendEither, createConversations, startPageFields, type ChannelProvider } from '@mados/conversations';
import { createCustomObjects } from '@mados/custom-objects';
import { createTenantDatabase, findProviderConnection, secrets, type TenantDatabase } from '@mados/db';
import { SES_EVENTS_PATH, createEmail, createOwnEmailProviders, createSes, createSmtp, emailRecipientLinks, emailZonesFromEnv, httpsTransport, platformMailSuppressed, relayMailboxes, sentLookup, sesFromEnv, smtpFromEnv, startMailboxSync } from '@mados/email';
import { createMailSync } from '@mados/mail-sync';
import { MAILBOX_CALLBACK_PATH, MAIL_PUSH_PATH, mailAppsFromEnv } from './mailboxes.ts';
import { DEFAULT_SEND_TIMEOUT_MS, WorkflowVersions, chargeHoldGate, maintain, sendThrough, workflowAiStepSource, workflowSource, writeHoldsSource, type SendProvider } from '@mados/engine';
import { createHelpdesk } from '@mados/helpdesk';
import { MCP_PATHS, PROTECTED_RESOURCE_PATHS, SIGN_IN_PATHS, createAuthenticate, mcpFrontDoor, mcpServerMetadata, provisionBrandHost, edgePlace, protectedResourceMetadata, requestOrigin, zitadelKeys, zitadelSignIn, type CredentialLookup, type GrantLookup, type OidcProvider, type ProxyTrust, type ScopedCredentialLookup, type SocialClients } from '@mados/identity';
import { carryPeer, peerAddressOf } from './http.ts';
import { NO_SLACK, SLACK_CALLBACK_PATH, SLACK_EVENTS_PATH, SLACK_HOSTS, SLACK_NETWORK, createIntegrations, slackAppFromEnv, slackHandshake, slackWebApi } from '@mados/integrations';
import { centrifugoPublisher, liveFromEnv } from '@mados/live';
import { MARKETING_METRICS, REVIEW_LINK_PATHS, SOCIAL_CALLBACK_PATH, adAppsFromEnv, receiveMetaLead, createMarketing, liveSocial, socialAppsFromEnv, socialAvailabilityFromEnv } from '@mados/marketing';
import { META_CONNECT_PATH, META_PAGE_FIELDS, META_PAGE_LEAD_FIELDS, META_PROVIDER, META_WEBHOOK_PATH, callerFor, createSignIn, githubFromEnv, githubProvider, githubWebhook, metaCalls, metaConnect, metaFromEnv, metaMessaging, metaWebhook, metaWebhookRoute } from '@mados/networks';
import { createMedia } from '@mados/media';
import { cdnSigner, createMemberships, ffmpegTranscoder, fileVideoStore, gcsVideoStore, mediaServer } from '@mados/memberships';
import { createOpportunities } from '@mados/opportunities';
import { clientCards, createPayments, eventPaymentAccount, openOwnBusiness, ownBusinessPayments, type PaymentProvider } from '@mados/payments';
import { holdMoneyCallsBy } from '@mados/payment-providers';
import { STRIPE_HOOKS, stripeProvider } from '@mados/payment-providers/stripe';
import { POOL_SCRIPT, createPhone, type Carrier } from '@mados/phone';
import { createJournalWriter, fileJournalStore, gcsJournalStore, inboundArchive, metadataToken, regionalPubsubEndpoint } from '@mados/journal';
import { createAppSeams, createGrantSeams, createImportSource, createPlatform, createRelayLink, createScriptHost, createSendLimitSource, either, readOwnPayments, type OutgoingEmail, type RelayLink, type RelayProvider } from '@mados/platform-module';
import { createRecords, postgresFileStore, type RecordsModule, type RecordsOptions } from '@mados/records';
import { createReporting, reportRecipientLink } from '@mados/reporting';
import { createPermissionCheck, laterSwitches, type PrincipalSources } from '@mados/roles';
import { searchIndexFromEnv } from '@mados/search';
import { createSharedItems } from '@mados/shared-items';
import { AFFILIATE_METRICS, createAffiliates } from '@mados/affiliates';
import { createProspecting, prospectSeam, relayProspectData } from '@mados/prospecting';
import { handleOf, type RelayConnector } from '@mados/relay';
import { createMarketplace } from '@mados/marketplace';
import { createLinks } from '@mados/links';
import { GIT_CALLBACK_PATH, REVIEW_PATHS, TRACK_PATHS, cloudflareEdge, createSites, sitesPortalDomains } from '@mados/sites';
import { EDGE_SEAM, NO_EDGE, relayEdge, type EdgeProvider } from '@mados/edge';
import { createAppBackends } from '@mados/app-backends';
import { createSnapshots, startPurchaseImports } from '@mados/snapshots';
import { createTasks } from '@mados/tasks';
import {
  createApiApp,
  createTurnstile,
  createPostgresOperationStore,
  createRegistry,
  createRuntime,
  journalGaps,
  recipientLinks,
  restRoute,
  syncToolRights,
  type AnyTool,
  type OperationStore,
  type PermissionCheck,
  type Registry,
  type Reservations,
  type Runtime,
  type TenantContext,
} from '@mados/tools';
import { createWalletPricing, createWalletTools, type SupplierRates } from '@mados/wallet';
import { createWorkflows, startMetricsBackfill } from '@mados/workflows';
import { Hono } from 'hono';
import pg from 'pg';
import type { Config } from './config.ts';
import { log, reportError } from './log.ts';
import { priceListFrom } from './price-book.ts';
import { carrierNotSetUp, paymentProviderNotSetUp, platformPaymentsNotSetUp } from './providers.ts';
import { meetingRoomsFromEnv } from './rooms.ts';
import { createStore as carrierStore, ecbRates, feeKindOf, socketTransport, stagedMedia, type Exchange, type SubaccountFee, type Twilio } from '@mados/twilio';
import { RELAY_STRIPE, relayFrom, relayPaymentSecret, type RelayParts } from './relay.ts';
import { relayRates } from './relay-rates.ts';
import { gated, gatedNetwork, type OutsideCheck } from './outside.ts';
import { TELEGRAM_PATH, telegramMessaging, telegramUpdate } from './telegram.ts';
import { createTelnyx } from './telnyx.ts';
import { telnyxEventKey, telnyxEventRoute } from './telnyx-events.ts';
import { createTelnyxVoice, telnyxVoiceHealth } from './telnyx-voice.ts';
import { telnyxVoiceStore } from './telnyx-voice-store.ts';
import { telnyxVoiceEventRoute, telnyxVoiceRedirect } from './telnyx-voice-events.ts';
import { telnyxTextRoute } from './telnyx-messaging.ts';
import { ownEmailCredentials } from './own-email.ts';
import { ownProvidersOf, twilioCarrier, twilioFromEnv } from './twilio.ts';
import { stripeHooks, stripeSettings } from './stripe.ts';

const LIVE_CHAT_SENDER: SendProvider = { send: () => Promise.resolve({ status: 'sent' }), lookup: () => Promise.resolve(true) };

type UndoTargets = NonNullable<RecordsOptions['undoTargets']>;
type FileOwners = NonNullable<RecordsOptions['fileOwners']>;

export interface Route {
  path: string;
  method?: 'GET' | 'POST';
  host?: (host: string) => boolean;
  fetch(request: Request): Response | Promise<Response>;
}

interface Part {
  name: string;
  tools: readonly AnyTool[];
  undoTargets?: Readonly<UndoTargets>;
  fileOwners?: Readonly<FileOwners>;
  routes?: readonly Route[];
  sendProviders?: Readonly<Record<string, SendProvider>>;
  start?: () => { stop(): Promise<void> | void };
  close?: () => Promise<void> | void;
}

export interface Composition {
  config: Config;
  pools: { app: pg.Pool; migrator: pg.Pool };
  db: TenantDatabase;
  registry: Registry;
  runtime: Runtime;
  permissions: PermissionCheck;
  operations: OperationStore;
  versions: WorkflowVersions;
  reservations: Reservations | null;
  sendProviders: Readonly<Record<string, SendProvider>>;
  fetch(request: Request): Promise<Response>;
  starters: readonly (() => { stop(): Promise<void> | void })[];
  failures: { count: number };
  wakeHosts(): Promise<void>;
  provisionHost(place: { accountId: string; brandId: string; host: string }): Promise<void>;
  liveHost(name: string): Promise<boolean>;
  routed(request: Request): Promise<boolean>;
  webHost(host: string): Promise<boolean>;
  pendingHost(host: string): Promise<boolean>;
  pageHost(host: string): Promise<string | null>;
  close(): Promise<void>;
}

function httpsSetting(value: string | undefined): string | null {
  const text = value?.trim() ?? '';
  return URL.canParse(text) && new URL(text).protocol === 'https:' && text.length <= 2000 ? text : null;
}


function socialClient(id: string | undefined, secret: string | undefined): SocialClients['google'] {
  const clientId = id?.trim() ?? '';
  const clientSecret = secret?.trim() ?? '';
  if (clientId === '') return null;
  return clientSecret === '' ? undefined : { clientId, clientSecret };
}

async function outsideJson(url: string, network: Network = internetNetwork): Promise<{ status: number; json: unknown }> {
  const answer = await reachOut(
    { network, allowHosts: new Set([new URL(url).hostname]), blocked: [], maxResponseBytes: 1024 * 1024, signal: AbortSignal.timeout(10_000) },
    { url, method: 'GET', headers: [['accept', 'application/json']], body: null },
  );
  try {
    return { status: answer.status, json: JSON.parse(Buffer.from(answer.body).toString('utf8')) as unknown };
  } catch {
    return { status: answer.status, json: null };
  }
}

export async function tenantAddressFetch(url: string, init: RequestInit = {}, network: Network = internetNetwork): Promise<Response> {
  const headers: [string, string][] = [];
  new Headers(init.headers).forEach((value, key) => headers.push([key, value]));
  const body = init.body === undefined || init.body === null ? null : new Uint8Array(await new Response(init.body).arrayBuffer());
  const answer = await reachOut(
    { network, allowHosts: new Set(URL.canParse(url) ? [new URL(url).hostname] : []), blocked: [], maxResponseBytes: 1024 * 1024, signal: init.signal ?? AbortSignal.timeout(10_000) },
    { url, method: init.method ?? 'GET', headers, body },
  );
  const status = answer.status >= 200 && answer.status <= 599 ? answer.status : 502;
  const empty = status === 204 || status === 205 || status === 304;
  return new Response(empty ? null : answer.body, { status, statusText: answer.statusText, headers: answer.headers.filter(([name]) => /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) });
}

function firstPeerLogged(read: (request: Request) => string | undefined, trusted: readonly string[]): (request: Request) => string | undefined {
  let logged = false;
  return (request) => {
    const peer = read(request);
    if (!logged && peer !== undefined) {
      logged = true;
      log('INFO', 'first request peer', { peer, trustedProxies: trusted, forwardedFor: request.headers.has('x-forwarded-for') });
    }
    return peer;
  };
}

const RELAYED: Readonly<Record<string, RelayProvider>> = { twilio: 'phone', ses: 'email', vertex: 'ai', search: 'ai', browser: 'ai' };

const WALLET_EXCHANGE: Exchange = ecbRates();

function withMargins(plans: ReturnType<typeof plansFromSettings>, margins: Readonly<Record<string, PlanMargins>>): ReturnType<typeof plansFromSettings> {
  const unknown = Object.keys(margins).filter((id) => !plans.some((p) => p.id === id));
  if (unknown.length > 0) throw new Error(`The price list sets margins for ${unknown.join(', ')}, which the install's Plans do not offer`);
  return plans.map((p) => {
    const m = Object.hasOwn(margins, p.id) ? margins[p.id] : undefined;
    return p.margins === null && m !== undefined ? { ...p, margins: m } : p;
  });
}

const OWN_MACHINE: ReadonlySet<string> = new Set(['code-runtime', 'livekit']);

function walletPricing(config: Config, link: Pick<RelayLink, 'uses'>): { boughtFromUs?: (provider: string) => boolean; exchange: Exchange } {
  if (!config.selfHosted) return { exchange: WALLET_EXCHANGE };
  return {
    exchange: WALLET_EXCHANGE,
    boughtFromUs: (provider) => {
      if (OWN_MACHINE.has(provider)) return false;
      const through = RELAYED[provider];
      return through === undefined || link.uses(through);
    },
  };
}

const RELAY_SOLD: readonly string[] = [...Object.keys(RELAYED), 'listings', 'prospects'];

function supplierRates(config: Config, link: Pick<RelayLink, 'current' | 'uses' | 'install'>, twilio: SupplierRates | null): SupplierRates[] {
  const own = twilio === null ? [] : [twilio];
  if (!config.selfHosted || link.current() === null) return own;
  return RELAY_SOLD.flatMap((provider): SupplierRates[] => {
    const through = RELAYED[provider];
    if (through === undefined || link.uses(through)) return [relayRates(link, provider)];
    return provider === 'twilio' ? own : [];
  });
}

function ourModel(config: Config, link: RelayLink, relay: RelayConnector): ModelPort {
  return either(link, 'ai', relayModelPort(relay), ownModel(config));
}

function ownModel(config: Config): ModelPort {
  if (config.vertex) return vertexModelPort({ project: config.vertex.project, regions: config.vertex.regions });
  const fail = (): Promise<never> => Promise.reject(new Error('No AI model is set up on this server (MADOS_RELAY_URL or VERTEX_PROJECT).'));
  return new Proxy({} as ModelPort, { get: (_target, property) => (property === 'then' ? undefined : fail) });
}

const WEB_HOST_MS = 30_000;
const NOT_WEB_HOST_MS = 3_000;

async function brandHostLive(migrator: pg.Pool, name: string): Promise<boolean> {
  const { rows } = await migrator.query<{ live: boolean }>("SELECT EXISTS (SELECT 1 FROM identity.hosts WHERE removed_at IS NULL AND split_part(host, ':', 1) = $1) AS live", [name]);
  return rows[0]?.live === true;
}

export interface ComposeOptions {
  outside?: OutsideCheck;
}

export async function compose(config: Config, options: ComposeOptions = {}): Promise<Composition> {
  const { env } = config;
  const priceList = priceListFrom(env, config.environment);
  const outside = options.outside;
  const internet = outside ? gatedNetwork(internetNetwork, outside) : internetNetwork;
  const front: { notice?: (body: string) => Promise<Response>; deliver?: (path: string, body: string, headers?: Record<string, string>) => Promise<Response>; meta?: (body: string, signature: string) => Promise<Response>; git?: (body: string, headers: Readonly<Record<string, string>>) => Promise<Response> } = {};
  const worker = config.role !== 'api';
  const app = new pg.Pool({ connectionString: config.database.app, max: Number(env['MADOS_DB_APP_POOL'] ?? 10), application_name: `mados-${config.role}` });
  const migrator = new pg.Pool({ connectionString: config.database.migrator, max: Number(env['MADOS_DB_MIGRATOR_POOL'] ?? 6), application_name: `mados-${config.role}-system` });
  const side = new pg.Pool({ connectionString: config.database.app, max: Number(env['MADOS_DB_SIDE_POOL'] ?? 3), application_name: `mados-${config.role}-side` });
  for (const pool of [app, migrator, side]) pool.on('error', (error) => reportError('postgres pool', error));
  const pools = { app, migrator };
  const db = createTenantDatabase(app);
  const now = Date.now;
  const failures = { count: 0 };
  const onError = (source: string, context: ErrorContext = {}) => (error: unknown) => {
    failures.count += 1;
    reportError(source, error, context);
  };

  const linkKey = config.key('tool-links');
  const approvals = createApprovalSource({ db, now, linkKey });
  const versions = new WorkflowVersions(migrator, now);
  await maintain(migrator);

  const handed: {
    sources: Omit<PrincipalSources, 'approvals' | 'apps' | 'members'>;
    apps: NonNullable<PrincipalSources['apps']>[];
    members: NonNullable<PrincipalSources['members']>[];
    grants: GrantLookup | null;
    credentials: CredentialLookup | null;
    scoped: ScopedCredentialLookup[];
  } = {
    sources: {},
    apps: [],
    members: [],
    grants: null,
    credentials: null,
    scoped: [],
  };
  const firstOf = async <T>(asks: readonly (() => Promise<T | null>)[]): Promise<T | null> => {
    for (const ask of asks) {
      const found = await ask();
      if (found !== null) return found;
    }
    return null;
  };
  const sources: PrincipalSources = {
    grants: { find: (tenant) => handed.sources.grants?.find(tenant) ?? Promise.resolve(null) },
    apps: { find: (tenant) => firstOf(handed.apps.map((source) => () => source.find(tenant))) },
    workflows: {
      async find(tenant) {
        return (await handed.sources.workflows?.find(tenant)) ?? (await workflowSource(versions).find(tenant));
      },
    },
    workflowAiSteps: { find: (tenant) => workflowAiStepSource(versions).find(tenant) },
    liveAgents: { find: (tenant) => handed.sources.liveAgents?.find(tenant) ?? Promise.resolve(null) },
    operators: { find: (tenant) => handed.sources.operators?.find(tenant) ?? Promise.resolve(null), installOwn: (accountId) => handed.sources.operators?.installOwn?.(accountId) ?? Promise.resolve(false) },
    imports: { find: (tenant) => handed.sources.imports?.find(tenant) ?? Promise.resolve(null) },
    members: { find: (tenant) => firstOf(handed.members.map((source) => () => source.find(tenant))) },
    switches: laterSwitches(() => handed.sources.switches),
    writeHolds: writeHoldsSource(migrator),
    sendLimits: { on: (tenant, grantId) => handed.sources.sendLimits?.on(tenant, grantId) ?? Promise.resolve(false) },
    approvals,
  };
  const permissions = createPermissionCheck({ db, sources });

  let catalog: readonly AnyTool[] = [];
  let composedRuntime: Runtime | null = null;
  const runtime = (): Runtime => {
    if (!composedRuntime) throw new Error('the runtime is made once every module has composed');
    return composedRuntime;
  };
  const recordHooks: { undoTargets: UndoTargets; fileOwners: FileOwners; tools: Record<string, AnyTool> } = { undoTargets: {}, fileOwners: {}, tools: {} };
  const files = postgresFileStore(migrator);
  const search = searchIndexFromEnv(env, migrator.options);
  const fileHost = new URL(config.fileOrigin).host;
  const neutral = config.neutralDomain === null ? {} : { neutralDomain: config.neutralDomain };
  const trust: ProxyTrust = { trustedProxies: config.trustedProxies, peerAddress: firstPeerLogged(peerAddressOf, config.trustedProxies), forwardedHost: false };
  const parts: Part[] = [];
  const add = (part: Part): void => {
    parts.push(part);
    Object.assign(recordHooks.undoTargets, part.undoTargets);
    Object.assign(recordHooks.fileOwners, part.fileOwners);
  };

  const recoveryDir = env['MADOS_JOURNAL_DIRECTORY'];
  const thirdDir = env['MADOS_JOURNAL_THIRD_DIRECTORY'];
  const recoveryBucket = env['MADOS_JOURNAL_BUCKET'];
  const thirdBucket = env['MADOS_JOURNAL_THIRD_BUCKET'];
  if ((recoveryDir || thirdDir) && (!recoveryDir || !thirdDir || recoveryDir === thirdDir || recoveryBucket || thirdBucket)) {
    throw new Error('Set two different recovery journal directories, or configure journal buckets.');
  }
  const stores = recoveryDir && thirdDir ? {
    recovery: fileJournalStore({ directory: recoveryDir, name: 'recovery' }),
    third: fileJournalStore({ directory: thirdDir, name: 'third' }),
  } : recoveryBucket && thirdBucket ? {
    recovery: gcsJournalStore({ bucket: recoveryBucket, token: metadataToken(), name: 'recovery' }),
    third: gcsJournalStore({ bucket: thirdBucket, token: metadataToken(), name: 'third' }),
  } : null;
  const journal = stores
      ? createJournalWriter({
          migrator,
          ...stores,
          cell: env['MADOS_CELL'] ?? config.environment,
          region: env['MADOS_REGION'] ?? 'unknown',
          onOutage: (error) => log('ERROR', 'PAGE: neither recovery journal bucket takes entries; the cell holds marketing sends until it catches up', { error }),
          onError: onError('journal'),
        })
      : null;
  const inbound = inboundFromEnv(env, config.key('inbound-archive'));
  if (journal) {
    parts.push({
      name: 'journal',
      tools: [],
      start: () => {
        journal.start();
        return { stop: () => journal.stop() };
      },
    });
  }

  const records: RecordsModule = createRecords({
    pools,
    db,
    now,
    permissions,
    undoTargets: recordHooks.undoTargets,
    fileOwners: recordHooks.fileOwners,
    tools: recordHooks.tools,
    runtime,
    fileOrigin: config.fileOrigin,
    fileSecret: config.key('file-links'),
    onError: onError('records.bulk'),
  });
  add({ name: 'records', tools: records.tools, routes: [{ path: '/files/*', host: (host) => host === fileHost, fetch: (request) => records.files.fetch(request) }], close: () => records.bulk.stop() });

  const contacts = createContacts({
    pools,
    db,
    files,
    awaitJournal: journal !== null,
    onError: onError('contacts.erasures'),
  });
  add({ name: 'contacts', tools: contacts.tools, undoTargets: contacts.undoTargets, fileOwners: contactFileOwners, close: () => contacts.erasures.stop() });

  const hostTenant = (place: { accountId: string; host: string }): TenantContext => ({
    accountId: place.accountId,
    subAccountId: null,
    principal: { kind: 'visitor', id: `host:${place.host}:sign-in-service` },
    permissionVersion: 1,
  });
  const signIn =
    config.zitadel?.systemKey
      ? zitadelSignIn({
          url: config.zitadel.url,
          systemKey: config.zitadel.systemKey,
          ...(config.zitadel.audience ? { audience: config.zitadel.audience } : {}),
          pool: migrator,
          outside: (url: string) => outsideJson(url, internet),
          sealKey: config.key('passkey-sessions'),
          social: {
            hosts: [...config.appHosts, ...config.signupHosts],
            clients: { google: socialClient(env['MADOS_SIGNIN_GOOGLE_CLIENT_ID'], env['MADOS_SIGNIN_GOOGLE_CLIENT_SECRET']), microsoft: socialClient(env['MADOS_SIGNIN_MICROSOFT_CLIENT_ID'], env['MADOS_SIGNIN_MICROSOFT_CLIENT_SECRET']) },
            failed: (error) => log('WARNING', 'Social sign-in clients could not be kept in the sign-in service', { error: error instanceof Error ? error.message : String(error) }),
          },
          appSecrets: {
            keep: (place, value) => db.withTenantClient(hostTenant(place), (client) => secrets.put(client, { purpose: 'identity.app-client', value })),
            read: (place, secretId) => db.withTenantClient(hostTenant(place), (client) => secrets.get(client, secretId, 'identity.app-client')),
          },
          onAudit: (line) => log('INFO', 'App authorisation', { ...line }),
          onReuse: (line) => log('WARNING', 'Refresh handle reused: chain ended', { ...line }),
        })
      : null;
  const installHost = config.appHosts[0]?.trim().toLowerCase() || null;
  if (signIn !== null && installHost !== null && (config.role === 'api' || config.role === 'all')) {
    void signIn.passwords.socialProviders(installHost).then(
      (providers) => log('INFO', 'Social sign-in offered on the install host', { host: installHost, providers }),
      (error: unknown) => log('WARNING', 'Social sign-in could not be read on the install host', { host: installHost, error: error instanceof Error ? error.message : String(error) }),
    );
  }
  const edge =
    env['MADOS_CLOUDFLARE_ZONE_ID'] && env['MADOS_CLOUDFLARE_API_TOKEN']
      ? cloudflareEdge({
          zoneId: env['MADOS_CLOUDFLARE_ZONE_ID'],
          apiToken: env['MADOS_CLOUDFLARE_API_TOKEN'],
          ...(env['MADOS_EDGE_ORIGIN'] ? { origin: env['MADOS_EDGE_ORIGIN'] } : {}),
          fetch: (request) => fetch(request),
        })
      : null;
  const brands = createBrands({
    pools,
    installLinks: { termsUrl: httpsSetting(env['MADOS_TERMS_URL']), privacyUrl: httpsSetting(env['MADOS_PRIVACY_URL']) },
    ...(env['MADOS_GOOGLE_APP_NAME']?.trim() ? { googleAppName: env['MADOS_GOOGLE_APP_NAME'].trim() } : {}),
    dns: systemDns,
    now,
    key: config.key('brand-images'),
    ...neutral,
    onError: onError('brands.hosts'),
    ...(signIn ? { signInHosts: signIn.hosts } : {}),
    ...(edge ? { edge } : {}),
    portalDomains: sitesPortalDomains(pools.migrator),
  });
  add({ name: 'brands', tools: brands.tools, undoTargets: brands.undoTargets, routes: [{ path: '/brand-images/*', fetch: (request) => brands.images.fetch(request) }], close: () => brands.hosts.stop() });

  const links = createLinks({
    pools,
    runtime,
    now,
    key: config.key('links-contacts'),
    linkHost: brandLinkHost({ migrator, ...neutral }),
    hostOf: (request) => requestOrigin(request, trust)?.host ?? new URL(request.url).host,
    visitor: (request) => ({ address: requestOrigin(request, trust)?.clientAddress ?? null, ...edgePlace(request, trust) }),
  });
  add({ name: 'links', tools: links.tools, undoTargets: links.undoTargets, routes: links.service.paths.map((path) => ({ path: `${path}*`, fetch: (request: Request) => links.service.fetch(request) })) });

  const affiliates = createAffiliates({
    pools,
    runtime,
    now,
    linkHost: brandLinkHost({ migrator, ...neutral }),
    hostOf: (request) => requestOrigin(request, trust)?.host ?? new URL(request.url).host,
    addressOf: (request) => requestOrigin(request, trust)?.clientAddress ?? null,
  });
  add({ name: 'affiliates', tools: affiliates.tools, undoTargets: affiliates.undoTargets, routes: affiliates.service.paths.map((path) => ({ path: `${path}*`, fetch: (request: Request) => affiliates.service.fetch(request) })) });

  const prospectSender = brandSender({ migrator, ...neutral });
  const prospectsThroughRelay = () =>
    relayProspectData(relay.connector, () => {
      const standing = relayLink.standingNow();
      const vendor = standing?.prospecting?.vendor;
      return vendor !== undefined && standing?.seams.includes(prospectSeam(vendor).name) ? vendor : null;
    });
  const prospecting = createProspecting({
    pools,
    runtime,
    provider: {
      get available() {
        return prospectsThroughRelay().available === true;
      },
      get name() {
        return prospectsThroughRelay().name;
      },
      search: (query) => prospectsThroughRelay().search(query),
      audit: (business) => prospectsThroughRelay().audit(business),
    },
    linkHost: brandLinkHost({ migrator, ...neutral }),
    brandName: async (accountId, subAccountId) => (await prospectSender(accountId, subAccountId))?.name ?? null,
    hostOf: (request) => requestOrigin(request, trust)?.host ?? new URL(request.url).host,
  });
  add({ name: 'prospecting', tools: prospecting.tools, undoTargets: prospecting.undoTargets, routes: prospecting.service.paths.map((path) => ({ path: `${path}*`, fetch: (request: Request) => prospecting.service.fetch(request) })) });

  const marketplace = createMarketplace({ pools: { migrator } });
  add({ name: 'marketplace', tools: marketplace.tools, undoTargets: marketplace.undoTargets });

  const turnstile = config.turnstile ? { turnstile: createTurnstile(config.turnstile) } : {};
  const serviceHosts = Object.entries(env).flatMap(([key, value]) =>
    value && /^MADOS_.*(?:_HOSTS?|_ORIGIN|_DOMAIN|_BASE|_ZONE|_URL)$/.test(key) ? value.split(',') : [],
  );
  const agencyTarget = env['MADOS_EDGE_TARGET']?.toLowerCase();
  const routesToAgency = agencyTarget ? async (host: string) => {
    try {
      return (await dns.resolveCname(host)).some((target) => target.toLowerCase().replace(/\.$/, '') === agencyTarget);
    } catch (error) {
      if (['ENOTFOUND', 'ENODATA'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
      throw error;
    }
  } : undefined;
  const guideBy: { wallet: ((item: string, units: number) => number) | null } = { wallet: null };
  const marginsBy: { read: ReturnType<typeof planMargins> } = { read: planMargins(null) };
  const margins: ReturnType<typeof planMargins> = (accountId, db) => marginsBy.read(accountId, db);
  const linkBy: { link: RelayLink | null } = { link: null };
  const account = createAccount({
    ...(config.neutralDomain ? { workspaceAddresses: workspaceAddresses(migrator, config.neutralDomain, serviceHosts, routesToAgency) } : {}),
    restartQuotePool: pools.migrator,
    ...turnstile,
    signupHosts: config.signupHosts,
    signupOwnerHost: signupOwnerHost(migrator, brandAppHost({ migrator, liveOnly: true })),
    signupMade: signupMade(migrator, brandAppHost({ migrator, ...neutral })),
    handoverKey: config.key('signup-handover'),
    setupTokenSha256: config.setupTokenSha256,
    guidePrice: () => guideBy.wallet,
    rebillPricing: createWalletPricing({ migrator, now, ...walletPricing(config, { uses: (provider: RelayProvider) => linkBy.link?.uses(provider) ?? false }), margins }),
  });
  handed.sources.switches = createModuleSwitches(migrator);
  handed.sources.workflows = createPlanPrincipals(migrator);
  add({
    name: 'account',
    tools: account.tools,
    undoTargets: account.undoTargets,
    start: () => startPlanSetup({ migrator, runtime, onError: onError('account.plan-setup') }),
  });

  holdMoneyCallsBy(chargeHoldGate(migrator));
  const stripeSet = stripeSettings(env);
  const stripe = stripeSet
    ? stripeProvider({
        secretKey: stripeSet.secretKey,
        publishableKey: stripeSet.publishableKey,
        hookBase: config.hookBase,
        eventSecret: config.key('stripe-events').toString('base64url'),
        linkKey: config.key('stripe-onboarding'),
        tax: stripeSet.tax,
        fetch: (url, init) => fetch(url, init),
        ...(stripeSet.apiVersion === null ? {} : { apiVersion: stripeSet.apiVersion }),
        now,
      })
    : null;
  if (stripe && stripeSet) {
    const hooks = stripeHooks({
      stripe,
      webhookSecrets: stripeSet.webhookSecrets,
      paymentAccountOf: (providerAccountId) => eventPaymentAccount(migrator, stripe.id, providerAccountId),
      isAccountHost: async (providerAccountId, host) => {
        const { rows } = await migrator.query(
          `SELECT 1 FROM payments.accounts a JOIN identity.hosts h ON h.account_id = a.account_id AND h.kind = 'app' AND h.removed_at IS NULL
            WHERE a.provider = $1 AND a.provider_account_id = $2 AND a.deleted_at IS NULL AND h.host = $3 LIMIT 1`,
          [stripe.id, providerAccountId, host.toLowerCase()],
        );
        return rows.length > 0;
      },
      deliver: async (body) => {
        if (!front.deliver) throw new Error('a Stripe event came before the API was composed');
        return front.deliver('/payments/events/receive', body);
      },
      now,
      log,
    });
    const onHookHost = (host: string): boolean => host === new URL(config.hookBase).host;
    add({
      name: 'stripe',
      tools: [],
      routes: [
        { path: `${STRIPE_HOOKS}/*`, method: 'POST', host: onHookHost, fetch: (request) => hooks.post(request) },
        { path: `${STRIPE_HOOKS}/*`, method: 'GET', host: onHookHost, fetch: (request) => hooks.get(request) },
      ],
    });
  }
  const relayPaymentsHeld: { now: PaymentProvider | null } = { now: null };
  const relayPayments = new Proxy({ id: RELAY_STRIPE } as PaymentProvider, { get: (target, name) => Reflect.get(relayPaymentsHeld.now ?? target, name) as unknown });
  const ownAtRelay = stripe === null ? await readOwnPayments(migrator).catch(() => null) : null;
  const ourPayments = stripe ?? (ownAtRelay === null ? paymentProviderNotSetUp() : ownBusinessPayments(relayPayments, () => ownAtRelay));
  const paysOwn = stripe !== null || ownAtRelay !== null;
  const outbound: { email: () => SendProvider | undefined } = { email: () => undefined };
  const emailZones = emailZonesFromEnv(env);
  const brandMail = brandSender({ migrator, ...neutral, key: config.key('brand-images') });
  const platformSender = async (accountId: string, subAccountId: string | null, brandId?: string) => {
    const found = await brandMail(accountId, subAccountId, brandId);
    if (found === null || emailZones === null || config.neutralDomain === null) return found;
    const domain = found.address.slice(found.address.lastIndexOf('@') + 1);
    return domain === config.neutralDomain || domain.endsWith(`.${config.neutralDomain}`) ? { ...found, address: `no-reply@${emailZones.neutralDomain}` } : found;
  };
  const platformMail = async (email: OutgoingEmail): Promise<{ unconfirmed: string[] }> => {
    const unconfirmed: string[] = [];
    const provider = outbound.email();
    if (provider === undefined) throw new Error('No email provider is set up here: set up SES (MADOS_SES_*) or SMTP (MADOS_SMTP_*), or connect a relay.');
    const named = /^\s*(?:"((?:[^"\\]|\\.)*)"|([^<]*?))\s*<([^<>]+)>\s*$/.exec(email.from);
    const fromName = named ? (named[1] !== undefined ? (JSON.parse(`"${named[1]}"`) as string) : (named[2] ?? '')).trim() : '';
    const from = named?.[3] ?? email.from;
    const stopped = await platformMailSuppressed(migrator, email.to);
    for (const to of email.to) {
      if (stopped.has(to.trim().toLowerCase())) {
        log('INFO', 'platform mail not sent: the address is suppressed', { reason: stopped.get(to.trim().toLowerCase())?.reason });
        continue;
      }
      const ref = email.key === undefined ? `platform:${randomUUID()}` : `platform:${email.key}:${createHash('sha256').update(to.trim().toLowerCase()).digest('hex').slice(0, 24)}`;
      const write = { asked: false };
      let result: Awaited<ReturnType<SendProvider['send']>>;
      try {
        result = await provider.send(
          {
            ref,
            channel: 'email',
            to,
            from,
            ...(fromName === '' ? {} : { fromName }),
            subject: email.subject,
            body: email.text,
            html: email.html,
            purpose: 'transactional',
            tracking: { opens: false, clicks: false },
            ...(email.subAccountId === undefined ? {} : { subAccountId: email.subAccountId }),
            ...(email.headers === undefined ? {} : { headers: email.headers }),
            ...(email.attachments === undefined ? {} : { media: email.attachments }),
          },
          {
            timeoutMs: provider.timeoutMs ?? DEFAULT_SEND_TIMEOUT_MS,
            mayWrite: () => {
              write.asked = true;
              return true;
            },
          },
        );
      } catch (error) {
        if (!write.asked) throw error;
        result = { status: 'uncertain' };
      }
      if (result.status === 'uncertain' || (result.status === 'not_written' && write.asked)) {
        log('WARNING', 'platform mail may have gone: kept as sent, unconfirmed, and not sent again', { ref });
        unconfirmed.push(to);
        continue;
      }
      if (result.status !== 'sent') throw new Error(`The platform's email to ${to} did not go: ${'reason' in result && result.reason !== undefined ? result.reason : result.status}`);
    }
    return { unconfirmed };
  };
  const plans = withMargins(plansFromSettings(env), priceList.planMargins);
  marginsBy.read = planMargins(config.billingOff || !paysOwn ? null : plans);
  const billing = createBilling({
    pools,
    provider: ourPayments,
    plans,
    off: config.billingOff || !paysOwn,
    sendEmail: platformMail,
    ...(emailZones === null ? {} : { from: `${productName()} Billing <billing@${emailZones.neutralDomain}>` }),
    now,
    ...(worker ? { pollMs: 60_000 } : {}),
    onError: (source, error) => onError(`billing ${source}`)(error),
  });
  add({ name: 'billing', tools: billing.tools, undoTargets: billing.undoTargets, close: () => billing.close() });

  const ownCarrier: { twilio: Twilio | null } = { twilio: null };
  const carrierFiles = carrierStore(migrator);
  const telnyx = createTelnyx({
    hookBase: config.hookBase, eventKey: config.key('telnyx-events'),
    putMedia: (type, bytes) => carrierFiles.putMedia(type, bytes),
    ...(outside ? { transport: gated(httpsTransport(), (call) => call.host, outside) } : {}),
  });
  const telnyxDirectory = telnyxVoiceStore(migrator, createTenantDatabase(side));
  const nativePhoneEvents = {
    findConnection: (provider: string, ref: string) => findProviderConnection(app, provider, ref),
    deliver(path: string, body: string) {
      if (!front.deliver) throw new Error('The voice event came before the API was composed.');
      return front.deliver(path, body);
    },
  };
  const roomKey = config.key('room-sip-logins');
  const roomLogin = (room: string) => roomSipLogin(roomKey, room);
  const sipLogin = (address: string) => {
    const room = /^sip:([^@;]+)@/.exec(address)?.[1];
    return room !== undefined && (rooms ?? relay.rooms).sipAddress(room) === address ? roomLogin(room) : null;
  };
  const telnyxVoice = createTelnyxVoice({
    store: telnyxDirectory, hookBase: config.hookBase, eventKey: config.key('telnyx-native-voice'),
    onError: onError('telnyx.voice'), credentialsRefused: telnyxVoiceHealth(nativePhoneEvents),
    ...(env['LIVEKIT_SIP_DOMAIN'] ? { sipDomain: env['LIVEKIT_SIP_DOMAIN'] } : {}),
    sipLogin,
    ...(outside ? { transport: gated(httpsTransport(), (call) => call.host, outside) } : {}),
  });
  const sipCarrier = env['LIVEKIT_URL'] && env['LIVEKIT_API_KEY'] && env['LIVEKIT_API_SECRET'] && env['LIVEKIT_SIP_DOMAIN']
    ? liveKitSipCarrier({
      url: env['LIVEKIT_API_URL'] || env['LIVEKIT_URL'], apiKey: env['LIVEKIT_API_KEY'], apiSecret: env['LIVEKIT_API_SECRET'],
      host: env['LIVEKIT_SIP_DOMAIN'], eventKey: config.key('sip-carrier-events'), onError: onError('sip-carrier'),
      deliver: (path, body) => nativePhoneEvents.deliver(path, body),
    })
    : null;
  const ownEmail = createOwnEmailProviders({
    credentials: ownEmailCredentials(migrator, db),
    lookup: sentLookup(migrator),
    now,
    ...(outside ? { transport: gated(httpsTransport(), (call) => call.host, outside) } : {}),
  });
  const relayOwn: { ai?: boolean; phone?: boolean; email?: boolean; networks?: boolean } = { ai: config.vertex !== null };
  const relayLink = createRelayLink({
    migrator,
    fixed: config.relay,
    defaultUrl: config.relayConnectUrl,
    fetch: (request) => fetch(request),
    key: config.key('relay-connect'),
    firstAccount: () => firstRunAccount(migrator),
    own: relayOwn,
    hookBase: config.hookBase,
    onError: onError('relay.connection'),
  });
  linkBy.link = relayLink;

  const billedBy: {
    twilio: ((day: string) => Promise<{ ref: string; cost: bigint }[]>) | null;
    twilioFees: ((day: string) => Promise<{ subAccountId: string; kind: string; cost: bigint }[]>) | null;
  } = { twilio: null, twilioFees: null };
  const ratesBy: { twilio: SupplierRates | null } = { twilio: null };
  const wallet = createWalletTools({
    pools,
    providerBilling: {
      records: (provider, day) => (provider === 'twilio' && billedBy.twilio !== null ? billedBy.twilio(day) : Promise.resolve(null)),
      fees: { provider: 'twilio', kindOf: feeKindOf, billed: (day) => (billedBy.twilioFees === null ? Promise.resolve(null) : billedBy.twilioFees(day)) },
    },
    supplier: { rates: () => supplierRates(config, relayLink, ratesBy.twilio), pricing: priceList.supplier },
    now,
    platformPayments: config.billingOff || !paysOwn ? platformPaymentsNotSetUp() : cardOnFile({ pools, provider: ourPayments }),
    clientCards: clientCards({ migrator, providers: [...(stripe ? [stripe] : []), relayPayments], sellingAccount: brandPaymentAccount({ migrator }) }),
    ...(stripe ? { platformEvents: { provider: stripe.id, secret: stripe.signingSecret(null) } } : ownAtRelay !== null ? { platformEvents: { provider: RELAY_STRIPE, secret: relayPaymentSecret(config)(null) } } : {}),
    priceBook: priceList.book,
    ...walletPricing(config, relayLink),
    margins,
    onError: onError('wallet.usage'),
    runtime,
  });
  await wallet.ready;
  guideBy.wallet = wallet.reservations.guidePrice;
  add({ name: 'wallet', tools: wallet.tools, undoTargets: wallet.undoTargets, close: () => wallet.close() });

  const live = liveFromEnv(env);
  const scriptsDomain = env['MADOS_SCRIPTS_DOMAIN']?.trim().toLowerCase() || (config.neutralDomain === null ? null : `scripts.${config.neutralDomain}`);
  const platform = createPlatform({
    pools,
    signupHosts: config.signupHosts,
    signupNotify: config.signupNotifyEmail,
    installHost,
    mcpHost: config.mcpHost ?? null,
    parkedModules: config.parkedModules,
    workspaceAppHost: brandAppHost({ migrator, liveOnly: true }),
    db,
    now,
    sendEmail: platformMail,
    relay: relayLink,
    relayOwnPayments: (o) => openOwnBusiness(relayPayments, o),
    ownProviders: ownProvidersOf(ownCarrier, ownEmail, telnyx, sipCarrier),
    sipCarrierAccounts: config.sipCarrierAccounts,
    ...(signIn ? { passwords: signIn.passwords } : {}),
    ...(signIn?.apps ? { appClients: signIn.apps } : {}),
    sender: platformSender,
    systemEmails: brandSystemEmails({ migrator }),
    ...(emailZones !== null ? { fallbackDomain: emailZones.neutralDomain } : config.neutralDomain === null ? {} : { fallbackDomain: config.neutralDomain }),
    fetch: (url: string, init?: RequestInit) => tenantAddressFetch(url, init, internet),
    linkKey,
    scriptKey: config.key('scripts').toString('base64url'),
    catalog: () => catalog,
    onError: onError('platform.worker'),
    search: { index: search },
    ...(live ? { live: { publisher: centrifugoPublisher(live.api), tokenSecret: live.tokenSecret, url: live.url } } : {}),
    runtime,
    front: (request) => answer(request),
    scriptFrames: { ...(scriptsDomain === null ? {} : { domain: scriptsDomain }) },
  });
  const grants = createGrantSeams({ migrator, catalog: () => catalog });
  handed.sources.grants = grants.source;
  handed.grants = grants.lookup;
  const appSeams = createAppSeams({ migrator, catalog: () => catalog, now });
  handed.credentials = appSeams.credentials;
  handed.apps.push(appSeams.apps);
  handed.sources.operators = appSeams.operators;
  handed.sources.sendLimits = createSendLimitSource({ migrator });
  handed.sources.imports = createImportSource({ migrator });
  const { scriptFrames } = platform;
  add({
    name: 'platform',
    tools: platform.tools,
    undoTargets: platform.undoTargets,
    sendProviders: platform.sendProviders,
    routes: [{ path: '*', host: (host) => scriptFrames.matches(host), fetch: (request) => scriptFrames.fetch(request) }],
    close: async () => {
      await platform.appClients?.stop();
      platform.sessionEnds?.stop();
      await platform.worker.stop();
      await platform.searchFeed?.stop();
      await platform.liveFeed?.stop();
    },
  });

  const companies = createCompanies({ db, files });
  add({ name: 'companies', tools: companies.tools, undoTargets: companies.undoTargets, fileOwners: companies.fileOwners });
  const objects = createCustomObjects({ files });
  add({ name: 'custom-objects', tools: objects.tools, undoTargets: objects.undoTargets, fileOwners: objects.fileOwners });
  const opportunities = createOpportunities({ files, backgroundImports: true });
  add({ name: 'opportunities', tools: opportunities.tools, undoTargets: opportunities.undoTargets, fileOwners: opportunities.fileOwners });
  const tasks = createTasks({ now });
  add({ name: 'tasks', tools: tasks.tools, undoTargets: tasks.undoTargets });
  const helpdesk = createHelpdesk();
  add({ name: 'helpdesk', tools: helpdesk.tools, undoTargets: helpdesk.undoTargets });
  const shared = createSharedItems();
  add({ name: 'shared-items', tools: shared.tools, undoTargets: shared.undoTargets });

  const consent = createConsent({
    pools,
    files,
    hashKey: config.key('consent-destinations').toString('base64url'),
    now,
    onError: onError('consent.erasures'),
    links: { key: config.key('consent-links'), host: brandLinkHost({ migrator }), origin: config.linkOrigin },
    runtime,
  });
  const confirmConsent = consent.confirm;
  add({
    name: 'consent',
    tools: consent.tools,
    undoTargets: consent.undoTargets,
    routes: confirmConsent ? (['GET', 'POST'] as const).map((method) => ({ path: CONSENT_CONFIRM_PATH, method, fetch: (request: Request) => confirmConsent.fetch(request) })) : [],
    close: () => consent.erasures.stop(),
  });

  const slackApp = slackAppFromEnv(env);
  const signInConfirmation = signInRecipient(migrator, [...config.appHosts, ...config.signupHosts].map((host) => host.trim().toLowerCase()));
  const slackSignIn = createSignIn({ key: config.key('slack-sign-in'), hookBase: config.hookBase, now, purpose: 'slack', path: SLACK_CALLBACK_PATH, confirmation: signInConfirmation });
  const slackHookHost = new URL(config.hookBase).host;
  const integrations = createIntegrations({
    slack: slackApp ? slackWebApi(slackApp, { caller: callerFor(internet, SLACK_HOSTS), redirectUri: slackSignIn.redirectUri(SLACK_NETWORK) }) : NO_SLACK,
    ...(slackApp ? { signIn: slackSignIn } : {}),
    now,
    findConnection: (provider, ref) => findProviderConnection(app, provider, ref),
  });
  const slackHandshakeOf = slackApp ? slackHandshake(slackApp.signingSecret, now) : null;
  add({
    name: 'integrations',
    tools: integrations.tools,
    undoTargets: integrations.undoTargets,
    routes: slackApp ? [{ path: `${SLACK_CALLBACK_PATH}/:network`, method: 'GET', host: (host) => host === slackHookHost, fetch: (request) => slackSignIn.callback(request) }] : [],
  });

  const snapshots = createSnapshots({ linkHost: brandLinkHost({ migrator, ...neutral }) });
  add({ name: 'snapshots', tools: snapshots.tools, undoTargets: snapshots.undoTargets, start: () => startPurchaseImports({ migrator, runtime, onError: onError('snapshots.purchase-imports') }) });

  const media = createMedia({ files, links: records.links, now });
  add({ name: 'media', tools: media.tools, undoTargets: media.undoTargets });

  const builder = createBuilder({
    db,
    pools,
    now,
    media: (url) => records.files.fetch(new Request(url)),
    previewKey: config.key('builder-previews'),
    ...(config.previewOrigin ? { previewOrigin: config.previewOrigin } : {}),
    ...(config.sitesDomain ? { sitesDomain: config.sitesDomain } : {}),
  });
  const { previews, sites } = builder.hosts;
  add({
    name: 'builder',
    tools: builder.tools,
    undoTargets: builder.undoTargets,
    routes: [
      { path: '*', host: (host) => host === previews.host, fetch: (request) => previews.fetch(request) },
      { path: '*', host: (host) => sites.matches(host), fetch: (request) => sites.fetch(request) },
    ],
  });

  const reporting = createReporting({
    pools,
    db,
    files,
    now,
    consume: worker,
    metrics: [...MARKETING_METRICS, ...AFFILIATE_METRICS],
    links: { key: config.key('report-links'), host: brandLinkHost({ migrator, ...neutral }), origin: config.linkOrigin, sender: brandSender({ migrator, ...neutral }) },
    runtime,
  });
  const unsubscribe = reporting.unsubscribe;
  add({
    name: 'reporting',
    tools: reporting.tools,
    undoTargets: reporting.undoTargets,
    fileOwners: reporting.fileOwners,
    close: async () => {
      await reporting.rollups.stop();
      await reporting.facts.stop();
    },
  });

  const codeRuntime = createCodeRuntime({ network: internet, total: config.workflowCodeConcurrency, perTenant: 2 });
  const workflows = createWorkflows({ db, catalogue: () => catalog, hookBase: config.hookBase, codeRuntime, migrator, network: internet, now, guidePrice: wallet.reservations.guidePrice });
  add({ name: 'workflows', tools: workflows.tools, undoTargets: workflows.undoTargets, close: () => codeRuntime.close(), start: () => startMetricsBackfill({ migrator, runtime, onError: onError('workflows.metrics-backfill') }) });

  const calendarSignIn = createSignIn({ key: config.key('calendar-sign-in'), hookBase: config.hookBase, now, purpose: 'calendar', path: CALENDAR_CALLBACK_PATH, confirmation: signInConfirmation });
  const calendarHookHost = new URL(config.hookBase).host;
  const calendarApps = calendarAppsFromEnv(env);
  const mailApps = mailAppsFromEnv(env, config.hookBase);
  const sharedGoogleClient = calendarApps.google !== undefined && calendarApps.google.clientId === mailApps.google?.clientId;
  const calendarProviders = createCalendarProviders({
    system: migrator,
    db: createTenantDatabase(side),
    network: internet,
    hookBase: config.hookBase,
    signIn: calendarSignIn,
    key: config.key('calendar-providers'),
    apps: calendarApps,
    ...(sharedGoogleClient ? {
      async googleWorkspaceAccess(mailboxId, place, provider, force) {
        const scopes = provider === 'google' ? GOOGLE_CALENDAR_SCOPES : provider === 'google-meet' ? GOOGLE_MEET_SCOPES : null;
        if (!scopes) return null;
        const { rows } = await migrator.query<{ credential_ref: string }>(
          `SELECT credential_ref FROM email_mailboxes WHERE account_id = $1 AND sub_account_id = $2 AND owner_id = $3
             AND id = $4 AND provider = 'gmail' AND status = 'connected' AND credential_ref IS NOT NULL`,
          [place.accountId, place.subAccountId, place.userId, mailboxId],
        );
        const ref = rows[0]?.credential_ref;
        return ref ? mailSync.googleWorkspaceAccess(ref, place, scopes.filter((s) => s !== 'openid'), force) : null;
      },
    } : {}),
    now,
    onError: onError('calendars.providers'),
  });
  const relayOutside: { parts: RelayParts['outside'] } = { parts: {} };
  const outsideOf = (name: string | symbol): OutsideProvider | undefined => {
    if (typeof name !== 'string') return undefined;
    const own = Object.hasOwn(calendarProviders.providers, name) ? calendarProviders.providers[name] : undefined;
    const through = relayOutside.parts[name];
    return through ? outsideEither(own, through.provider, through.serves()) : own;
  };
  const outsideProviders = new Proxy(calendarProviders.providers, {
    get: (_own, name) => outsideOf(name),
    has: (_own, name) => outsideOf(name) !== undefined,
    ownKeys: (own) => [...new Set([...Object.keys(own), ...Object.keys(relayOutside.parts)])],
    getOwnPropertyDescriptor: (_own, name) => {
      const value = outsideOf(name);
      return value === undefined ? undefined : { value, enumerable: true, configurable: true, writable: true };
    },
  });
  const calendars = createCalendars({ now, files, migrator, providers: outsideProviders, signIn: calendarSignIn, onError: onError('calendars.sync'), appHost: brandAppHost({ migrator, ...neutral }) });
  add({
    name: 'calendars',
    tools: calendars.tools,
    undoTargets: calendars.undoTargets,
    fileOwners: calendars.fileOwners,
    routes: [
      { path: `${CALENDAR_CALLBACK_PATH}/:network`, host: (host) => host === calendarHookHost, fetch: (request) => calendarSignIn.callback(request) },
      ...calendarProviders.routes.map((route) => ({ path: route.path, method: route.method, host: (host: string) => host === calendarHookHost, fetch: (request: Request) => route.fetch(request) })),
    ],
    start: () => {
      const providers = calendarProviders.start();
      const backfill = startBookingMetricsBackfill({ migrator, runtime, onError: onError('calendars.metrics-backfill') });
      return {
        stop: async () => {
          providers.stop();
          await backfill.stop();
        },
      };
    },
    close: () => {
      calendars.sync.stop();
      calendarProviders.stop();
    },
  });

  const relay = relayFrom(config, relayLink, {
    signInConfirmation,
    fetch: (request) => fetch(request),
    deliver: async (path, body) => {
      if (!front.deliver) throw new Error("the relay's event came before the API was composed");
      return front.deliver(path, body);
    },
    notice: async (body) => {
      if (!front.notice) throw new Error("the relay's notice came before the API was composed");
      return front.notice(body);
    },
    system: migrator,
    outsideNotice: (provider, notice) => calendars.sync.notice(provider, notice),
  });
  relayOutside.parts = relay.outside;
  {
    const relayHost = new URL(config.hookBase).host;
    const reading = relayLink.start();
    add({ name: 'relay', tools: [], routes: [{ ...relay.route, host: (host: string) => host === relayHost }, { ...relay.channelReturn, host: (host: string) => host === relayHost }], close: () => reading.stop() });
  }
  const carrierHookHost = new URL(config.hookBase).host;
  if (sipCarrier !== null) add({ name: 'sip-carrier', tools: [], routes: [{ path: '/livekit/events', method: 'POST', host: (host) => host === carrierHookHost, fetch: sipCarrier.route }] });
  add({
    name: 'telnyx', tools: [], routes: [{
      path: '/telnyx/voice', method: 'POST', host: (host) => host === carrierHookHost,
      fetch: telnyxVoiceEventRoute({
        store: telnyxDirectory, voice: telnyxVoice, now,
        ...nativePhoneEvents,
        async getRecording(url) {
          const result = await reachOut(
            { network: internet, allowHosts: new Set([url.hostname]), blocked: [], maxResponseBytes: 40 * 1024 * 1024, signal: AbortSignal.timeout(15_000) },
            { url: url.toString(), method: 'GET', headers: [], body: null },
          );
          return result.status === 200 ? { bytes: result.body } : null;
        },
      }),
    }, {
      path: '/telnyx/events', method: 'POST', host: (host) => host === carrierHookHost,
      fetch: telnyxEventRoute({
        now, findConnection: (provider, ref) => findProviderConnection(app, provider, ref),
        keyFor: telnyxEventKey(db), receiptRef: telnyx.receiptRef,
        async getMedia(url, maxBytes) {
          const result = await reachOut(
            { network: internet, allowHosts: new Set([url.hostname]), blocked: [], maxResponseBytes: maxBytes, signal: AbortSignal.timeout(10_000) },
            { url: url.toString(), method: 'GET', headers: [], body: null },
          );
          return result.status === 200 ? { bytes: result.body, contentType: new Headers(result.headers).get('content-type') ?? '' } : null;
        },
        deliver(path, body) {
          if (!front.deliver) throw new Error('The carrier post came before the API was composed.');
          return front.deliver(path, body);
        },
      }),
    }, {
      path: '/telnyx/media/*', method: 'GET', host: (host) => host === carrierHookHost,
      fetch: async (request) => stagedMedia(await carrierFiles.media(new URL(request.url).pathname.slice('/telnyx/media/'.length))),
    }],
  });
  const twilio = twilioFromEnv(env, {
    migrator,
    hookBase: config.hookBase,
    key: (purpose) => config.key(purpose),
    sipLogin,
    findConnection: (provider, ref) => findProviderConnection(app, provider, ref),
    deliver: async (path, body) => {
      if (!front.deliver) throw new Error("the carrier's post came before the API was composed");
      return front.deliver(path, body);
    },
    onError: onError('twilio'),
    ...(outside ? { transport: gated(socketTransport, (request) => new URL(request.url).hostname, outside) } : {}),
  });
  ownCarrier.twilio = twilio;
  if (twilio) {
    billedBy.twilio = (day) => twilio.billedOn(day);
    billedBy.twilioFees = async (day) => (await feesOfSubAccounts(migrator, await twilio.feesOn(day))).map((f) => ({ subAccountId: f.subAccountId, kind: f.kind, cost: f.cost }));
  }
  if (twilio) ratesBy.twilio = twilio.rates;
  relayOwn.phone = twilio !== null;
  if (twilio) {
    const twilioHost = new URL(config.hookBase).host;
    add({
      name: 'twilio',
      tools: [],
      sendProviders: twilio.sendProviders,
      routes: twilio.routes.map((route) => ({ ...route, host: (host: string) => host === twilioHost })),
      start: () => {
        let wait = 15_000;
        let again: ReturnType<typeof setTimeout> | null = null;
        const inherit = (): void => {
          void twilio.inheritDialing().catch((error: unknown) => {
            if (wait > 15_000) onError('twilio.dialing')(error);
            again = setTimeout(inherit, wait);
            again.unref();
            wait = Math.min(wait * 2, 10 * 60_000);
          });
        };
        inherit();
        const timer = setInterval(() => {
          void twilio.sweepReviews().catch(onError('twilio.reviews'));
          void twilio.sweepNumbers().catch(onError('twilio.numbers'));
        }, 15 * 60_000);
        return {
          stop: () => {
            clearInterval(timer);
            if (again !== null) clearTimeout(again);
          },
        };
      },
    });
  }

  const adApps = adAppsFromEnv(env);
  const metaSettings = metaFromEnv(env);
  const meta = metaSettings ? metaMessaging({ app: metaSettings.app, leadgen: adApps.meta?.sharedMessagingApp === true, network: internet, system: migrator, pinKey: config.key('whatsapp-pin'), onError: onError('conversations.meta') }) : null;
  const metaHooks =
    meta && metaSettings
      ? metaWebhook({
          app: metaSettings.app,
          verifyToken: metaSettings.verifyToken,
          sends: meta.sends,
          numbers: meta.numbers,
          findConnection: (ref) => findProviderConnection(app, META_PROVIDER, ref),
          deliver: async (body, signature) => {
            const answer = await front.meta?.(body, signature);
            if (answer === undefined) throw new Error("Meta's webhook came before the API was composed");
            return answer;
          },
          onError: onError('conversations.meta-webhook'),
          log,
        })
      : null;
  const verifyToken = env['MADOS_META_WEBHOOK_VERIFY_TOKEN']?.trim();
  const metaRoute = verifyToken && (metaHooks || adApps.meta) ? metaWebhookRoute({
    verifyToken,
    ...(metaHooks ? { messages: metaHooks.messages } : {}),
    ...(adApps.meta ? { leads: {
      secrets: [adApps.meta.clientSecret, ...(adApps.meta.sharedMessagingApp ? metaSettings?.app.previousSecrets ?? [] : [])],
      receive: (notice) => receiveMetaLead(migrator, runtime(), notice),
    } } : {}),
    onError: onError('meta.webhook'),
  }) : null;
  const metaSignIn = meta && metaSettings ? metaConnect({ app: metaSettings.app, configs: metaSettings.configs, key: config.key('meta-sign-in'), hookBase: config.hookBase, now, confirmation: signInConfirmation }) : null;
  const channelProviders: Record<string, ChannelProvider> =
    meta && metaSignIn
      ? {
          whatsapp: { ...meta.connectors.whatsapp, signIn: metaSignIn.signIn('whatsapp') },
          facebook: { ...meta.connectors.facebook, connect: (credentials, o) => meta.connectors.facebook.connect({ ...credentials, redirectUri: metaSignIn.redirectUri('facebook') }, o), signIn: metaSignIn.signIn('facebook') },
          instagram: { ...meta.connectors.instagram, connect: (credentials, o) => meta.connectors.instagram.connect({ ...credentials, redirectUri: metaSignIn.redirectUri('instagram') }, o), signIn: metaSignIn.signIn('instagram') },
        }
      : {};
  const telegram = telegramMessaging(internet, config.hookBase, config.key('telegram-webhook'));
  channelProviders['telegram'] = telegram.connector;
  const conversations = createConversations({
    guidePrice: wallet.reservations.guidePrice,
    db,
    files,
    now,
    findConnection: (provider, ref) => findProviderConnection(app, provider, ref),
    search,
    numbers: {
      secret: (number) => relay.numberWebhooks.secret(number),
      urls: async (path) => [...(twilio ? await twilio.numberWebhooks.urls(path) : []), ...(await relay.numberWebhooks.urls(path))],
    },
    providers: new Proxy(channelProviders, {
      get: (own, channel) => (typeof channel === 'string' && relay.channels[channel] ? channelEither(own[channel], relay.channels[channel].provider, () => relay.channels[channel]?.serves() ?? false) : (Reflect.get(own, channel) as unknown)),
    }),
  });
  const channelHookHost = new URL(config.hookBase).host;
  add({
    name: 'conversations',
    tools: conversations.tools,
    undoTargets: conversations.undoTargets,
    fileOwners: conversations.fileOwners,
    sendProviders: { 'live-chat': LIVE_CHAT_SENDER, telegram: telegram.provider, ...(meta && metaHooks ? { whatsapp: meta.provider, facebook: meta.provider, instagram: meta.provider } : {}) },
    routes: [
      {
        path: `${TELEGRAM_PATH}/:bot`, method: 'POST', host: (host) => host === channelHookHost,
        fetch: (request) => telegramUpdate(request, (body, headers) => {
          if (!front.deliver) throw new Error("Telegram's webhook came before the API was composed");
          return front.deliver('/conversations/events/receive', body, headers);
        }),
      },
      ...(metaRoute ? (['GET', 'POST'] as const).map((method) => ({ path: META_WEBHOOK_PATH, method, host: (host: string) => host === channelHookHost, fetch: (request: Request) => metaRoute.fetch(request) })) : []),
      ...(metaSignIn ? [{ path: META_CONNECT_PATH, method: 'GET' as const, host: (host: string) => host === channelHookHost, fetch: (request: Request) => metaSignIn.page(request) }] : []),
    ],
    ...(meta && metaHooks
      ? {
          start: () => {
            const timer = setInterval(() => void meta.sends.sweep().catch(onError('conversations.meta-sweep')), 3_600_000);
            const pages = startPageFields({
              migrator,
              db: createTenantDatabase(side),
              fields: adApps.meta?.sharedMessagingApp ? META_PAGE_LEAD_FIELDS : META_PAGE_FIELDS,
              subscribe: (request) => meta.subscribePage(request),
              revoked: (request) => metaHooks.revoked(request),
              now,
              onError: onError('conversations.meta-page-fields'),
            });
            return {
              stop: async () => {
                clearInterval(timer);
                await pages.stop();
              },
            };
          },
        }
      : {}),
  });

  const whatsAppCalls = meta && metaSettings?.systemUserToken ? metaCalls({ graph: meta.graph, numbers: meta.numbers, systemUserToken: metaSettings.systemUserToken }) : null;
  const withWhatsApp = (carrier: Carrier): Carrier =>
    whatsAppCalls ? { ...carrier, whatsAppCallPermission: (user, business) => whatsAppCalls.permission(user, business), requestWhatsAppCallPermission: (user, business) => whatsAppCalls.request(user, business) } : carrier;
  const withSipCalls = (carrier: Carrier): Carrier => {
    const control: Carrier['control'] = async (ref, change) => {
      if (!ref.startsWith('sip:')) return carrier.control(ref, change);
      if (change.kind === 'hangup' && sipCarrier !== null && (await sipCarrier.hangup(ref))) return { ok: true };
      return { ok: false, reason: "A SIP carrier's call can only be hung up here." };
    };
    return new Proxy(carrier, { get: (target, name, receiver) => (name === 'control' ? control : (Reflect.get(target, name, receiver) as unknown)) });
  };
  const phone = createPhone({
    pools,
    db,
    carrier: withSipCalls(telnyxVoice.wrap(
      either(relayLink, 'phone', withWhatsApp(relay.carrier), withWhatsApp(twilio ? twilioCarrier(twilio) : carrierNotSetUp())),
      telnyxVoiceRedirect({ ...nativePhoneEvents, store: telnyxDirectory, voice: telnyxVoice, now }),
    )),
    now,
    recordingOrigin: config.fileOrigin,
    scriptOrigin: config.fileOrigin,
    recordingSecret: config.key('recordings').toString('base64url'),
    files,
    links: records.links,
    guidePrice: wallet.reservations.guidePrice,
    pricing: createWalletPricing({ migrator, now, ...walletPricing(config, relayLink), margins }),
    prices: () => wallet.routes,
  });
  const scripts = createScriptHost({ migrator, scripts: [POOL_SCRIPT] });
  add({ name: 'phone', tools: phone.tools, undoTargets: phone.undoTargets, fileOwners: phone.fileOwners, routes: [{ path: `/${POOL_SCRIPT.path}/*`, fetch: (request) => scripts.fetch(request) }] });

  const publicDns = {
    async lookup(type: 'TXT' | 'CNAME' | 'MX', host: string): Promise<string[]> {
      try {
        if (type === 'TXT') return (await dns.resolveTxt(host)).map((chunks) => chunks.join(''));
        if (type === 'CNAME') return await dns.resolveCname(host);
        return (await dns.resolveMx(host)).map((mx) => mx.exchange);
      } catch {
        return [];
      }
    },
  };
  const hookHost = new URL(config.hookBase).host;
  const mailSync = createMailSync({
    ...(sharedGoogleClient ? {
      async keepGoogleGrant(ref: string) {
        const { rows } = await migrator.query(
          `SELECT 1 FROM mail_sync.sign_ins m JOIN calendar_providers.sign_ins c
             ON (c.provider_user_id = m.provider_user_id OR (m.provider_user_id = m.address AND c.account_id = m.account_id AND c.user_id = m.user_id))
             WHERE m.ref = $1 AND c.provider IN ('google', 'google-meet')
             AND c.status = 'live' AND c.token_id IS NOT NULL LIMIT 1`, [ref],
        );
        return rows.length > 0;
      },
    } : {}),
    system: migrator,
    db: createTenantDatabase(side),
    fetch: (request) => fetch(request),
    ...mailApps,
    noticeKey: config.key('mail-sync-notices').toString('base64url'),
    notify: async (body) => {
      const answer = await front.notice?.(body);
      if (answer === undefined) throw new Error('the mailbox notice came before the API was composed');
      if (!answer.ok) throw new Error(`email.events.receive answered a mailbox notice with ${answer.status}`);
    },
    onError: onError('mail-sync'),
  });
  const sesEnv = sesFromEnv(env);
  const ses =
    'settings' in sesEnv && emailZones !== null
      ? createSes({
          settings: sesEnv.settings,
          system: migrator,
          zones: emailZones,
          hookBase: config.hookBase,
          noticeKey: config.key('ses-notices'),
          notify: async (body) => {
            const notice = front.notice;
            if (notice === undefined) throw new Error('an SES notice came before the API was composed');
            return notice(body);
          },
          now,
          onError: onError('email.ses'),
          ...(outside ? { transport: gated(httpsTransport(), (call) => call.host, outside) } : {}),
        })
      : null;
  if (ses === null && 'missing' in sesEnv && sesEnv.missing.length < 5) log('INFO', 'SES is not set up', { missing: sesEnv.missing });
  const smtpSettings = smtpFromEnv(env);
  const smtp = ses === null && smtpSettings !== null ? createSmtp({ settings: smtpSettings, system: migrator, now, onError: onError('email.smtp') }) : null;
  if (smtpSettings !== null) log('INFO', smtp === null ? 'SMTP is set up but SES sends here, so SMTP is not used' : 'email goes through SMTP', { host: smtpSettings.host, port: smtpSettings.port });
  relayOwn.email = ses !== null || smtp !== null;
  const mailboxSignIn = createSignIn({ key: config.key('mailbox-sign-in'), hookBase: config.hookBase, now, purpose: 'mailbox', path: MAILBOX_CALLBACK_PATH, confirmation: signInConfirmation });
  const gmailThroughRelay = () => relay.mailbox.serves();
  relayOwn.networks = meta !== null || mailAppsFromEnv(env, config.hookBase).google !== undefined || Object.keys(socialAppsFromEnv(env)).length > 0 || Object.keys(calendarProviders.providers).length > 0;
  const mailboxes = relayMailboxes({
    own: mailSync,
    through: gmailThroughRelay,
    state: (place, origin, userId, provider = 'gmail') => mailboxSignIn.state({ ...place, startedBy: userId ?? null }, provider, origin, userId),
    checkState: (state, place, userId, provider = 'gmail') => mailboxSignIn.check(state, place, provider, userId),
    redirectUri: mailboxSignIn.redirectUri('gmail'),
    redirectUriOf: (provider) => mailboxSignIn.redirectUri(provider),
    start: (input) => relay.signIn.start(input),
    finish: (code, state) => relay.signIn.finish({ code, state }),
    disconnect: (handle) => relay.signIn.disconnect({ handle }),
  });
  const email = createEmail({
    pools,
    linkKey: config.key('email-links').toString('base64url'),
    linkHost: brandLinkHost({ migrator, ...neutral }),
    now,
    dns: publicDns,
    mailboxes,
    consent: true,
    zones: relay.zones(emailZones),
    sending: either(relayLink, 'email', relay.sending, ses?.sending ?? (smtp === null ? relay.noSending : { ...relay.noSending, from: smtp.from })),
    validation: env['MADOS_EMAIL_VERIFICATION']?.trim() === 'ses' && ses !== null ? { check: (addresses) => ses.addressInsights(addresses) } : null,
  });
  add({
    name: 'email',
    tools: email.tools,
    undoTargets: email.undoTargets,
    sendProviders: {
      mailbox: sendThrough([mailSync, () => relay.mailbox.send], {
        send: (request, options) => {
          const handle = handleOf(request.account);
          return handle === null ? mailSync.send(request, options) : relay.mailbox.send.send({ ...request, account: handle }, options);
        },
        lookup: async (ref, options) => {
          const found = await mailSync.lookup(ref, options);
          return found === false && gmailThroughRelay() ? relay.mailbox.send.lookup(ref) : found;
        },
      }),
      ...ownEmail.providers,
      ...(ses !== null ? { email: ses.provider } : smtp !== null ? { email: smtp.provider } : {}),
    },
    routes: [
      { path: `${MAILBOX_CALLBACK_PATH}/:network`, method: 'GET', host: (host) => host === hookHost, fetch: (request) => mailboxSignIn.callback(request) },
      { path: `${MAIL_PUSH_PATH}/*`, method: 'POST', host: (host) => host === hookHost, fetch: (request) => mailSync.receive(request) },
      ...(ses === null ? [] : [{ path: SES_EVENTS_PATH, method: 'POST' as const, host: (host: string) => host === hookHost, fetch: (request: Request) => ses.receive(request) }]),
    ],
    start: () => {
      const sync = startMailboxSync(mailSync, { onError: onError('email.mailbox-sync') });
      const setUp = ses?.start();
      return {
        async stop() {
          setUp?.stop();
          await sync.stop();
        },
      };
    },
    close: () => mailSync.stop(),
  });

  relayPaymentsHeld.now = relay.payments;
  const payments = createPayments({ pools, providers: [relay.payments, ...(stripe ? [stripe] : [])], files, media: (url) => records.files.fetch(new Request(url)), linkHost: brandLinkHost({ migrator, ...neutral }), sellingAccount: brandPaymentAccount({ migrator }), ...(config.payOrigin ? { payOrigin: config.payOrigin } : {}) });
  add({ name: 'payments', tools: payments.tools, undoTargets: payments.undoTargets, fileOwners: payments.fileOwners });

  const social = liveSocial({
    apps: socialAppsFromEnv(env),
    adApps,
    system: migrator,
    db,
    side: createTenantDatabase(side),
    network: internet,
    signInKey: config.key('social-sign-in'),
    signInConfirmation,
    hookBase: config.hookBase,
    verifiedMedia: [config.fileOrigin],
    now,
    onError: onError('marketing.social'),
    files,
    links: records.links,
    relay: { connector: relay.connector, serves: (seam) => relayLink.serves('networks', seam) },
  });
  const socialOn = socialAvailabilityFromEnv(env);
  const marketing = createMarketing({
    leadWebhook: { hookBase: config.hookBase, db, runtime },
    now,
    files,
    links: records.links,
    networks: { reviewSites: social.reviewSites, social: { offered: () => social.offered(), get: (name) => social.get(name) }, ...(socialOn === null ? {} : { socialAvailability: { on: () => socialOn, known: social.known } }), ads: social.ads },
    reviewLinks: { reader: migrator, runtime },
  });
  add({
    name: 'marketing',
    tools: marketing.tools,
    undoTargets: marketing.undoTargets,
    fileOwners: marketing.fileOwners,
    sendProviders: { social: social.provider },
    routes: [
      marketing.leadWebhook,
      { path: SOCIAL_CALLBACK_PATH, host: (host) => host === hookHost, fetch: (request) => social.callback(request) },
      ...REVIEW_LINK_PATHS.map((path) => ({ path, fetch: (request: Request) => marketing.reviewLinks.fetch(request) })),
    ],
  });

  const mediaOrigin = env['MADOS_MEDIA_ORIGIN'] ?? `https://media.${fileHost}`;
  const mediaBucket = env['MADOS_MEDIA_BUCKET'] ?? `${config.environment}-media`;
  const mediaDir = env['MADOS_MEDIA_DIR'] ?? null;
  const mediaStore = mediaDir === null ? gcsVideoStore({ bucket: mediaBucket }) : fileVideoStore({ dir: mediaDir });
  const mediaSigner = cdnSigner({ origin: mediaOrigin, keyName: env['MADOS_MEDIA_CDN_KEY_NAME'] ?? 'media', key: env['MADOS_MEDIA_CDN_KEY'] ?? config.key('media-cdn').subarray(0, 16).toString('base64url') });
  const rooms = liveKitRoomsPortFromEnv(env);
  const meetingRooms = meetingRoomsFromEnv(env, { mediaBucket, read: (bucket, object) => (bucket === mediaBucket ? mediaStore : gcsVideoStore({ bucket })).get(object) });
  const memberships = createMemberships({
    pools,
    ...(meetingRooms ? { rooms: meetingRooms } : {}),
    ...(meetingRooms && env['LIVEKIT_URL'] ? { roomsUrl: env['LIVEKIT_URL'] } : {}),
    ...(signIn ? { passwords: signIn.members } : {}),
    video: {
      store: mediaStore,
      signer: mediaSigner,
      transcoder: ffmpegTranscoder(),
      playerKey: config.key('video-player'),
    },
    onError: onError('memberships.videos'),
  });
  handed.members.push(memberships.members);
  const mediaHost = mediaDir === null ? null : mediaServer({ store: mediaStore, signer: mediaSigner, now });
  add({
    name: 'memberships',
    tools: memberships.tools,
    undoTargets: memberships.undoTargets,
    routes: mediaHost === null ? [] : [{ path: '*', host: (host) => host === mediaHost.host, fetch: (request) => mediaHost.fetch(request) }],
    start: () => {
      memberships.videos.start();
      return { stop: () => memberships.videos.stop() };
    },
  });

  const sitesRuntime = createCodeRuntime({ network: internet });
  const gitSignIn = createSignIn({ key: config.key('git-sign-in'), hookBase: config.hookBase, now, purpose: 'git', path: GIT_CALLBACK_PATH, confirmation: signInConfirmation });
  const githubSettings = githubFromEnv(env);
  const github = githubSettings ? githubProvider(githubSettings, internet, now) : null;
  const githubHooks = github
    ? githubWebhook(async (body, headers) => {
        if (!front.git) throw new Error("GitHub's webhook came before the API was composed");
        return front.git(body, headers);
      })
    : null;
  const relayEdgeNow = relayEdge(relay.connector, () => {
    const standing = relayLink.standingNow();
    return standing?.edge && standing.seams.includes(EDGE_SEAM.name) ? { installId: standing.installId, target: standing.edge.target } : null;
  });
  const edgeThroughRelay: EdgeProvider = new Proxy(NO_EDGE, { get: (target, name) => Reflect.get(relayEdgeNow.target?.() === null ? target : relayEdgeNow, name) as unknown });
  const sitesModule = createSites({
    ...turnstile,
    db,
    pools,
    now,
    codeRuntime: sitesRuntime,
    network: internet,
    previewKey: config.key('site-previews'),
    files,
    runtime,
    ...(env['MADOS_WEB_SITES_DOMAIN'] ? { sitesDomain: env['MADOS_WEB_SITES_DOMAIN'] } : {}),
    ...(env['MADOS_WEB_PREVIEW_DOMAIN'] ? { previewDomain: env['MADOS_WEB_PREVIEW_DOMAIN'] } : {}),
    ...(env['MADOS_EDITOR_DOMAIN'] ? { editorDomain: env['MADOS_EDITOR_DOMAIN'] } : {}),
    edge: edge ?? edgeThroughRelay,
    ...(env['MADOS_EDGE_TARGET'] ? { edgeTarget: env['MADOS_EDGE_TARGET'] } : {}),
    ...(env['MADOS_REDIRECT_ADDRESS'] ? { redirectAddress: env['MADOS_REDIRECT_ADDRESS'] } : {}),
    ...(meetingRooms && env['LIVEKIT_URL'] ? { rooms: meetingRooms, roomsUrl: env['LIVEKIT_URL'] } : {}),
    ...(github ? { git: { name: 'github', provider: github } } : {}),
    findConnection: (provider, ref) => findProviderConnection(app, provider, ref),
    gitSignIn,
  });
  handed.scoped.push(sitesModule.scopedCredentials);
  handed.apps.push(sitesModule.principals.apps);
  const siteHosts = sitesModule.hosts;
  add({
    name: 'sites',
    tools: sitesModule.tools,
    undoTargets: sitesModule.undoTargets,
    fileOwners: sitesModule.fileOwners,
    routes: [
      { path: `${GIT_CALLBACK_PATH}/:network`, host: (host) => host === hookHost, fetch: (request) => gitSignIn.callback(request) },
      ...(githubHooks ? [{ path: githubHooks.path, method: githubHooks.method, host: (host: string) => host === hookHost, fetch: (request: Request) => githubHooks.fetch(request) }] : []),
      { path: '*', host: (host) => siteHosts.sites.matches(host), fetch: (request) => siteHosts.sites.fetch(request) },
      { path: '*', host: (host) => siteHosts.previews.matches(host), fetch: (request) => siteHosts.previews.fetch(request) },
      { path: '*', host: (host) => siteHosts.editors.matches(host), fetch: (request) => siteHosts.editors.fetch(request) },
      { path: '*', host: (host) => siteHosts.forms.matches(host), fetch: (request) => siteHosts.forms.fetch(request) },
      { path: '*', host: (host) => siteHosts.domains.matches(host), fetch: (request) => siteHosts.domains.fetch(request) },
      ...REVIEW_PATHS.map((path) => ({ path, fetch: (request: Request) => sitesModule.reviews.fetch(request) })),
      ...TRACK_PATHS.map((path) => ({ path, fetch: (request: Request) => sitesModule.tracking.fetch(request) })),
    ],
    close: () => sitesRuntime.close(),
  });

  const appBackends = createAppBackends({
    pools,
    codeRuntime: sitesRuntime,
    runtime,
    catalog: () => catalog,
    now,
    guidePrice: wallet.reservations.guidePrice,
    ...(signIn
      ? {
          passwords: {
            setPassword: (place, email, password) => signIn.members.setPassword({ accountId: place.accountId, portalId: place.organizationId, brandId: '' }, email, password),
            checkPassword: (place, email, password) => signIn.members.checkPassword({ accountId: place.accountId, portalId: place.organizationId, brandId: '' }, email, password),
            endSessions: (account, subject) => signIn.members.endSessions(account, subject),
          },
        }
      : {}),
  });
  handed.scoped.push(appBackends.principals.sessions);
  handed.members.push(appBackends.principals.members);
  handed.apps.push(appBackends.principals.apps);
  add({ name: 'app-backends', tools: appBackends.tools, undoTargets: appBackends.undoTargets });

  const searchRegion = config.vertex?.regions[0];
  const grounding = config.vertex && searchRegion
    ? vertexGroundedSearch({ project: config.vertex.project, region: searchRegion, model: DEFAULT_MODELS.text })
    : null;
  const ai = createAi({
    ...(grounding ? { search: {
      provider: grounding.provider,
      answer: (query, signal, reportUsage) => {
        if (relayLink.uses('ai')) throw new Error('Grounded search requires this installation’s own Vertex connection.');
        return grounding.answer(query, signal, reportUsage);
      },
    } } : {}),
    provider: ourModel(config, relayLink, relay.connector),
    ownProviders: { openai: ownKeyModelPort('openai'), anthropic: ownKeyModelPort('anthropic') },
    pricing: createWalletPricing({ migrator, now, ...walletPricing(config, relayLink), margins }),
    switches: createAiSwitches(migrator),
    runtime,
    catalog: () => catalog,
    migrator,
    hookBase: config.hookBase,
    network: internet,
    onError: onError('ai'),
    rooms: rooms ?? relay.rooms,
    roomLogin,
    pools: { app },
    files,
  });
  handed.sources.liveAgents = createLiveAgentSource({ migrator });
  add({
    name: 'ai',
    tools: ai.tools,
    undoTargets: ai.undoTargets,
    start: () => createAgentRunner({ migrator, runtime, onError: onError('ai.agents') }),
    close: async () => {
      await Promise.race([ai.drain(), new Promise<void>((resolve) => setTimeout(resolve, 5_000))]);
    },
  });

  const tools: AnyTool[] = [...createApprovalTools({ db, now }), ...parts.flatMap((part) => part.tools)];
  const registry = createRegistry(tools);
  await syncToolRights(migrator, registry);
  const gaps = await journalGaps(migrator, registry).catch((error: unknown) => ({ tools: [`could not be read: ${String(error)}`], unapplied: [] as string[] }));
  for (const gap of [...gaps.tools, ...gaps.unapplied.map((type) => `${type} is journaled with no applier, so a restore would not apply it again`)]) log('ERROR', 'recovery journal gap', { gap });
  for (const tool of tools) recordHooks.tools[tool.name] = tool;
  catalog = registry.tools;

  const operations = createPostgresOperationStore();
  const requestHost = new AsyncLocalStorage<string>();
  const built = createRuntime({
    registry,
    permissions,
    database: {
      withTenantClient: (ctx, fn) =>
        db.withTenantClient(ctx, async (client) => {
          const at = requestHost.getStore();
          if (at !== undefined) await client.query(`SELECT set_config('mados.request_host', $1, true)`, [at]);
          return fn(client);
        }),
    },
    sideDatabase: createTenantDatabase(side),
    operations,
    now,
    onUnexpectedError: (error, tool) => onError(`tool ${tool}`, { tool })(error),
    reservations: wallet.reservations,
    journal: journal === null ? null : { flush: async () => void (await journal.flush()) },
    inbound,
  });
  composedRuntime = built;

  const provider: OidcProvider = signIn?.keys ?? (config.zitadel ? zitadelKeys(config.zitadel.url) : { keys: () => () => Promise.reject(new Error('no sign-in service on this server')) });
  let sessionsFrom: { value: number | null; at: number } | null = null;
  const frontDoor =
    signIn?.mcp && config.mcpHost
      ? mcpFrontDoor({
          pool: migrator,
          host: config.mcpHost,
          appHost: config.appHosts[0]?.trim().toLowerCase() || null,
          signupHost: config.signupHosts[0] ?? null,
          neutralDomain: config.neutralDomain,
          openaiAppsChallenge: config.openaiAppsChallenge,
          mcp: signIn.mcp,
          passThrough: signIn.passThrough,
          sealKey: config.key('mcp-front-door'),
          now,
        })
      : null;
  const viaFrontDoor = new WeakSet<Request>();
  const authenticate = createAuthenticate({
    now,
    pool: app,
    sessionsFrom: async () => {
      if (sessionsFrom !== null && now() - sessionsFrom.at < 10_000) return sessionsFrom.value;
      const { rows } = await migrator.query<{ cutoff: Date | null }>('SELECT recovery.sessions_from() AS cutoff');
      sessionsFrom = { value: rows[0]?.cutoff?.getTime() ?? null, at: now() };
      return sessionsFrom.value;
    },
    provider,
    trust,
    ...(handed.grants ? { grants: handed.grants } : {}),
    ...(frontDoor ? { front: { via: (request: Request) => viaFrontDoor.has(request), find: (token: string) => frontDoor.find(token) } } : {}),
    ...(handed.credentials ? { credentials: handed.credentials } : {}),
    scoped: { find: (query) => firstOf(handed.scoped.map((lookup) => () => lookup.find(query))) },
    members: memberships.memberSubjects,
    visitorSessionKey: config.key('visitor-sessions'),
    onRefusal: (reason) => log('INFO', 'sign-in refused', { reason }),
  });
  const mcpScripts = createCodeRuntime({ network: NO_NETWORK });
  parts.push({ name: 'mcp-scripts', tools: [], close: () => mcpScripts.close() });
  const api = createApiApp({ runtime: built, authenticate, linkKey, hostOf: (request) => requestOrigin(request, trust)?.host ?? new URL(request.url).host, codeMode: scriptRunner(mcpScripts) });
  const hostOf = (request: Request): string => requestOrigin(request, trust)?.host ?? new URL(request.url).host;
  const viaApi = (request: Request) => requestHost.run(hostOf(request), async () => api.fetch(request));
  const recipient = recipientLinks([...emailRecipientLinks(viaApi), ...(unsubscribe === null ? [] : [reportRecipientLink(unsubscribe)])]);
  const answerFrontDoor = async (door: NonNullable<typeof frontDoor>, request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (!door.isMcp(url.pathname)) return door.fetch(request, requestOrigin(request, trust)?.clientAddress ?? null);
    const signInAgain = () =>
      Response.json({ error: { code: 'unauthenticated', message: 'Sign in again.' } }, { status: 401, headers: { 'WWW-Authenticate': door.challenge(url), 'cache-control': 'no-store' } });
    const presented = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get('authorization') ?? '')?.[1];
    const binding = presented === undefined ? null : await door.find(presented);
    if (binding === null) return signInAgain();
    const inward = new URL(url);
    inward.hostname = binding.host;
    inward.port = '';
    inward.pathname = '/mcp';
    const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.arrayBuffer();
    const forwarded = new Request(inward, { method: request.method, headers: request.headers, ...(body === undefined ? {} : { body }) });
    carryPeer(request, forwarded);
    viaFrontDoor.add(forwarded);
    const answered = await requestHost.run(binding.host, async () => api.fetch(forwarded));
    return answered.status === 401 ? signInAgain() : answered;
  };
  const answer = (request: Request): Promise<Response> => {
    const host = hostOf(request);
    if (frontDoor !== null && host === frontDoor.host) return answerFrontDoor(frontDoor, request);
    if (scriptFrames.matches(host)) return scriptFrames.fetch(request);
    if (recipient.matches(request)) return requestHost.run(host, () => recipient.fetch(request));
    if (slackHandshakeOf && request.method === 'POST' && new URL(request.url).pathname === SLACK_EVENTS_PATH) {
      return requestHost.run(host, async () => (await slackHandshakeOf(request)) ?? api.fetch(request));
    }
    return requestHost.run(host, async () => api.fetch(request));
  };
  const receive = registry.get('email.events.receive');
  if (receive) {
    const url = `${config.hookBase.replace(/\/+$/, '')}${restRoute(receive).path}`;
    front.notice = (body) => answer(new Request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body }));
  }
  front.deliver = (path, body, headers) => answer(new Request(`${config.hookBase.replace(/\/+$/, '')}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body }));
  const gitEvents = registry.get('sites.git.events.receive');
  if (gitEvents) {
    const url = `${config.hookBase.replace(/\/+$/, '')}${restRoute(gitEvents).path}`;
    front.git = (body, headers) => answer(new Request(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body }));
  }
  const channelEvents = registry.get('conversations.events.receive');
  if (channelEvents) {
    const url = `${config.hookBase.replace(/\/+$/, '')}${restRoute(channelEvents).path}`;
    front.meta = (body, signature) => answer(new Request(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature }, body }));
  }
  if (signIn) {
    for (const path of [...(config.edge ? ['/oauth/v2/authorize', '/oauth/v2/token', '/oauth/v2/revoke'] : SIGN_IN_PATHS), ...MCP_PATHS]) api.all(path, (c) => signIn.passThrough.fetch(c.req.raw, hostOf(c.req.raw)));
    api.get('/.well-known/oauth-authorization-server', async (c) => {
      const url = new URL(c.req.raw.url);
      url.pathname = '/.well-known/openid-configuration';
      const host = hostOf(c.req.raw);
      const answer = await signIn.passThrough.fetch(new Request(url, c.req.raw), host);
      if (!answer.ok) return answer;
      const document = (await answer.json()) as Record<string, unknown>;
      return c.json({ ...document, ...mcpServerMetadata(host, document) }, 200, { 'cache-control': 'public, max-age=300' });
    });
  }
  for (const path of PROTECTED_RESOURCE_PATHS) {
    api.get(path, async (c) => {
      const host = hostOf(c.req.raw);
      const { rowCount } = await app.query("SELECT 1 FROM identity.host_brand($1) h WHERE h.kind = 'app'", [host]).catch(() => ({ rowCount: 0 }));
      if (!rowCount) return c.json({ error: 'not_found' }, 404);
      return c.json(protectedResourceMetadata(host, undefined, c.req.query('tools')), 200, { 'cache-control': 'public, max-age=300' });
    });
  }
  const routes = parts.flatMap((part) => part.routes ?? []);
  for (const route of routes) {
    const method = route.method ?? 'GET';
    const { host } = route;
    if (host) api.on(method, route.path, async (c, next) => (host(hostOf(c.req.raw)) ? route.fetch(c.req.raw) : next()));
    else api.on(method, route.path, (c) => route.fetch(c.req.raw));
  }

  const probe = new Hono();
  for (const route of routes) {
    const { host } = route;
    probe.on(route.method ?? 'GET', route.path, async (c, next) => (host === undefined || host(hostOf(c.req.raw)) ? c.body(null, 204) : next()));
  }

  const sendProviders: Record<string, SendProvider> = {};
  for (const part of parts) Object.assign(sendProviders, part.sendProviders);
  for (const [channel, provider] of [['sms', 'phone'], ['mms', 'phone'], ['email', 'email']] as const) {
    const own = sendProviders[channel];
    const shared = () => relayLink.uses(provider) ? relay.sendProviders[channel] : own;
    if (channel === 'email') Object.defineProperty(sendProviders, channel, { enumerable: true, get: shared });
    else Object.defineProperty(sendProviders, channel, { enumerable: true, value: telnyxTextRoute(migrator, db, telnyx, shared) });
  }
  outbound.email = () => sendProviders['email'];
  for (const [channel, relayed] of Object.entries(relay.channels)) {
    const own = sendProviders[channel];
    Object.defineProperty(sendProviders, channel, { enumerable: true, value: channelSendEither(own, relayed.send, () => relayed.serves()) });
  }

  const installHosts = new Set(config.appHosts.map((host) => host.toLowerCase()));
  const webHosts = new Map<string, { at: number; yes: boolean }>();
  const linkDomainPages = linkDomainAppHost({ migrator, ...neutral });
  const pageHosts = new Map<string, { at: number; to: string | null }>();
  const pageHost = async (host: string): Promise<string | null> => {
    const name = host.toLowerCase();
    const hit = pageHosts.get(name);
    if (hit && now() - hit.at < (hit.to === null ? NOT_WEB_HOST_MS : WEB_HOST_MS)) return hit.to;
    const to = await linkDomainPages(name);
    if (pageHosts.size > 10_000) pageHosts.clear();
    pageHosts.set(name, { at: now(), to });
    return to;
  };

  return {
    config,
    pools,
    db,
    registry,
    runtime: built,
    permissions,
    operations,
    versions,
    reservations: wallet.reservations,
    sendProviders,
    fetch: answer,
    starters: parts.flatMap((part) => (part.start ? [part.start] : [])),
    failures,
    wakeHosts: () => brands.hosts.wake(),
    liveHost: async (name) => (await brandHostLive(migrator, name)) || (await sitesModule.liveHost(name)) || (await sites.live(name)) || (await scriptFrames.live(name)) || (await linkDomainPages(name)) !== null,
    async webHost(host) {
      const named = host.toLowerCase();
      const name = named.split(':')[0] ?? named;
      if (installHosts.has(named) || installHosts.has(name)) return true;
      const hit = webHosts.get(named);
      if (hit && now() - hit.at < (hit.yes ? WEB_HOST_MS : NOT_WEB_HOST_MS)) return hit.yes;
      const yes = await brandHostLive(migrator, name);
      if (webHosts.size > 10_000) webHosts.clear();
      webHosts.set(named, { at: now(), yes });
      return yes;
    },
    pendingHost: (host) => brands.hosts.pending(host.toLowerCase().split(':')[0] ?? host),
    pageHost,
    routed: async (request) => recipient.matches(request) || (await probe.fetch(new Request(request.url, { method: request.method, headers: request.headers }))).status === 204,
    async provisionHost(place) {
      const clients = signIn ? await signIn.hosts.add({ accountId: place.accountId, host: place.host, kind: 'app' }) : [];
      await provisionBrandHost(migrator, { ...place, kind: 'app', clients });
    },
    async close() {
      for (const part of [...parts].reverse()) {
        try {
          await part.close?.();
        } catch (error) {
          reportError(`closing ${part.name}`, error);
        }
      }
      await Promise.allSettled([app.end(), migrator.end(), side.end()]);
    },
  };
}

export function inboundFromEnv(env: Readonly<Record<string, string | undefined>>, key: Buffer): ReturnType<typeof inboundArchive> | null {
  const topic = env['MADOS_INBOUND_TOPIC'];
  if (!topic) return null;
  const emulator = env['MADOS_INBOUND_ENDPOINT'];
  const region = env['MADOS_RECOVERY_REGION'];
  if (!emulator && !region) throw new Error('MADOS_INBOUND_TOPIC needs MADOS_RECOVERY_REGION, whose endpoint alone may store its messages');
  const operatorToken = env['GOOGLE_OAUTH_ACCESS_TOKEN'];
  return inboundArchive({
    topic,
    endpoint: emulator ?? regionalPubsubEndpoint(region ?? ''),
    token: emulator ? null : operatorToken ? () => Promise.resolve(operatorToken) : metadataToken(),
    key,
  });
}

async function feesOfSubAccounts(migrator: pg.Pool, fees: readonly SubaccountFee[]): Promise<(SubaccountFee & { subAccountId: string })[]> {
  if (fees.length === 0) return [];
  const { rows } = await migrator.query<{ account: string; sub_account_id: string }>(
    `SELECT DISTINCT ON (data ->> 'account') data ->> 'account' AS account, sub_account_id::text
       FROM phone.objects
      WHERE kind = 'carrier-account' AND key = 'twilio' AND deleted_at IS NULL AND sub_account_id IS NOT NULL AND data ->> 'account' = ANY ($1::text[])
      ORDER BY data ->> 'account', created_at`,
    [[...new Set(fees.map((f) => f.account))]],
  );
  const subs = new Map(rows.map((r) => [r.account, r.sub_account_id]));
  return fees.flatMap((f) => {
    const subAccountId = subs.get(f.account);
    return subAccountId === undefined ? [] : [{ ...f, subAccountId }];
  });
}
