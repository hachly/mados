// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { registerKindHooks, type RecordUndoTarget } from '@mados/record-core';
import type { SystemEmailOverrides } from '@mados/shared';
import type { AnyTool, Runtime } from '@mados/tools';
import type { Pool } from 'pg';
import { lineKind, undoTargetsFor } from './store.ts';
import { accessTools } from './tools/access.ts';
import { notificationTools, notificationUndoTarget } from './tools/notifications.ts';
import { PROFILE, peopleTools, peopleUndoTargets, seesPhoneObjects } from './tools/people.ts';
import { bootTools } from './tools/boot.ts';
import { TEXT_KIND } from './tools/texts.ts';
import { operationsTools } from './tools/operations.ts';
import { holdTools } from './tools/holds.ts';
import { menuTools } from './tools/menu.ts';
import { ANNOUNCEMENT, announcementLoggedAs, announcementTools } from './tools/announcements.ts';
import { restoredWorkTools } from './tools/restored-work.ts';
import { operatorsTools } from './tools/operators.ts';
import { privacyTools } from './tools/privacy.ts';
import { importTools } from './tools/imports.ts';
import { importSourceTools } from './tools/import-sources.ts';
import { importSourcesOver } from './sources/index.ts';
import type { ImportSources } from './sources/port.ts';
import { ownProviderTools, type OwnProviderService } from './tools/own-providers.ts';
import { relayTools, type RelayToolsOptions } from './tools/relay.ts';
import type { RelayLink } from './relay-link.ts';
import { settingsTools } from './tools/settings.ts';
import { surfaceTools } from './tools/surfaces.ts';
import { templateTools } from './tools/templates.ts';
import { accountEmailTools } from './tools/account-email.ts';
import { liveTools } from './tools/live.ts';
import { ownFeedsOf } from './live-feeds.ts';
import { guardedMailer, startWorker, type MailSender, type OutgoingEmail, type Worker } from './worker.ts';
import { startAppClients, type AppClientsWorker } from './app-clients.ts';
import { resetEntries } from './reset-entries.ts';
import { startSessionEnds, type SessionEndsWorker } from './session-ends.ts';
import { DELIVERY, SUBSCRIPTION, WEBHOOK_CHANNEL, deliveryLoggedAs, webhookProvider, webhookTools } from './webhooks.ts';
import { createScriptFrameHost, type ScriptFrameHost, type ScriptFramesOptions } from './script-frames.ts';
import type { TenantDatabase } from '@mados/db';
import { startSearchFeed, type SearchFeed, type SearchIndexOptions } from '@mados/search';
import { startLiveFeed, type LiveFeed, type LivePublisher } from '@mados/live';
import type { SendProvider } from '@mados/engine';
import type { AppClientService, PasswordService } from '@mados/identity';

const OBJECT_KINDS = [
  'setting', 'custom-value', 'invitation', 'preferences', 'notification-choices', 'grant', 'key', 'developer-app', 'app',
  'webhook-subscription', 'data-export', 'activity-export', 'erasure-request', 'operator-access', 'own-provider', 'script',
  'scripts-all', 'script-source', 'sign-in', 'notification-text', 'user-profile', 'import', 'import-connection', 'menu-layout', 'menu-assignments', 'menu-pins',
  'announcement', 'announcement-dismissals',
];

export function platformUndoTargets(extraKinds: readonly string[] = []): Readonly<Record<string, RecordUndoTarget>> {
  return {
    ...undoTargetsFor([...OBJECT_KINDS, ...extraKinds]),
    ...peopleUndoTargets,
    'platform.notification': notificationUndoTarget,
  };
}

export interface PlatformOptions {
  signupHosts?: readonly string[];
  installHost?: string | null;
  mcpHost?: string | null;
  parkedModules?: readonly string[];
  workspaceAppHost?: (place: { accountId: string; subAccountId: string }) => Promise<string | null>;
  pools: { migrator: Pool };
  db?: TenantDatabase;
  now?: () => number;
  sendEmail: (email: OutgoingEmail) => Promise<unknown>;
  catalog?: () => readonly AnyTool[];
  scriptKey?: string;
  pollMs?: number;
  onError?: (error: unknown) => void;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  linkKey?: string | Buffer;
  search?: { index: SearchIndexOptions; fresh?: boolean; idleMs?: number };
  ownProviders?: OwnProviderService;
  sipCarrierAccounts?: readonly string[];
  relay?: RelayLink;
  relaySignIn?: RelayToolsOptions['signIn'];
  relayOwnPayments?: RelayToolsOptions['openOwnPayments'];
  importSources?: ImportSources;
  sender?: (accountId: string, subAccountId: string | null, brandId?: string) => Promise<MailSender | null>;
  systemEmails?: (accountId: string, brandId: string) => Promise<SystemEmailOverrides>;
  fallbackDomain?: string;
  signupNotify?: string | null;
  passwords?: PasswordService;
  appClients?: AppClientService;
  live?: { publisher: LivePublisher; tokenSecret: string; url?: string | null; idleMs?: number };
  runtime?: () => Runtime;
  front?: (request: Request) => Promise<Response>;
  scriptFrames?: ScriptFramesOptions;
}

export interface PlatformModule {
  tools: AnyTool[];
  undoTargets: Readonly<Record<string, RecordUndoTarget>>;
  worker: Worker;
  searchFeed: SearchFeed | null;
  sendProviders: Readonly<Record<string, SendProvider>>;
  appClients: AppClientsWorker | null;
  sessionEnds: SessionEndsWorker | null;
  liveFeed: LiveFeed | null;
  scriptFrames: ScriptFrameHost;
}

const PHONE_KINDS = [PROFILE, TEXT_KIND];

export function createPlatform(options: PlatformOptions): PlatformModule {
  for (const kind of PHONE_KINDS) registerKindHooks(lineKind(kind), { readBy: 'users.get', seesLogged: seesPhoneObjects });
  registerKindHooks(lineKind(ANNOUNCEMENT), { accountLoggedAs: announcementLoggedAs });
  registerKindHooks(lineKind(DELIVERY), { loggedAs: deliveryLoggedAs });
  for (const kind of ['notification', 'notification-choices', 'preferences', 'menu-pins', SUBSCRIPTION]) registerKindHooks(lineKind(kind), { private: true });
  const own: AnyTool[] = [];
  const catalog = () => options.catalog?.() ?? own;
  const sendEmail = guardedMailer(options.sendEmail);
  const scriptFrames = createScriptFrameHost({ ...options.scriptFrames, migrator: options.pools.migrator, now: options.now ?? Date.now });
  const importSources =
    options.importSources ??
    importSourcesOver(options.fetch ?? (() => Promise.reject(new Error('No outside calls are set up here: give createPlatform a fetch to import from another CRM.'))));
  for (const tool of [
    ...settingsTools(),
    ...peopleTools({
      migrator: options.pools.migrator,
      ...(options.workspaceAppHost ? { workspaceAppHost: options.workspaceAppHost } : {}),
      ...(options.linkKey === undefined ? {} : { linkKey: options.linkKey }),
      ...(options.passwords === undefined ? {} : { passwords: options.passwords }),
    }),
    ...bootTools({ migrator: options.pools.migrator, parked: options.parkedModules ?? [] }),
    ...notificationTools({ catalog }),
    ...accountEmailTools({
      migrator: options.pools.migrator,
      sendEmail,
      ...(options.sender === undefined ? {} : { sender: options.sender }),
      ...(options.fallbackDomain === undefined ? {} : { fallbackDomain: options.fallbackDomain }),
    }),
    ...accessTools({ catalog }),
    ...webhookTools({ now: options.now ?? Date.now }),
    ...privacyTools({ catalog, ...(options.linkKey === undefined ? {} : { linkKey: options.linkKey }) }),
    ...importTools({ sources: importSources }),
    ...importSourceTools({ sources: importSources }),
    ...restoredWorkTools(),
    ...operationsTools({ migrator: options.pools.migrator, ...(options.runtime === undefined ? {} : { runtime: options.runtime }), ...(options.front === undefined ? {} : { front: options.front }) }),
    ...holdTools({ migrator: options.pools.migrator }),
    ...menuTools(),
    ...announcementTools(),
    ...templateTools(),
    ...operatorsTools({ migrator: options.pools.migrator, ...(options.linkKey === undefined ? {} : { linkKey: options.linkKey }) }),
    ...ownProviderTools({ ...(options.ownProviders === undefined ? {} : { service: options.ownProviders }), ...(options.sipCarrierAccounts === undefined ? {} : { sipAccounts: options.sipCarrierAccounts }) }),
    ...(options.relay === undefined ? [] : relayTools(options.relay, { ...(options.relaySignIn === undefined ? {} : { signIn: options.relaySignIn }), ...(options.relayOwnPayments === undefined ? {} : { openOwnPayments: options.relayOwnPayments }), ...(options.runtime === undefined ? {} : { runtime: options.runtime }) })),
    ...surfaceTools({
      catalog,
      signupHosts: options.signupHosts ?? [],
      installHost: options.installHost ?? null,
      mcpHost: options.mcpHost ?? null,
      scriptKey: options.scriptKey ?? randomBytes(32).toString('hex'),
      now: options.now ?? Date.now,
      migrator: options.pools.migrator,
      ...(options.passwords === undefined ? {} : { passwords: options.passwords }),
      ...(options.linkKey === undefined ? {} : { linkKey: options.linkKey }),
      ...(options.search ? { search: options.search.index } : {}),
      frameUrl: (brandId, hosts) => scriptFrames.frameUrl(brandId, hosts),
    }),
    ...liveTools(options.live ? { live: { tokenSecret: options.live.tokenSecret, url: options.live.url ?? null } } : {}),
  ]) own.push(tool);
  const laterKinds = own.filter((t) => t.actionClass !== 'read').map((t) => `later-${t.name.split('.').slice(0, -1).join('-')}`);
  const worker = startWorker({
    migrator: options.pools.migrator,
    catalog,
    sendEmail,
    ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
    ...(options.onError === undefined ? {} : { onError: options.onError }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.sender === undefined ? {} : { sender: options.sender }),
    ...(options.systemEmails === undefined ? {} : { systemEmails: options.systemEmails }),
    ...(options.fallbackDomain === undefined ? {} : { fallbackDomain: options.fallbackDomain }),
    ...(options.db === undefined ? {} : { db: options.db }),
    ...(options.linkKey === undefined ? {} : { linkKey: options.linkKey }),
    ...(options.runtime === undefined ? {} : { runtime: options.runtime }),
    ...(options.workspaceAppHost === undefined ? {} : { appHost: options.workspaceAppHost }),
    ...(options.signupNotify ? { signupNotify: options.signupNotify } : {}),
    now: options.now ?? Date.now,
  });
  const sendProviders = options.fetch === undefined ? {} : { [WEBHOOK_CHANNEL]: webhookProvider(options.fetch) };
  const searchFeed = options.search
    ? startSearchFeed({
        migrator: options.pools.migrator,
        index: options.search.index,
        ...(options.search.fresh === undefined ? {} : { fresh: options.search.fresh }),
        ...(options.search.idleMs === undefined ? {} : { idleMs: options.search.idleMs }),
        ...(options.onError === undefined ? {} : { onError: options.onError }),
      })
    : null;
  const appClients = options.appClients
    ? startAppClients({
        migrator: options.pools.migrator,
        service: options.appClients,
        ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
        ...(options.onError === undefined ? {} : { onError: options.onError }),
      })
    : null;
  const owedResets = resetEntries({
    migrator: options.pools.migrator,
    now: options.now ?? Date.now,
    ...(options.runtime === undefined ? {} : { runtime: options.runtime }),
    ...(options.onError === undefined ? {} : { onError: options.onError }),
  });
  const sessionEnds = options.passwords
    ? startSessionEnds({
        migrator: options.pools.migrator,
        passwords: options.passwords,
        afterPass: () => owedResets.sweep(),
        ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
        ...(options.onError === undefined ? {} : { onError: options.onError }),
      })
    : null;
  const liveFeed = options.live
    ? startLiveFeed({
        migrator: options.pools.migrator,
        publisher: options.live.publisher,
        accountWide: [lineKind('script'), lineKind('scripts-all')],
        ...(options.runtime === undefined
          ? {}
          : { ownFeeds: ownFeedsOf({ migrator: options.pools.migrator, runtime: options.runtime, ...(options.onError === undefined ? {} : { onError: options.onError }) }) }),
        ...(options.live.idleMs === undefined ? {} : { idleMs: options.live.idleMs }),
        ...(options.onError === undefined ? {} : { onError: options.onError }),
      })
    : null;
  return { tools: own, undoTargets: platformUndoTargets(laterKinds), worker, searchFeed, sendProviders, appClients, sessionEnds, liveFeed, scriptFrames };
}

export { NOTIFICATION_KINDS, recipientsOf, type Recipients } from './notify.ts';
export { createGrantSeams, createSendLimitSource, type GrantSeams } from './seams.ts';
export { createAppSeams, type AppSeams } from './app-seams.ts';
export { createImportSource } from './imports.ts';
export { fakeImportSources, type FakeAccess, type FakeBusiness, type FakeBusinessInput, type FakeImportSources } from './sources/fake.ts';
export { importSourcesOver } from './sources/index.ts';
export { EXAMPLE_SOURCE_KEY } from './tools/import-sources.ts';
export * as importSourcePort from './sources/port.ts';
export { CONSUMER, type MailSender, type MailSent, type OutgoingEmail } from './worker.ts';
export type { AppClientsWorker } from './app-clients.ts';
export type { SessionEndsWorker } from './session-ends.ts';
export { webhookProvider } from './webhooks.ts';
export { createScriptHost, type PublicScript, type ScriptHostOptions } from './script-host.ts';
export { SCRIPT_FRAME_SANDBOX, createScriptFrameHost, frameHosts, type ScriptFrameHost, type ScriptFramesOptions } from './script-frames.ts';
export { brandKeySet } from './script-keys.ts';
export { signDelivery } from '@mados/engine';
export type { OwnCarrierLine, OwnProviderName, OwnProviderService, OwnProviderVerdict } from './tools/own-providers.ts';

export const MIGRATIONS_DIR: URL = new URL('../migrations/', import.meta.url);
export { RELAY_CONNECTION, RELAY_OWN_PAYMENTS, RELAY_PROVIDERS, createRelayLink, either, readOwnPayments, takenRelayEvents, type RelayLink, type RelayLinkOptions, type RelayLinkState, type RelayProvider } from './relay-link.ts';
export { RELAY_RETURN_PATH } from './tools/relay.ts';
