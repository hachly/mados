// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { secrets, type TenantDatabase } from '@mados/db';
import { DispatchPrepared, DispatchRef, DispatchSettlement, WEBHOOK_CHANNEL, enqueueSend, signDelivery, type SendProvider } from '@mados/engine';
import { findRecords, hiddenKeys, loadFields, loggedSeen, seenIds, unseenObjects, type Place } from '@mados/record-core';
import type { BusinessEvent } from '@mados/outbox';
import type { BuiltInRole } from '@mados/roles';
import { maskAppLinks, readerAs, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { Pool } from 'pg';
import * as z from 'zod';
import { create, find, save } from './store.ts';
import { EXAMPLE_ID, NOT_COPIED, dbOf, derivedId, platformTool } from './util.ts';

export const SUBSCRIPTION = 'webhook-subscription';
export const DELIVERY = 'webhook-delivery';
export const WEBHOOKS_MODULE = 'webhooks';
export { WEBHOOK_CHANNEL } from '@mados/engine';
export const SIGNING_SECRET = 'platform.webhook-signing';
const CONSUMER = 'platform.webhooks';
export const API_VERSION = '2026-11-01';

export const WEBHOOK_EVENTS: Readonly<Record<string, string>> = {
  'contact.created': 'contacts',
  'contact.updated': 'contacts',
  'contact.deleted': 'contacts',
  'opportunity.created': 'opportunities',
  'opportunity.stage.changed': 'opportunities',
  'task.created': 'tasks',
  'task.completed': 'tasks',
  'message.received': 'conversations',
  'message.sent': 'conversations',
  'appointment.booked': 'calendars',
  'appointment.cancelled': 'calendars',
  'appointment.rescheduled': 'calendars',
  'appointment.status-changed': 'calendars',
  'invoice.paid': 'payments',
  'payment.received': 'payments',
  'form.submitted': 'sites',
};

const FROM_OUTBOX: Readonly<Record<string, string>> = {
  'contacts.created': 'contact.created',
  'contacts.updated': 'contact.updated',
  'contacts.deleted': 'contact.deleted',
  'opportunities.created': 'opportunity.created',
  'opportunities.stage-changed': 'opportunity.stage.changed',
  'tasks.created': 'task.created',
  'tasks.completed': 'task.completed',
  'conversations.message.sent': 'message.sent',
  'calendars.booking.created': 'appointment.booked',
  'calendars.booking.cancelled': 'appointment.cancelled',
  'calendars.booking.rescheduled': 'appointment.rescheduled',
  'calendars.booking.status-changed': 'appointment.status-changed',
  'conversations.message.received': 'message.received',
  'payments.invoice.paid': 'invoice.paid',
  'payments.payment.succeeded': 'payment.received',
  'sites.form.submitted': 'form.submitted',
};

function webhookEvent(type: string, data: Readonly<Record<string, unknown>>): string | undefined {
  return type === 'contacts.upserted' ? (data['result'] === 'updated' ? 'contact.updated' : undefined) : FROM_OUTBOX[type];
}

const FACTS: Readonly<Record<string, readonly string[]>> = {
  'message.received': ['messageId', 'conversationId', 'contactId', 'channel', 'channelAccountId', 'subject', 'body', 'attachments', 'at'],
  'invoice.paid': ['invoiceId', 'contactId', 'amount', 'currency', 'productIds'],
  'payment.received': ['paymentId', 'contactId', 'amountMicros', 'currency', 'paidAt', 'opportunityId'],
  'form.submitted': ['submissionId', 'formId', 'kind', 'contactId', 'answers', 'page', 'termsAccepted', 'score', 'category', 'orderId'],
};

export function deliveryLoggedAs(_context: ToolContext, _place: Place, snapshot: unknown): Promise<unknown> {
  if (!isObject(snapshot) || !isObject(snapshot['source']) || !('facts' in snapshot['source'])) return Promise.resolve(snapshot);
  const source = Object.fromEntries(Object.entries(snapshot['source']).filter(([key]) => key !== 'facts'));
  return Promise.resolve({ ...snapshot, source });
}

function factsOf(name: string, data: Readonly<Record<string, unknown>>): Record<string, unknown> | undefined {
  const keys = FACTS[name];
  return keys === undefined ? undefined : Object.fromEntries(keys.filter((key) => Object.hasOwn(data, key)).map((key) => [key, data[key]]));
}

const BACKOFF_SECONDS = [60, 300, 1_800, 3_600, 7_200, 14_400];
const RETRY_FOR_MS = 24 * 3_600_000;

export interface SubscriptionData {
  appId: string;
  events: string[];
  url: string;
  version: string;
  status: 'active' | 'failing';
  signingSecretHash: string;
  signingSecretId?: string;
  cap?: { roleId: string | null; builtIn: BuiltInRole | null };
  subscribedBy?: string;
  grantId?: string;
}

export interface DeliveryData {
  subscriptionId: string;
  eventId: string;
  event: string;
  attempt: number;
  at: string | null;
  result: 'delivered' | 'failed' | 'timed-out' | null;
  status: number | null;
  source: { type: string; recordKind: string | null; recordId: string | null; activityId: string | null; occurredAt: string; occurrence?: Occurrence; facts?: Record<string, unknown> };
}

interface Occurrence {
  occurrenceDate: string | null;
  start?: string;
  previousStart?: string;
  status?: string;
}

function occurrenceOf(type: string, data: Readonly<Record<string, unknown>>): Occurrence | undefined {
  if (!type.startsWith('calendars.booking.') || type === 'calendars.booking.created') return undefined;
  const text = (key: string): string | undefined => (typeof data[key] === 'string' ? data[key] : undefined);
  const start = text('start');
  const previousStart = text('previousStart');
  const status = text('to');
  return {
    occurrenceDate: text('occurrenceDate') ?? null,
    ...(start === undefined ? {} : { start }),
    ...(previousStart === undefined ? {} : { previousStart }),
    ...(status === undefined ? {} : { status }),
  };
}


interface EventRow {
  event_id: string;
  account_id: string;
  sub_account_id: string;
  event_type: string;
  event: string;
  record_kind: string | null;
  record_id: string | null;
  activity_id: string | null;
  occurrence: Occurrence | undefined;
  facts: Record<string, unknown> | undefined;
}

export async function queueDeliveries(migrator: Pool, db: TenantDatabase, batch: readonly BusinessEvent[], now: () => number): Promise<void> {
  const named = batch.filter((e): e is BusinessEvent & { subAccountId: string } => e.subAccountId !== null && webhookEvent(e.type, e.data) !== undefined && e.data['history'] !== true);
  if (named.length === 0) return;
  const { rows: done } = await migrator.query<{ event_id: string }>('SELECT event_id FROM outbox_receipts WHERE consumer = $1 AND event_id = ANY ($2::uuid[])', [
    CONSUMER,
    named.map((e) => e.eventId),
  ]);
  const queued = new Set(done.map((r) => r.event_id));
  const entries = named.filter((e): e is typeof e & { activityId: string } => e.activityId !== null);
  const { rows: imported } = entries.length === 0
    ? { rows: [] }
    : await migrator.query<{ id: string }>(
        `SELECT l.id::text AS id FROM activity_log l JOIN unnest($1::uuid[], $2::uuid[]) AS e (account_id, id) ON l.account_id = e.account_id AND l.id = e.id
          WHERE l.principal_kind = 'import'`,
        [entries.map((e) => e.accountId), entries.map((e) => e.activityId)],
      );
  const byImport = new Set(imported.map((r) => r.id));
  const events: EventRow[] = named
    .filter((e) => !queued.has(e.eventId) && (e.activityId === null || !byImport.has(e.activityId)))
    .map((e) => {
      const event = webhookEvent(e.type, e.data) ?? '';
      return { event_id: e.eventId, account_id: e.accountId, sub_account_id: e.subAccountId, event_type: e.type, event, record_kind: e.recordKind, record_id: e.recordId, activity_id: e.activityId, occurrence: occurrenceOf(e.type, e.data), facts: factsOf(event, e.data) };
    });
  for (const event of events) {
    const name = event.event;
    const { rows: subscriptions } = await migrator.query<{ id: string }>(
      `SELECT id FROM platform_objects WHERE account_id = $1 AND sub_account_id = $2 AND kind = $3 AND deleted_at IS NULL
         AND data->>'status' = 'active' AND data->'events' ? $4`,
      [event.account_id, event.sub_account_id, SUBSCRIPTION, name],
    );
    if (subscriptions.length > 0) {
      const tenant = { accountId: event.account_id, subAccountId: event.sub_account_id, principal: { kind: 'system' as const, id: 'webhooks' }, permissionVersion: 1 };
      await db.withTenantClient(tenant, async (client) => {
        for (const subscription of subscriptions) {
          const id = derivedId(DELIVERY, event.event_id, subscription.id, '1');
          const data: DeliveryData = {
            subscriptionId: subscription.id,
            eventId: event.event_id,
            event: name,
            attempt: 1,
            at: null,
            result: null,
            status: null,
            source: {
              type: event.event_type,
              recordKind: event.record_kind,
              recordId: event.record_id,
              activityId: event.activity_id,
              occurredAt: new Date(now()).toISOString(),
              ...(event.occurrence === undefined ? {} : { occurrence: event.occurrence }),
              ...(event.facts === undefined ? {} : { facts: event.facts }),
            },
          };
          await migrator.query(
            `INSERT INTO platform_objects (account_id, id, sub_account_id, kind, data) VALUES ($1, $2, $3, $4, $5::jsonb) ON CONFLICT DO NOTHING`,
            [event.account_id, id, event.sub_account_id, DELIVERY, JSON.stringify(data)],
          );
          await enqueueSend(client, { id, module: WEBHOOKS_MODULE, channel: WEBHOOK_CHANNEL, purpose: 'transactional' });
        }
      });
    }
    await migrator.query('INSERT INTO outbox_receipts (consumer, event_id, account_id, sub_account_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [
      CONSUMER,
      event.event_id,
      event.account_id,
      event.sub_account_id,
    ]);
  }
}

export const WEBHOOK_TIMEOUT_MS = 15_000;

export function webhookProvider(fetch: (url: string, init: RequestInit) => Promise<Response>): SendProvider {
  return {
    timeoutMs: WEBHOOK_TIMEOUT_MS,
    retryWithoutReceipt: false,
    async send(request, options) {
      if (!options.mayWrite()) return { status: 'not_written' };
      try {
        const response = await fetch(request.to, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(request.headers ?? {}) },
          body: request.body,
          signal: AbortSignal.timeout(options.timeoutMs),
        });
        if (response.ok) return { status: 'sent', providerId: String(response.status) };
        return { status: 'refused', reason: `The address answered ${response.status}.`, code: String(response.status) };
      } catch (error) {
        if (error instanceof Error && error.name === 'Refused') return { status: 'refused', reason: error.message };
        return { status: 'uncertain' };
      }
    },
    lookup: () => Promise.resolve({ unknown: true }),
  };
}

function namedRecords(state: Readonly<Record<string, unknown>> | null): string[] {
  if (state === null) return [];
  const out: string[] = [];
  for (const key of ['contactId', 'recordId', 'fromId', 'toId']) if (typeof state[key] === 'string') out.push(state[key]);
  for (const key of ['contactIds', 'recordIds']) {
    const ids = state[key];
    if (Array.isArray(ids)) for (const id of ids) if (typeof id === 'string') out.push(id);
  }
  return out;
}

const READ_TOOL: Readonly<Record<string, string>> = {
  contacts: 'contacts.get',
  opportunities: 'opportunities.get',
  tasks: 'tasks.get',
  conversations: 'conversations.messages.get',
  calendars: 'calendars.bookings.get',
  payments: 'payments.invoices.list',
  sites: 'sites.submissions.get',
};

export async function subscriberReader(context: ToolContext, subscription: Pick<SubscriptionData, 'appId' | 'subscribedBy' | 'grantId'>, module: string): Promise<ToolContext | null> {
  const tool = READ_TOOL[module];
  if (tool === undefined) return null;
  const { subscribedBy, grantId } = subscription;
  const principal =
    subscribedBy === undefined
      ? { kind: 'app' as const, id: subscription.appId }
      : grantId === undefined
        ? { kind: 'user' as const, id: subscribedBy }
        : { kind: 'connected-assistant' as const, id: grantId, onBehalfOf: subscribedBy };
  return readerAs(context, principal, tool);
}

async function eventData(reader: ToolContext, delivery: DeliveryData): Promise<Record<string, unknown> | null> {
  const { source } = delivery;
  if (FACTS[delivery.event] !== undefined) return factData(reader, delivery);
  if (source.recordId === null) return {};
  const db = dbOf(reader);
  const place: Place = { subAccountId: reader.tenant.subAccountId as string, accountId: reader.tenant.accountId };
  const { rows } = source.activityId === null
    ? { rows: [] }
    : await db.query<{ after: Record<string, unknown> | null; before: Record<string, unknown> | null }>(
        `SELECT after, before FROM activity_log_lines WHERE account_id = tenancy.account_id() AND entry_id = $1 AND record_id = $2
         ORDER BY (record_kind IS NOT DISTINCT FROM $3) DESC, line DESC LIMIT 1`,
        [source.activityId, source.recordId, source.recordKind],
      );
  const line = rows[0];
  const logged = line?.after ?? line?.before ?? null;
  const loggedBefore = line?.after ? line.before : null;
  const about = await findRecords(db, place, [...new Set([source.recordId, ...namedRecords(logged)])]);
  const seen = await seenIds(reader, place, about.values());
  for (const id of about.keys()) if (!seen.has(id)) return null;
  if (source.recordKind !== null && !about.has(source.recordId)) {
    if ((await unseenObjects(reader, place, [{ kind: source.recordKind, id: source.recordId }])).has(source.recordId)) return null;
  }
  if (source.recordKind === 'contact') {
    if ((delivery.event === 'contact.created' || delivery.event === 'contact.updated') && !about.has(source.recordId)) return null;
    const { rows: erased } = await db.query(
      `SELECT 1 FROM activity_log_lines WHERE account_id = tenancy.account_id() AND record_kind = 'contact-erasure' AND record_id = $1 LIMIT 1`,
      [source.recordId],
    );
    if (erased.length > 0) return null;
  }
  const base: Record<string, unknown> = { id: source.recordId, kind: source.recordKind };
  if (!logged) return base;
  const defs = source.recordKind ? await loadFields(db, place, source.recordKind) : [];
  const hidden = hiddenKeys(defs, reader.visibility);
  const keyOf = new Map(defs.flatMap((d) => [[d.id, d.key], [d.key, d.key]]));
  const state = loggedSeen(source.recordKind, logged, hidden);
  const before = loggedBefore === null ? null : loggedSeen(source.recordKind, loggedBefore, hidden);
  const fields: Record<string, unknown> = {};
  const own = state['fields'];
  if (own !== null && typeof own === 'object' && !Array.isArray(own)) {
    for (const [idOrKey, value] of Object.entries(own as Record<string, unknown>)) {
      const key = keyOf.get(idOrKey);
      if (key !== undefined && !hidden.has(key)) fields[key] = value;
    }
  }
  const plain = Object.fromEntries(Object.entries(state).filter(([key]) => key !== 'fields' && key !== 'sharedState' && key !== 'id' && key !== 'notices' && !hidden.has(key)));
  const previous: Record<string, unknown> = {};
  for (const [name, key] of Object.entries(MOVED_FROM[delivery.event] ?? {})) if (before?.[key] !== undefined && !hidden.has(key)) previous[name] = before[key];
  const occurrence = source.occurrence;
  const told: Record<string, unknown> = {};
  if (occurrence !== undefined) {
    told['bookingId'] = source.recordId;
    told['occurrenceDate'] = occurrence.occurrenceDate;
    if (!hidden.has('start')) {
      if (occurrence.start !== undefined) told['start'] = occurrence.start;
      if (occurrence.previousStart !== undefined) told['previousStart'] = occurrence.previousStart;
    }
    if (occurrence.status !== undefined && !hidden.has('status')) told['status'] = occurrence.status;
  }
  return { ...base, ...plain, ...previous, ...told, fields };
}

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const money = (amountMicros: unknown, currency: unknown): { amountMicros: number; currency: string } | null =>
  typeof amountMicros === 'number' && Number.isInteger(amountMicros) && typeof currency === 'string' ? { amountMicros, currency } : null;

const FACT_SHAPES: Readonly<Record<string, (f: Readonly<Record<string, unknown>>, seen: { hidesAny: boolean; occurredAt: string }) => Record<string, unknown>>> = {
  'message.received': (f, { occurredAt }) => ({
    id: text(f['messageId']),
    kind: 'message',
    messageId: text(f['messageId']),
    conversationId: text(f['conversationId']),
    contactId: text(f['contactId']),
    channel: text(f['channel']),
    channelAccountId: text(f['channelAccountId']),
    direction: 'inbound',
    subject: typeof f['subject'] === 'string' ? maskAppLinks(f['subject']) : null,
    body: maskAppLinks(text(f['body']) ?? ''),
    attachments: typeof f['attachments'] === 'number' ? f['attachments'] : 0,
    receivedAt: text(f['at']) ?? occurredAt,
  }),
  'invoice.paid': (f) => ({
    id: text(f['invoiceId']),
    kind: 'invoice',
    invoiceId: text(f['invoiceId']),
    contactId: text(f['contactId']),
    total: money(f['amount'], f['currency']),
    productIds: Array.isArray(f['productIds']) ? f['productIds'] : [],
  }),
  'payment.received': (f) => ({
    id: text(f['paymentId']),
    kind: 'payment',
    paymentId: text(f['paymentId']),
    contactId: text(f['contactId']),
    amount: money(f['amountMicros'], f['currency']),
    paidAt: text(f['paidAt']),
    opportunityId: text(f['opportunityId']),
  }),
  'form.submitted': (f, { hidesAny, occurredAt }) => ({
    id: text(f['submissionId']),
    kind: 'form-submission',
    submissionId: text(f['submissionId']),
    formId: text(f['formId']),
    formKind: text(f['kind']),
    contactId: text(f['contactId']),
    page: text(f['page']),
    submittedAt: occurredAt,
    ...(typeof f['orderId'] === 'string' ? { orderId: f['orderId'] } : {}),
    ...(hidesAny
      ? {}
      : {
          answers: isObject(f['answers']) ? f['answers'] : {},
          ...(typeof f['termsAccepted'] === 'boolean' ? { termsAccepted: f['termsAccepted'] } : {}),
          ...(f['score'] !== undefined || f['category'] !== undefined ? { score: f['score'] ?? null, category: f['category'] ?? null } : {}),
        }),
  }),
};

async function factData(reader: ToolContext, delivery: DeliveryData): Promise<Record<string, unknown> | null> {
  const shape = FACT_SHAPES[delivery.event];
  const facts = delivery.source.facts;
  if (shape === undefined || facts === undefined) return null;
  const contactId = text(facts['contactId']);
  if (contactId !== null) {
    const place: Place = { subAccountId: reader.tenant.subAccountId as string, accountId: reader.tenant.accountId };
    const about = await findRecords(dbOf(reader), place, [contactId]);
    const seen = await seenIds(reader, place, about.values());
    if (!about.has(contactId) || !seen.has(contactId)) return null;
  }
  return shape(facts, { hidesAny: reader.visibility.hiddenFields.length > 0, occurredAt: delivery.source.occurredAt });
}

const MOVED_FROM: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'appointment.rescheduled': { previousStart: 'start' },
};

const Prepared = DispatchPrepared;

export function webhookTools(deps: { now: () => number }): AnyTool[] {
  const { now } = deps;

  const prepare = platformTool({
    name: `${WEBHOOKS_MODULE}.dispatch.prepare`,
    title: 'Build a webhook delivery as it leaves',
    description:
      "For the dispatcher only: the delivery as it goes now, the event as the subscribing App may see it, signed with its subscription's signing secret and a timestamp; or why nothing goes (the subscription was deleted, or the App lost the scope).",
    input: DispatchRef,
    output: Prepared,
    tables: [],
    actionClass: 'read',
    scope: 'sub-account',
    principals: ['system'],
    settles: true,
    permission: { module: 'apps', action: 'view' },
    copy: NOT_COPIED,
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const delivery = await find<DeliveryData>(db, DELIVERY, input.id);
      if (!delivery) return { dispatch: { gone: { reason: 'The delivery is gone.' } } };
      const subscription = await find<SubscriptionData>(db, SUBSCRIPTION, delivery.data.subscriptionId, { deleted: true });
      if (!subscription || subscription.deletedAt !== null) return { dispatch: { stop: { status: 'cancelled', reason: 'The subscription was deleted.' } } };
      const reader = await subscriberReader(context, subscription.data, WEBHOOK_EVENTS[delivery.data.event] ?? '');
      const data = reader === null ? null : await eventData(reader, delivery.data);
      if (data === null) return { dispatch: { gone: { reason: 'The subscriber does not see what the event is about.' } } };
      const secret = subscription.data.signingSecretId ? await secrets.get(db, subscription.data.signingSecretId, SIGNING_SECRET) : null;
      if (secret === null) return { dispatch: { stop: { status: 'cancelled', reason: 'The subscription has no signing secret; make it again.' } } };
      const body = JSON.stringify({
        id: delivery.data.eventId,
        event: delivery.data.event,
        version: subscription.data.version,
        occurredAt: delivery.data.source.occurredAt,
        subAccountId: context.tenant.subAccountId,
        data,
      });
      const headers = signDelivery(secret, delivery.data.eventId, Math.floor(now() / 1000), body);
      return {
        dispatch: {
          send: { channel: WEBHOOK_CHANNEL, to: subscription.data.url, body, headers },
          consent: { none: "an App's event delivery reaches no person" },
          charge: { none: 'the Wallet charges no webhook delivery' },
        },
      };
    },
  });

  const settle = platformTool({
    name: `${WEBHOOKS_MODULE}.dispatch.settle`,
    title: 'Record a webhook delivery attempt',
    description:
      "For the dispatcher only: what the App's address answered, kept in the delivery log with its time and reply code. A failed attempt is tried again with backoff for 24 hours from the event; after that the subscription is marked failing and Needs attention tells the Admins.",
    input: DispatchSettlement,
    output: z.object({ id: z.uuid(), status: z.string() }),
    tables: ['platform_objects'],
    actionClass: 'irreversible',
    undo: { none: 'What an address answered stays what it answered.' },
    scope: 'sub-account',
    principals: ['system'],
    settles: true,
    permission: { module: 'apps', action: 'manage-settings' },
    copy: NOT_COPIED,
    examples: [{ id: EXAMPLE_ID, outcome: 'sent', providerId: '200' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const delivery = await find<DeliveryData>(db, DELIVERY, input.id, { lock: true });
      if (!delivery) return { id: input.id, status: 'gone' };
      const at = new Date(now()).toISOString();
      const code = Number(input.outcome === 'sent' ? input.providerId : input.code);
      const result: DeliveryData['result'] = input.outcome === 'sent' ? 'delivered' : input.outcome === 'unknown' ? 'timed-out' : 'failed';
      await save<DeliveryData>(context, delivery, { ...delivery.data, at, result, status: Number.isInteger(code) ? code : null });
      if (result === 'delivered' || input.outcome === 'stopped') return { id: delivery.id, status: result };
      const subscription = await find<SubscriptionData>(db, SUBSCRIPTION, delivery.data.subscriptionId, { lock: true });
      if (!subscription) return { id: delivery.id, status: result };
      const left = RETRY_FOR_MS - (now() - Date.parse(delivery.data.source.occurredAt));
      if (left > 0) {
        const wait = Math.min(BACKOFF_SECONDS[delivery.data.attempt - 1] ?? BACKOFF_SECONDS.at(-1) ?? 3_600, Math.ceil(left / 1000));
        const next = await create<DeliveryData>(context, { kind: DELIVERY, id: uuidv7(), data: { ...delivery.data, attempt: delivery.data.attempt + 1, at: null, result: null, status: null } });
        await enqueueSend(db, { id: next.id, module: WEBHOOKS_MODULE, channel: WEBHOOK_CHANNEL, purpose: 'transactional', afterSeconds: wait });
      } else if (subscription.data.status !== 'failing') {
        await save<SubscriptionData>(context, subscription, { ...subscription.data, status: 'failing' });
      }
      return { id: delivery.id, status: result };
    },
  });

  return [prepare, settle];
}
