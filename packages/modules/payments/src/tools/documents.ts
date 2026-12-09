// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { mergeFieldUses } from '@mados/shared';
import { TemplateCardsPage, TemplateListInput, cardMatches, type TemplateCard } from '@mados/shared/templates';
import { addPublicToken } from '@mados/db';
import { FILL_KINDS, fillablesIn, mapProseText, type Fillable } from '@mados/pages';
import { canSee, fillMergeFields, findRecords, mayDo, type Place } from '@mados/record-core';
import { DueEvent, cancelEvents, scheduleEvent } from '@mados/engine';
import { EventJobInput, bearerText, kept, NeedsPerson, notByAPerson, sameValue, ToolError, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import {
  type AccountRow,
  type Deps,
  SEND_MESSAGE,
  accountOf,
  canTakePayments,
  contactInfo,
  dbOf,
  day,
  invalid,
  iso,
  lockUnder,
  logRow,
  methodsOf,
  notFound,
  num,
  one,
  pageLinks,
  payTool,
  payableOn,
  placeOf,
  providerOf,
  recordsNamed,
  rows,
  salesAccount,
  sendToContact,
  settingsOf,
  snap,
  takeReferenced,
  today,
  dueUnder,
} from '../common.ts';
import { CheckoutTheme, checkoutTheme } from '../checkout-theme.ts';
import { businessName } from '../card-link-store.ts';
import { DOCUMENT_STARTERS, type DocumentStarter } from '../document-starters.ts';
import { completedMessage, documentLook, linkMessage, withdrawnMessage } from '../document-emails.ts';
import { type KeptLine, type Priced, priceLines, withLineCurrency } from '../pricing.ts';
import type { PaymentMethodKind } from '../providers.ts';
import { NO_BUYER, taxBook } from '../tax.ts';
import { EXAMPLE_ID, Id, LineGiven, LineInput, LocalDate, Money, PageInput, Payment, z } from '../schemas.ts';
import { invoiceRow, paymentOut } from '../store.ts';
import { buyerOf, insertInvoice, payInvoiceRow, sendInvoice, visibleContactOrMissing } from './invoices.ts';
import { pageOf as pageOfList } from '../listing.ts';
import { checkRange, seen } from './sales.ts';

export const SIGNER_KIND = 'payments.document-signer';
export const DOCUMENT_DUE = 'payments.document.due';
const INVOICE_PAID = 'payments.invoice.paid';
const ADVANCE_TOOL = 'payments.documents.advance';
const BUILDER_CREATE = 'builder.projects.create';
const BUILDER_UPDATE = 'builder.projects.update';
const BUILDER_PDF = 'builder.pdfs.render';
const MESSAGE_GET = 'conversations.messages.get';
const BRAND_THEME = 'brands.theme.get';
const BULK_SEND = 20;

const Role = z.enum(['signer', 'approver', 'viewer']);
const PaymentMode = z.enum(['none', 'on-sign', 'invoice-after']);
const TEMPLATE_COPY = { snapshots: 'copy', sharedItems: 'link' } as const;
const RenderedField = z.object({ path: z.string(), label: z.string(), value: z.string() });
const SigningField = z.object({ id: z.string(), kind: z.enum(FILL_KINDS), role: z.string(), required: z.boolean(), label: z.string(), options: z.array(z.string()) });

export const DocumentTemplate = z.object({
  id: Id,
  title: z.string(),
  version: z.number().int(),
  body: z.unknown(),
  fields: z.array(z.string()),
  items: z.array(LineGiven),
  payment: PaymentMode,
  projectId: Id,
  roles: z.array(z.string()),
  signingFields: z.array(SigningField),
});

const TemplateVersion = z.object({ version: z.number().int(), title: z.string(), projectVersion: z.number().int(), payment: PaymentMode, savedAt: z.string(), savedBy: z.object({ kind: z.string(), id: z.string() }) });

export const Signer = z.object({
  contactId: Id,
  role: Role,
  order: z.number().int().nullable(),
  url: bearerText().nullable(),
  status: z.enum(['waiting', 'sent', 'viewed', 'signed', 'declined']),
  declineReason: z.string().nullable(),
  as: z.string().nullable(),
  delivery: z.object({ channel: z.enum(['email', 'sms']), status: z.enum(['sent', 'delivered', 'failed', 'complained', 'blocked']), reason: z.string().nullable() }).nullable(),
});
type Delivery = NonNullable<z.output<typeof Signer>['delivery']>;

export const DocumentOut = z.object({
  id: Id,
  title: z.string(),
  templateId: Id,
  templateVersion: z.number().int(),
  recordId: Id.nullable(),
  status: z.enum(['draft', 'sent', 'completed', 'declined', 'withdrawn', 'expired', 'awaiting-payment']),
  recipients: z.array(Signer),
  expiresOn: LocalDate.nullable(),
  payment: PaymentMode,
  invoiceId: Id.nullable(),
  shownSha256: z.string().nullable(),
  sha256: z.string().nullable(),
  value: Money.nullable(),
  withdrawReason: z.string().nullable(),
  remindEveryDays: z.number().int().nullable(),
  business: z.object({ role: z.string(), signedBy: z.string().nullable(), signedName: z.string().nullable(), signedAt: z.string().nullable(), fields: z.array(SigningField) }).nullable(),
  history: z.array(z.object({ contactId: Id.nullable(), action: z.string(), at: z.string(), device: z.string().nullable(), address: z.string().nullable(), seenSha256: z.string().nullable() })),
});
type DocumentOut = z.output<typeof DocumentOut>;

const SIGNING_LINKS = { paths: ['recipients.url'], right: 'send' } as const;
const SIGNING_LINKS_IN_LIST = { paths: ['documents.recipients.url'], right: 'send' } as const;

const StarterOut = z.object({ id: z.string(), title: z.string(), description: z.string(), body: z.unknown() });

function savedCard(row: TemplateRow & { created_at: Date }): TemplateCard {
  return { id: row.id, type: 'document', name: row.title, description: null, category: null, tags: [], source: 'saved', updatedAt: row.created_at.toISOString(), preview: { kind: 'none' } };
}

function starterCard(s: DocumentStarter): TemplateCard {
  return { id: s.id, type: 'document', name: s.title, description: s.description, category: null, tags: [], source: 'built-in', updatedAt: null, preview: { kind: 'none' } };
}

interface TemplateRow {
  id: string;
  title: string;
  project_id: string;
  project_version: number;
  template_version: number;
  body: unknown;
  fields: string[];
  items: z.output<typeof LineGiven>[];
  payment: 'none' | 'on-sign' | 'invoice-after';
  deleted_at: Date | null;
}

interface DocumentRow {
  id: string;
  template_id: string;
  template_version: number;
  project_id: string;
  project_version: number;
  title: string;
  record_kind: 'contact' | 'company' | 'opportunity' | null;
  record_id: string | null;
  status: DocumentOut['status'];
  expires_on: Date | null;
  items: z.output<typeof LineGiven>[];
  payment: 'none' | 'on-sign' | 'invoice-after';
  invoice_id: string | null;
  shown_sha256: string;
  sha256: string | null;
  shown_lines: Priced | null;
  shown_values: Record<string, string> | null;
  withdraw_reason: string | null;
  remind_every_days: number | null;
  sender_role: string | null;
  sender_fills: Record<string, FilledIn> | null;
  sender_signature: { kind: 'drawn' | 'typed'; value: string; name?: string; email?: string } | null;
  sender_signed_by: string | null;
  sender_signed_at: Date | null;
  created_at: Date;
}

interface RecipientRow {
  id: string;
  document_id: string;
  contact_id: string;
  role: 'signer' | 'approver' | 'viewer';
  sign_order: number | null;
  token: string | null;
  status: 'waiting' | 'sent' | 'viewed' | 'signed' | 'declined';
  signature: { kind: 'drawn' | 'typed'; value: string } | null;
  decline_reason: string | null;
  signed_at: Date | null;
  field_role: string | null;
  fills: Record<string, FilledIn> | null;
  shown_name: string | null;
  shown_email: string | null;
  sent_messages: Partial<Record<'email' | 'sms', string>> | null;
}

interface FilledIn {
  text?: string;
  image?: string;
  checked?: boolean;
  at?: string;
}

const templateOf = (db: ClientBase, place: Place, id: string, lock = false) =>
  one<TemplateRow>(db, `SELECT * FROM payments.document_templates WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL${lock ? ' FOR UPDATE' : ''}`, [
    place.subAccountId,
    place.accountId,
    id,
  ]);

const DOC_COLUMNS = `id, template_id, template_version, project_id, project_version, title, record_kind, record_id, status, expires_on, items, payment, invoice_id, shown_sha256, sha256, shown_lines, shown_values, withdraw_reason, remind_every_days, sender_role, sender_fills, sender_signature, sender_signed_by, sender_signed_at, created_at`;

const documentOf = (db: ClientBase, place: Place, id: string, lock = false) =>
  one<DocumentRow>(db, `SELECT ${DOC_COLUMNS} FROM payments.documents WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL${lock ? ' FOR UPDATE' : ''}`, [
    place.subAccountId,
    place.accountId,
    id,
  ]);

const documentOfInvoice = async (db: ClientBase, place: Place, invoiceId: string): Promise<string | null> =>
  (await one<{ id: string }>(db, 'SELECT id FROM payments.documents WHERE sub_account_id = $1 AND account_id = $2 AND invoice_id = $3 AND deleted_at IS NULL', [place.subAccountId, place.accountId, invoiceId]))?.id ?? null;

const recipientsOf = (db: ClientBase, place: Place, documentId: string) =>
  rows<RecipientRow>(
    db,
    'SELECT * FROM payments.document_recipients WHERE sub_account_id = $1 AND account_id = $2 AND document_id = $3 ORDER BY sign_order NULLS FIRST, id',
    [place.subAccountId, place.accountId, documentId],
  );

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

function deviceOf(context: ToolContext): string | null {
  const place = context.clientPlace ? [context.clientPlace.city, context.clientPlace.region, context.clientPlace.country].filter((p): p is string => typeof p === 'string' && p !== '').join(', ') : '';
  const parts = [context.clientAgent ?? '', place, context.clientAddress ? `address ${sha256(Buffer.from(context.clientAddress)).slice(0, 16)}` : ''].filter((p) => p !== '');
  return parts.length === 0 ? null : parts.join('; ');
}

function statusOf(row: DocumentRow, now: number): DocumentOut['status'] {
  if ((row.status === 'sent' || row.status === 'draft') && row.expires_on !== null && day(row.expires_on) < day(new Date(now))) return 'expired';
  return row.status;
}

async function seenDocuments(context: ToolContext, place: Place, docs: readonly DocumentRow[]): Promise<Set<string>> {
  if (docs.length === 0) return new Set();
  const recipients = await rows<{ document_id: string; contact_id: string }>(
    dbOf(context),
    'SELECT document_id, contact_id FROM payments.document_recipients WHERE sub_account_id = $1 AND account_id = $2 AND document_id = ANY($3::uuid[])',
    [place.subAccountId, place.accountId, docs.map((d) => d.id)],
  );
  const visible = await seen(context, place, [...recipients.map((r) => r.contact_id), ...docs.map((d) => d.record_id)]);
  const hidden = new Set(recipients.filter((r) => !visible.has(r.contact_id)).map((r) => r.document_id));
  return new Set(docs.filter((d) => !hidden.has(d.id) && (d.record_id === null || visible.has(d.record_id))).map((d) => d.id));
}

async function visibleDocument(context: ToolContext, place: Place, id: string, lock = false): Promise<DocumentRow> {
  const row = lock ? await lockUnder(context, place, 'document', id, () => documentOf(dbOf(context), place, id, true)) : await documentOf(dbOf(context), place, id);
  if (!row || !(await seenDocuments(context, place, [row])).has(row.id)) throw notFound();
  return row;
}

const linksFor = (context: ToolContext, place: Place): Promise<boolean> => mayDo(context, place, 'payments', 'send');

const DELIVERY_OF: Partial<Record<string, Delivery['status']>> = {
  scheduled: 'sent',
  queued: 'sent',
  sent: 'sent',
  delivered: 'delivered',
  read: 'delivered',
  failed: 'failed',
  undelivered: 'failed',
  complained: 'complained',
  blocked: 'blocked',
  cancelled: 'blocked',
};
const DELIVERY_RANK: Record<Delivery['status'], number> = { sent: 0, delivered: 1, blocked: 2, complained: 3, failed: 4 };

async function deliveryOf(context: ToolContext, r: RecipientRow): Promise<Delivery | null> {
  let found: Delivery | null = null;
  for (const channel of ['email', 'sms'] as const) {
    const id = r.sent_messages?.[channel];
    if (id === undefined) continue;
    const read = await context.tools.call(MESSAGE_GET, { id });
    if (!read.ok) continue;
    const message = read.data as { status?: unknown; statusDetail?: unknown };
    const status = typeof message.status === 'string' ? DELIVERY_OF[message.status] : undefined;
    if (status === undefined) continue;
    const problem = status === 'failed' || status === 'complained' || status === 'blocked';
    const delivery: Delivery = { channel, status, reason: problem && typeof message.statusDetail === 'string' && message.statusDetail !== '' ? message.statusDetail : null };
    if (found === null || DELIVERY_RANK[status] > DELIVERY_RANK[found.status]) found = delivery;
  }
  return found;
}

async function documentOut(context: ToolContext, deps: Deps, place: Place, row: DocumentRow, options: { links: boolean; delivery?: boolean }): Promise<DocumentOut> {
  const db = dbOf(context);
  const recipients = await recipientsOf(db, place, row.id);
  const deliveries = new Map<string, Delivery | null>();
  if (options.delivery === true && options.links) for (const r of recipients) deliveries.set(r.id, await deliveryOf(context, r));
  const links = options.links ? await pageLinks(deps, place) : null;
  const events = await rows<{ contact_id: string | null; action: string; at: Date; device: string | null; address: string | null; seen_sha256: string | null }>(
    db,
    "SELECT contact_id, action, at, device, address, seen_sha256 FROM payments.document_events WHERE sub_account_id = $1 AND account_id = $2 AND document_id = $3 AND action NOT LIKE 'channel:%' ORDER BY at, id",
    [place.subAccountId, place.accountId, row.id],
  );
  return {
    id: row.id,
    title: row.title,
    templateId: row.template_id,
    templateVersion: row.template_version,
    recordId: row.record_id,
    status: statusOf(row, context.now()),
    recipients: recipients.map((r) => ({
      contactId: r.contact_id,
      role: r.role,
      order: r.sign_order,
      url: links && r.token ? links.document(r.token) : null,
      status: r.status,
      declineReason: r.decline_reason,
      as: r.field_role,
      delivery: deliveries.get(r.id) ?? null,
    })),
    expiresOn: row.expires_on === null ? null : day(row.expires_on),
    payment: row.payment,
    invoiceId: row.invoice_id,
    shownSha256: row.shown_sha256,
    sha256: row.sha256,
    value: row.shown_lines === null ? null : { amountMicros: row.shown_lines.total, currency: row.shown_lines.currency },
    withdrawReason: row.withdraw_reason,
    remindEveryDays: row.remind_every_days,
    business: row.sender_role === null ? null : { role: row.sender_role, signedBy: row.sender_signed_by, signedName: options.links ? (row.sender_signature?.name ?? null) : null, signedAt: iso(row.sender_signed_at), fields: fillablesIn(await shownBody(db, place, row)).filter((f) => f.role === row.sender_role) },
    history: events.map((e) => ({ contactId: e.contact_id, action: e.action, at: iso(e.at) ?? '', device: options.links ? e.device : null, address: options.links ? e.address : null, seenSha256: e.seen_sha256 })),
  };
}

const addressOf = (context: ToolContext): string | null => (typeof context.clientAddress === 'string' && context.clientAddress !== '' ? context.clientAddress.slice(0, 64) : null);

async function addEvent(context: ToolContext, place: Place, documentId: string, event: { contactId: string | null; action: string; device?: string | null; seen?: string | null; address?: string | null }): Promise<void> {
  await dbOf(context).query(
    `INSERT INTO payments.document_events (sub_account_id, account_id, id, document_id, contact_id, action, device, seen_sha256, at, address)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [place.subAccountId, place.accountId, uuidv7(), documentId, event.contactId, event.action, event.device ?? null, event.seen ?? null, new Date(context.now()), event.address ?? null],
  );
}

async function changeDocument(context: ToolContext, place: Place, id: string, set: string, values: unknown[]): Promise<DocumentRow> {
  const db = dbOf(context);
  const before = await snap(db, 'document', place, id);
  await db.query(`UPDATE payments.documents SET ${set}, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, id, ...values]);
  await logRow(context, 'document', place, id, before);
  const row = await documentOf(db, place, id);
  if (!row) throw notFound();
  return row;
}

async function changeRecipient(context: ToolContext, place: Place, id: string, set: string, values: unknown[]): Promise<void> {
  const db = dbOf(context);
  const before = await snap(db, 'document-recipient', place, id);
  await db.query(`UPDATE payments.document_recipients SET ${set}, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [
    place.subAccountId,
    place.accountId,
    id,
    ...values,
  ]);
  await logRow(context, 'document-recipient', place, id, before);
}

const signs = (r: RecipientRow) => r.role !== 'viewer';

function inTurn(recipients: readonly RecipientRow[]): RecipientRow[] {
  if (recipients.some((r) => r.status === 'declined')) return [];
  const open = recipients.filter((r) => signs(r) && r.status !== 'signed');
  const orders = open.map((r) => r.sign_order ?? -1);
  const first = orders.length > 0 ? orders.reduce((a, b) => Math.min(a, b)) : null;
  return recipients.filter((r) => !signs(r) || (r.status !== 'signed' && (r.sign_order ?? -1) === first));
}

const allSigned = (recipients: readonly RecipientRow[]) => recipients.filter(signs).every((r) => r.status === 'signed');

async function giveLink(context: ToolContext, place: Place, r: RecipientRow): Promise<boolean> {
  if (r.token !== null) return false;
  const token = await addPublicToken(dbOf(context), { kind: SIGNER_KIND });
  await changeRecipient(context, place, r.id, 'token = $4', [token]);
  return true;
}

async function sendLink(
  context: ToolContext,
  deps: Deps,
  place: Place,
  doc: DocumentRow,
  r: RecipientRow,
  channels: readonly ('email' | 'sms')[],
  how: { kind: 'request' | 'turn' | 'reminder'; message?: string | undefined; reminder?: number; refused?: string[] },
): Promise<boolean> {
  const { message, reminder, refused } = how;
  const db = dbOf(context);
  let token = r.token;
  if (token === null) {
    token = await addPublicToken(db, { kind: SIGNER_KIND });
    await changeRecipient(context, place, r.id, "token = $4, status = 'sent'", [token]);
  } else if (r.status === 'waiting') {
    await changeRecipient(context, place, r.id, "status = 'sent'", []);
  }
  const url = (await pageLinks(deps, place)).document(token);
  let stored = false;
  const messages: Partial<Record<'email' | 'sms', string>> = {};
  const built =
    channels.length === 0
      ? null
      : await linkMessage(await documentLook(context, await businessName(db, place)), how.kind, { title: doc.title, role: r.role, url, lastDay: doc.expires_on, message: message ?? null });
  for (const channel of channels) {
    if (built === null) break;
    const sent = await sendToContact(context, {
      contactId: r.contact_id,
      channel,
      to: null,
      subject: built.subject,
      body: built.sms,
      ...(channel === 'email' ? { email: built.email, ...(built.action === null ? {} : { action: built.action }) } : {}),
      key: reminder === undefined ? `document-link-${doc.id}-${r.contact_id}-${channel}` : `document-reminder-${doc.id}-${r.contact_id}-${channel}-${reminder}`,
    });
    stored ||= sent.stored;
    if (sent.messageId !== null) messages[channel] = sent.messageId;
    if (!sent.stored && sent.reason !== null) refused?.push(sent.reason);
  }
  if (Object.keys(messages).length > 0) await changeRecipient(context, place, r.id, 'sent_messages = $4::jsonb', [JSON.stringify(messages)]);
  if (stored) await addEvent(context, place, doc.id, { contactId: r.contact_id, action: reminder === undefined ? 'sent' : 'reminded' });
  return stored || r.token === null || r.status === 'waiting';
}

function waitsFor(recipients: readonly RecipientRow[]): string {
  const roles = [...new Set(inTurn(recipients).filter(signs).map((r) => r.role))];
  return roles.length === 0 ? 'those before you' : `the ${roles.join(' and the ')} before you`;
}

async function channelsOf(db: ClientBase, place: Place, documentId: string): Promise<('email' | 'sms')[]> {
  const found = await rows<{ action: string }>(db, "SELECT DISTINCT action FROM payments.document_events WHERE sub_account_id = $1 AND account_id = $2 AND document_id = $3 AND (action LIKE 'channel:%' OR action = 'link')", [
    place.subAccountId,
    place.accountId,
    documentId,
  ]);
  const list = found.map((f) => f.action.slice('channel:'.length)).filter((c): c is 'email' | 'sms' => c === 'email' || c === 'sms');
  if (list.length > 0) return list;
  return found.some((f) => f.action === 'link') ? [] : ['email'];
}

const REMINDER_TOOL = 'payments.documents.reminders.run';
const REMINDER_EVENT = 'payments.document-reminder-due';
const reminderKey = (documentId: string): string => `payments.document-reminder:${documentId}`;
const MAX_REMINDERS = 10;

async function keepReminder(context: ToolContext, place: Place, row: DocumentRow): Promise<void> {
  const db = dbOf(context);
  if (row.remind_every_days === null) return;
  const sent = await one<{ n: number }>(db, "SELECT count(*)::int AS n FROM payments.document_events WHERE sub_account_id = $1 AND account_id = $2 AND document_id = $3 AND action = 'reminded'", [place.subAccountId, place.accountId, row.id]);
  const at = context.now() + row.remind_every_days * 24 * 60 * 60 * 1000;
  const lastDay = row.expires_on === null ? null : Date.parse(`${day(row.expires_on)}T23:59:59Z`);
  if (Number(sent?.n ?? 0) >= MAX_REMINDERS || (lastDay !== null && at > lastDay)) {
    await cancelEvents(db, reminderKey(row.id));
    return;
  }
  await scheduleEvent(db, { key: reminderKey(row.id), type: REMINDER_EVENT, recordKind: 'document', recordId: row.id, data: { documentId: row.id }, at: new Date(at), now: context.now(), tool: REMINDER_TOOL });
}

async function remindDue(context: ToolContext, deps: Deps, place: Place, row: DocumentRow): Promise<number> {
  const db = dbOf(context);
  const recipients = await recipientsOf(db, place, row.id);
  const channels = await channelsOf(db, place, row.id);
  const count = await one<{ n: number }>(db, "SELECT count(*)::int AS n FROM payments.document_events WHERE sub_account_id = $1 AND account_id = $2 AND document_id = $3 AND action = 'reminded'", [place.subAccountId, place.accountId, row.id]);
  let reminded = 0;
  for (const r of inTurn(recipients)) {
    if (!signs(r) || r.status === 'signed' || r.status === 'declined') continue;
    if (await sendLink(context, deps, place, row, r, channels, { kind: 'reminder', reminder: Number(count?.n ?? 0) + 1 })) reminded++;
  }
  return reminded;
}

function fieldsIn(body: unknown): string[] {
  const found = new Set<string>();
  const walk = (value: unknown) => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === 'object') {
      const o = value as Record<string, unknown>;
      if (o['type'] === 'field' && o['props'] !== null && typeof o['props'] === 'object') {
        const path = (o['props'] as Record<string, unknown>)['path'];
        if (typeof path === 'string' && path.trim() !== '') found.add(path.trim());
      }
      Object.values(o).forEach(walk);
    } else if (typeof value === 'string') {
      for (const m of value.matchAll(/\{\{\s*([a-z_]+\.[a-z0-9_.-]+)\s*(?:\|[^}]*)?\}\}/gi)) if (m[1]) found.add(m[1]);
    }
  };
  walk(body);
  return [...found].sort();
}

async function builder<T>(context: ToolContext, tool: string, input: Record<string, unknown>, base = 'body'): Promise<T> {
  const result = await context.tools.call(tool, input);
  if (result.ok) return result.data as T;
  const fields = (result.error.fields ?? []).map((f) => ({ ...f, path: f.path.replace(/^pages\.\d+\.document/, base) }));
  throw new ToolError({ ...result.error, ...(fields.length > 0 ? { fields } : {}) });
}

interface Rendered {
  pdfBase64: string;
  pages: number;
  fields: z.output<typeof RenderedField>[];
  unknownFields: string[];
  warnings: { code: string; message: string }[];
  values: Record<string, string>;
}

const render = (context: ToolContext, projectId: string, version: number, records: Record<string, string>, data: Record<string, unknown> = {}, values?: Record<string, string>, title?: string) =>
  builder<Rendered>(context, BUILDER_PDF, { projectId, version, records, data, ...(values === undefined ? {} : { values }), ...(title === undefined ? {} : { title }) });

const templateOut = (row: TemplateRow): z.output<typeof DocumentTemplate> => ({
  id: row.id,
  title: row.title,
  version: row.template_version,
  body: row.body,
  fields: row.fields,
  items: row.items,
  payment: row.payment,
  projectId: row.project_id,
  roles: rolesOf(row.body),
  signingFields: fillablesIn(row.body),
});

function refuseUnknown(rendered: Rendered): void {
  const merge = rendered.warnings.filter((w) => w.code === 'unknown-merge-field').flatMap((w) => mergeFieldUses(w.message).slice(0, 1).map((use) => use.field));
  const unknown = [...new Set([...rendered.unknownFields, ...merge])].sort();
  if (unknown.length === 0) return;
  const names = unknown.map((f) => `"${f}"`).join(', ');
  throw invalid('body', `The template names ${unknown.length === 1 ? 'a field that does not exist' : 'fields that do not exist'}: ${names}. Remove ${unknown.length === 1 ? 'it' : 'them'}, or add the custom field first.`);
}

async function addVersion(context: ToolContext, place: Place, row: TemplateRow): Promise<void> {
  const by = context.tenant.principal;
  await dbOf(context).query(
    `INSERT INTO payments.document_template_versions (sub_account_id, account_id, template_id, template_version, title, body, project_version, items, payment, saved_at, saved_by_kind, saved_by_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [place.subAccountId, place.accountId, row.id, row.template_version, row.title, JSON.stringify(row.body), row.project_version, JSON.stringify(row.items), row.payment, new Date(context.now()), by.kind, by.id],
  );
}

async function nextVersion(db: ClientBase, place: Place, templateId: string): Promise<number> {
  const found = await one<{ n: number }>(db, 'SELECT coalesce(max(template_version), 0) + 1 AS n FROM payments.document_template_versions WHERE sub_account_id = $1 AND account_id = $2 AND template_id = $3', [
    place.subAccountId,
    place.accountId,
    templateId,
  ]);
  return Number(found?.n ?? 1);
}

async function checkItems<L extends z.output<typeof LineInput>>(context: ToolContext, place: Place, items: readonly L[]): Promise<KeptLine<L>[]> {
  if (items.length === 0) return [];
  const db = dbOf(context);
  const priced = await priceLines(db, place, items, NO_BUYER, await taxBook(db, place), 'items');
  return withLineCurrency(items, priced.currency);
}

const PrintBody = z.object({ format: z.number().int(), kind: z.literal('print'), body: z.array(z.unknown()) });

export function documentTools(deps: Deps): AnyTool[] {
  const templateCreate = payTool({
    name: 'payments.documents.templates.create',
    title: 'Make a document template',
    description:
      "Use this to make a proposal or contract template. Its body is a print document of the builder, best written as one prose component, as the document editor writes it: { type: 'prose', props: { doc } }, doc a tree { type: 'doc', content: [...] } of paragraph, heading (attrs.level 1-3), bulletList/orderedList of listItem, blockquote, table/tableRow/tableCell/tableHeader, image (attrs.src: a media library address), horizontalRule, pageBreak, lineItems and totals; text nodes with marks bold, italic, underline, strike, link (attrs.href); merge fields as {{contact.first_name}} in the words; and fill-in fields as inline { type: 'fillable', attrs: { id, kind: signature|initials|date|text|checkbox|dropdown, role: 'Client', required, label, options } }, each role filled by one recipient. Older block bodies (heading, text, field, line-items, totals, signature, initials, signed-date blocks) still work. Items (catalogue prices) are what a document made from it sells, and payment says when they are paid: 'on-sign' (the signer pays as they sign), 'invoice-after' (an invoice is made and sent once everyone has signed) or 'none'. A field that does not exist is refused, naming it. Version 1 comes back; every save keeps its version in the template's history.",
    input: z.object({ title: z.string().trim().min(1).max(255), body: PrintBody, items: z.array(LineInput).default([]), payment: PaymentMode.default('none') }),
    output: DocumentTemplate,
    tables: ['payments.document_templates', 'payments.document_template_versions'],
    actionClass: 'reversible',
    action: 'manage-settings',
    copy: TEMPLATE_COPY,
    includes: [BUILDER_CREATE, BUILDER_PDF],
    examples: [{ title: 'Service agreement', body: { format: 1, kind: 'print', body: [{ type: 'heading', props: { text: 'Service agreement' } }, { type: 'signature', props: { signer: 'Client' } }] } }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      if (input.payment !== 'none' && input.items.length === 0) throw invalid('items', 'A template that takes payment needs at least one item to sell.');
      const items = await checkItems(context, place, input.items);
      const project = await builder<{ id: string; version: number }>(context, BUILDER_CREATE, { name: input.title, kind: 'print', pages: [{ path: 'index', document: input.body }] });
      refuseUnknown(await render(context, project.id, project.version, {}));
      const id = uuidv7();
      await db.query(
        `INSERT INTO payments.document_templates (sub_account_id, account_id, id, title, project_id, project_version, template_version, body, fields, items, payment, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8, $9, $10, clock_timestamp())`,
        [place.subAccountId, place.accountId, id, input.title, project.id, project.version, JSON.stringify(input.body), fieldsIn(input.body), JSON.stringify(items), input.payment],
      );
      await logRow(context, 'document-template', place, id, null);
      const row = await templateOf(db, place, id);
      if (!row) throw notFound();
      await addVersion(context, place, row);
      return templateOut(row);
    },
  });

  const templateUpdate = payTool({
    name: 'payments.documents.templates.update',
    title: 'Change a document template',
    description:
      'Saves a new version of a document template: its title, look (body), items or when they are paid. A field that does not exist is refused, naming it. The earlier versions stay in its history (payments.documents.template-versions.list), and an undo puts the one before back. Documents already made keep the version they were made from. Saving what is already there changes nothing.',
    input: z.object({ id: Id, title: z.string().trim().min(1).max(255).optional(), body: PrintBody.optional(), items: z.array(LineInput).optional(), payment: PaymentMode.optional() }),
    output: DocumentTemplate,
    tables: ['payments.document_templates', 'payments.document_template_versions'],
    actionClass: 'reversible',
    action: 'manage-settings',
    copy: TEMPLATE_COPY,
    includes: [BUILDER_UPDATE, BUILDER_PDF],
    examples: [{ id: EXAMPLE_ID, title: 'Service agreement (2027)' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const row = await templateOf(db, place, input.id, true);
      if (!row) throw notFound();
      const title = input.title ?? row.title;
      const given = input.items ?? row.items;
      const payment = input.payment ?? row.payment;
      const bodyChanged = input.body !== undefined && !sameValue(input.body, row.body);
      if (title === row.title && !bodyChanged && sameValue(given, row.items) && payment === row.payment) return kept(context, templateOut(row));
      if (payment !== 'none' && given.length === 0) throw invalid('items', 'A template that takes payment needs at least one item to sell.');
      const items = await checkItems(context, place, given);
      let projectVersion = row.project_version;
      if (bodyChanged || title !== row.title) {
        const project = await builder<{ version: number }>(context, BUILDER_UPDATE, {
          id: row.project_id,
          ...(notByAPerson(context) ? { expectedVersion: row.project_version } : {}),
          ...(title !== row.title ? { name: title } : {}),
          ...(bodyChanged ? { pages: [{ path: 'index', document: input.body }] } : {}),
        });
        projectVersion = project.version;
        if (bodyChanged) refuseUnknown(await render(context, row.project_id, projectVersion, {}));
      }
      const body = bodyChanged ? input.body : row.body;
      const version = await nextVersion(db, place, row.id);
      const before = await snap(db, 'document-template', place, row.id);
      await db.query(
        `UPDATE payments.document_templates SET title = $4, body = $5, fields = $6, items = $7, payment = $8, project_version = $9, template_version = $10, version = version + 1
          WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
        [place.subAccountId, place.accountId, row.id, title, JSON.stringify(body), fieldsIn(body), JSON.stringify(items), payment, projectVersion, version],
      );
      await logRow(context, 'document-template', place, row.id, before);
      const after = await templateOf(db, place, row.id);
      if (!after) throw notFound();
      await addVersion(context, place, after);
      return templateOut(after);
    },
  });

  const templateGet = payTool({
    name: 'payments.documents.templates.get',
    title: 'Read a document template',
    description: 'A document template as it is now. Every version it was saved at is in payments.documents.template-versions.list.',
    input: z.object({ id: Id }),
    output: DocumentTemplate,
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{ id: EXAMPLE_ID }],
    async handler(input, context) {
      const row = await templateOf(dbOf(context), placeOf(context), input.id);
      if (!row) throw notFound();
      return templateOut(row);
    },
  });

  const templateVersions = payTool({
    name: 'payments.documents.template-versions.list',
    title: "List a document template's versions",
    description: "A document template's history: every version it was saved at, newest first, with who saved it and when. An undo puts an earlier version back as the template and keeps every version here.",
    input: z.object({ templateId: Id }),
    output: z.object({ versions: z.array(TemplateVersion) }),
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{ templateId: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const row = await templateOf(db, place, input.templateId);
      if (!row) throw notFound();
      const history = await rows<{ template_version: number; title: string; project_version: number; payment: 'none' | 'on-sign' | 'invoice-after'; saved_at: Date; saved_by_kind: string; saved_by_id: string }>(
        db,
        'SELECT * FROM payments.document_template_versions WHERE sub_account_id = $1 AND account_id = $2 AND template_id = $3 ORDER BY template_version DESC',
        [place.subAccountId, place.accountId, row.id],
      );
      return {
        versions: history.map((v) => ({ version: v.template_version, title: v.title, projectVersion: v.project_version, payment: v.payment, savedAt: iso(v.saved_at) ?? '', savedBy: { kind: v.saved_by_kind, id: v.saved_by_id } })),
      };
    },
  });

  const templateDelete = payTool({
    name: 'payments.documents.templates.delete',
    title: 'Delete a document template',
    description: 'Use this to delete a document template: it leaves the list, and documents already made from it keep it as they were made. An undo brings it back.',
    input: z.object({ id: Id }),
    output: z.object({ id: Id, deleted: z.boolean() }),
    tables: ['payments.document_templates'],
    actionClass: 'reversible',
    action: 'manage-settings',
    copy: TEMPLATE_COPY,
    examples: [{ id: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const row = await templateOf(db, place, input.id, true);
      if (!row) throw notFound();
      const before = await snap(db, 'document-template', place, row.id);
      await db.query('UPDATE payments.document_templates SET deleted_at = clock_timestamp(), version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.id]);
      await logRow(context, 'document-template', place, row.id, before);
      return { id: row.id, deleted: true };
    },
  });

  const templateDuplicate = payTool({
    name: 'payments.documents.templates.duplicate',
    title: 'Duplicate a document template',
    description: 'Use this to make a new template from one: the same body, fields, items and payment, under a new title ("Copy of" its title unless one is given), at version 1.',
    input: z.object({ id: Id, title: z.string().trim().min(1).max(255).optional() }),
    output: DocumentTemplate,
    tables: ['payments.document_templates', 'payments.document_template_versions'],
    actionClass: 'reversible',
    action: 'manage-settings',
    copy: TEMPLATE_COPY,
    includes: ['payments.documents.templates.create'],
    examples: [{ id: EXAMPLE_ID }],
    async handler(input, context) {
      const row = await templateOf(dbOf(context), placeOf(context), input.id);
      if (!row) throw notFound();
      const made = await context.tools.call('payments.documents.templates.create', {
        title: input.title ?? `Copy of ${row.title}`.slice(0, 255),
        body: row.body,
        items: row.items,
        payment: row.payment,
      });
      if (!made.ok) throw new ToolError(made.error);
      return made.data as z.output<typeof DocumentTemplate>;
    },
  });

  const templateList = payTool({
    name: 'payments.documents.templates.list',
    title: 'List document templates',
    description:
      "The Sub-account's document templates, newest first; our ready ones to start from (starters, each with the body payments.documents.templates.create takes); and both as template cards (cards: source saved or built-in).",
    input: TemplateListInput,
    output: z.object({ templates: z.array(DocumentTemplate), starters: z.array(StarterOut) }).extend(TemplateCardsPage.shape),
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{}, { source: 'built-in' }],
    async handler(input, context) {
      const place = placeOf(context);
      const list = await rows<TemplateRow & { created_at: Date }>(dbOf(context), 'SELECT * FROM payments.document_templates WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL ORDER BY created_at DESC, id DESC', [
        place.subAccountId,
        place.accountId,
      ]);
      const saved = list.filter((row) => cardMatches(savedCard(row), input));
      const starters = DOCUMENT_STARTERS.filter((s) => cardMatches(starterCard(s), input));
      return {
        templates: saved.map(templateOut),
        starters: starters.map((s) => ({ id: s.id, title: s.title, description: s.description, body: structuredClone(s.body) })),
        cards: [...saved.map(savedCard), ...starters.map(starterCard)],
        nextCursor: null,
      };
    },
  });

  const templatePreview = payTool({
    name: 'payments.documents.templates.preview',
    title: 'Preview a document template',
    description:
      "Renders a document template (as it is now, or a version) for a Contact and a Record it is about (an Opportunity or a Company), as you see them: the PDF, and each Record field it shows with its readable label and value. Fields your Role hides are left out.",
    input: z.object({ id: Id, version: z.coerce.number().int().positive().optional(), contactId: Id.optional(), recordId: Id.optional() }),
    output: z.object({ pdfBase64: z.string(), pages: z.number().int(), fields: z.array(RenderedField) }),
    tables: [],
    actionClass: 'read',
    action: 'view',
    includes: [BUILDER_PDF],
    examples: [{ id: EXAMPLE_ID, contactId: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const row = await templateOf(db, place, input.id);
      if (!row) throw notFound();
      let projectVersion = row.project_version;
      if (input.version !== undefined && input.version !== row.template_version) {
        const v = await one<{ project_version: number }>(db, 'SELECT project_version FROM payments.document_template_versions WHERE sub_account_id = $1 AND account_id = $2 AND template_id = $3 AND template_version = $4', [
          place.subAccountId,
          place.accountId,
          row.id,
          input.version,
        ]);
        if (!v) throw invalid('version', `This template has no version ${input.version}.`);
        projectVersion = v.project_version;
      }
      if (input.contactId !== undefined) await visibleContactOrMissing(context, place, input.contactId, 'contact');
      const records = await recordsFor(context, place, input.contactId, input.recordId);
      const out = await render(context, row.project_id, projectVersion, records, printData(await pricedFor(context, deps, place, row.items, input.contactId ?? null)), undefined, row.title);
      return { pdfBase64: out.pdfBase64, pages: out.pages, fields: out.fields };
    },
  });

  const create = payTool({
    name: 'payments.documents.create',
    title: 'Make a document',
    description:
      "Makes a document from a template for its recipients (Contacts; or contactId alone for one signer), each a signer, an approver or a viewer, with an optional signing order (lower first; recipients with no order sign alongside the first) and the template role whose fields they fill (as: one of the template's roles, such as 'Client'; signers who name none take the roles left, in signing order), about a Record (recordId: an Opportunity or a Company; the first signer is the Contact its fields name), and an optional last day. It is rendered now, as you see the Records it names, and that PDF is what each recipient is shown. Nothing is sent until payments.documents.send.",
    input: z.object({
      templateId: Id,
      recordId: Id.optional(),
      recipients: z
        .array(
          z.object({
            contactId: Id,
            role: Role.default('signer'),
            order: z.number().int().min(0).optional(),
            as: z.string().trim().min(1).max(60).optional(),
          }),
        )
        .min(1)
        .max(200)
        .optional(),
      contactId: Id.optional(),
      expiresOn: LocalDate.optional(),
      remindEveryDays: z.number().int().min(1).max(30).optional(),
      businessRole: z.string().trim().min(1).max(60).optional(),
    }),
    output: DocumentOut,
    bearer: SIGNING_LINKS,
    tables: ['payments.documents', 'payments.document_recipients', 'payments.document_events'],
    actionClass: 'reversible',
    action: 'create',
    includes: [BUILDER_PDF],
    examples: [{ templateId: EXAMPLE_ID, contactId: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const template = await templateOf(db, place, input.templateId);
      if (!template) throw notFound();
      const recipients: { contactId: string; role: z.output<typeof Role>; order?: number | undefined; as?: string | undefined }[] =
        input.recipients ?? (input.contactId === undefined ? [] : [{ contactId: input.contactId, role: 'signer' as const }]);
      if (recipients.length === 0) throw invalid('recipients', 'Name the recipients, or the one Contact who signs (contactId).');
      await takeReferenced(context, place, [...recipients.map((r) => r.contactId), input.recordId]);
      const seen = new Set<string>();
      for (const [i, r] of recipients.entries()) {
        if (seen.has(r.contactId)) throw invalid(`recipients.${i}.contactId`, 'This Contact is a recipient already.');
        seen.add(r.contactId);
        await visibleContactOrMissing(context, place, r.contactId, 'contact');
      }
      if (!recipients.some((r) => r.role !== 'viewer')) throw invalid('recipients', 'A document needs at least one signer or approver.');
      const roles = rolesOf(template.body);
      if (input.businessRole !== undefined && !roles.includes(input.businessRole)) throw invalid('businessRole', `This template has no role "${input.businessRole}". Its roles are: ${roles.join(', ') || 'none'}.`);
      if (input.businessRole !== undefined && recipients.some((r) => r.as === input.businessRole)) throw invalid('businessRole', `A recipient fills "${input.businessRole}" already; the business fills another role.`);
      const fieldRoles = assignRoles(roles.filter((r) => r !== input.businessRole), recipients);
      if (input.expiresOn !== undefined && input.expiresOn < today(context)) throw invalid('expiresOn', 'The last day to sign is already past.');
      const firstSigner =
        recipients
          .map((r, i) => ({ r, i }))
          .filter(({ r }) => r.role !== 'viewer')
          .sort((a, b) => (a.r.order ?? -1) - (b.r.order ?? -1) || a.i - b.i)[0]?.r.contactId ?? null;
      const records = await recordsFor(context, place, firstSigner ?? undefined, input.recordId);
      const id = uuidv7();
      const priced = await pricedFor(context, deps, place, template.items, firstSigner);
      const shown = await render(context, template.project_id, template.project_version, records, printData(priced), undefined, template.title);
      const bytes = Buffer.from(shown.pdfBase64, 'base64');
      const recordKind = input.recordId === undefined ? null : (Object.keys(records).find((k) => k !== 'contact') ?? null);
      await db.query(
        `INSERT INTO payments.documents (sub_account_id, account_id, id, template_id, template_version, project_id, project_version, title, record_kind, record_id, status, expires_on, items, payment,
                                         shown_pdf, shown_sha256, shown_lines, shown_values, remind_every_days, sender_role, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'draft', $11, $12, $13, $14, $15, $16, $17, $18, $19, clock_timestamp())`,
        [
          place.subAccountId, place.accountId, id, template.id, template.template_version, template.project_id, template.project_version, template.title, recordKind, input.recordId ?? null,
          input.expiresOn ?? null, JSON.stringify(template.items), template.payment, bytes, sha256(bytes), priced === null ? null : JSON.stringify(priced), JSON.stringify(shown.values),
          input.remindEveryDays ?? null,
          input.businessRole ?? null,
        ],
      );
      await logRow(context, 'document', place, id, null);
      for (const r of recipients) {
        const rid = uuidv7();
        const who = await contactInfo(db, place, r.contactId);
        await db.query(
          `INSERT INTO payments.document_recipients (sub_account_id, account_id, id, document_id, contact_id, role, sign_order, status, field_role, shown_name, shown_email)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'waiting', $8, $9, $10)`,
          [place.subAccountId, place.accountId, rid, id, r.contactId, r.role, r.order ?? null, fieldRoles.get(r.contactId) ?? null, (who?.name ?? '').slice(0, 200), (who?.email ?? '').slice(0, 320)],
        );
        await logRow(context, 'document-recipient', place, rid, null);
      }
      await addEvent(context, place, id, { contactId: null, action: 'created' });
      const row = await documentOf(db, place, id);
      if (!row) throw notFound();
      return documentOut(context, deps, place, row, { links: await linksFor(context, place) });
    },
  });

  const send = payTool({
    name: 'payments.documents.send',
    title: 'Send documents for signing',
    description:
      "Sends each document by email or SMS: every recipient whose turn it is gets their own link at once (viewers, and the first signers in order); later signers get theirs when it is their turn. A document that sells items also needs create in Payments, since it makes an invoice. A recipient with no email or phone for a channel refuses the send, naming them; nothing goes. Sending to more than 20 recipients at once is a bulk send, which an agent needs a person's approval for. Sending again sends the same links to whoever's turn it is.",
    input: z.object({
      ids: z.array(Id).min(1).max(100),
      channels: z.array(z.enum(['email', 'sms', 'link'])).min(1),
      message: z.string().trim().max(2000).optional(),
    }),
    output: z.object({ documents: z.array(DocumentOut) }),
    bearer: SIGNING_LINKS_IN_LIST,
    tables: ['payments.documents', 'payments.document_recipients', 'payments.document_events'],
    actionClass: 'irreversible',
    action: 'send',
    includes: [SEND_MESSAGE, BRAND_THEME],
    sensitive: { kind: 'bulk-send', appliesTo: () => false, agentsAtRunTime: true },
    examples: [{ ids: [EXAMPLE_ID], channels: ['email'] }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const channels = [...new Set(input.channels)].filter((c): c is 'email' | 'sms' => c !== 'link');
      const docs: DocumentRow[] = [];
      await takeReferenced(context, place, await recordsNamed(db, place, 'document', input.ids));
      for (const [i, id] of input.ids.entries()) {
        const row = await visibleDocument(context, place, id, true);
        const status = statusOf(row, context.now());
        if (status === 'withdrawn' || status === 'declined' || status === 'completed' || status === 'expired') throw invalid(`ids.${i}`, `This document is ${status}, so it cannot be sent.`);
        docs.push(row);
      }
      if (docs.some((d) => d.items.length > 0) && !(await mayCreate(context, place))) {
        throw new ToolError({ code: 'forbidden', message: 'Sending a document that sells items makes an invoice, which your Role may not create in Payments.' });
      }
      if (docs.some((d) => d.payment === 'on-sign')) payableOn(await salesAccount(db, place), 'ids');
      let count = 0;
      for (const doc of docs) {
        for (const r of await recipientsOf(db, place, doc.id)) {
          count++;
          const contact = await visibleContactOrMissing(context, place, r.contact_id, 'contact');
          for (const channel of channels) {
            if (channel === 'sms' && !contact.phone) throw invalid('channels', `${nameOf(contact)} has no phone, so the document cannot go by SMS.`);
            if (channel === 'email' && !contact.email) throw invalid('channels', `${nameOf(contact)} has no email, so the document cannot go by email.`);
          }
        }
      }
      if (count > BULK_SEND && notByAPerson(context) && context.approved !== true) {
        throw new NeedsPerson('bulk-send', `This sends documents to ${count} recipients, so a person must approve it.`, count);
      }
      const out: DocumentOut[] = [];
      let wrote = false;
      for (const doc of docs) {
        for (const channel of channels) {
          const known = await one(db, 'SELECT 1 FROM payments.document_events WHERE sub_account_id = $1 AND account_id = $2 AND document_id = $3 AND action = $4', [place.subAccountId, place.accountId, doc.id, `channel:${channel}`]);
          if (!known) {
            await addEvent(context, place, doc.id, { contactId: null, action: `channel:${channel}` });
            wrote = true;
          }
        }
        let row = doc;
        if (row.status === 'draft') {
          row = await changeDocument(context, place, row.id, "status = 'sent'", []);
          wrote = true;
        }
        const recipients = await recipientsOf(db, place, row.id);
        const turn = inTurn(recipients);
        const refused: string[] = [];
        const before = await one<{ n: number }>(db, "SELECT count(*)::int AS n FROM payments.document_events WHERE sub_account_id = $1 AND account_id = $2 AND document_id = $3 AND action = 'sent'", [place.subAccountId, place.accountId, row.id]);
        for (const r of turn) wrote = (await sendLink(context, deps, place, row, r, channels, { kind: 'request', message: input.message, refused })) || wrote;
        const after = await one<{ n: number }>(db, "SELECT count(*)::int AS n FROM payments.document_events WHERE sub_account_id = $1 AND account_id = $2 AND document_id = $3 AND action = 'sent'", [place.subAccountId, place.accountId, row.id]);
        if (channels.length > 0 && refused.length > 0 && Number(after?.n ?? 0) === Number(before?.n ?? 0)) {
          throw invalid('channels', `Nothing was sent: ${refused[0] ?? ''} You can still share the links by hand.`);
        }
        if (channels.length === 0 && input.channels.includes('link')) {
          const known = await one(db, "SELECT 1 FROM payments.document_events WHERE sub_account_id = $1 AND account_id = $2 AND document_id = $3 AND action = 'link'", [place.subAccountId, place.accountId, row.id]);
          if (!known) {
            await addEvent(context, place, row.id, { contactId: null, action: 'link' });
            wrote = true;
          }
        }
        if (row.remind_every_days !== null && doc.status === 'draft') await keepReminder(context, place, row);
        for (const r of recipients) if (!turn.some((t) => t.id === r.id) && r.status === 'waiting') wrote = (await giveLink(context, place, r)) || wrote;
        out.push(await documentOut(context, deps, place, row, { links: true }));
      }
      return wrote ? { documents: out } : kept(context, { documents: out });
    },
  });

  const withdraw = payTool({
    name: 'payments.documents.withdraw',
    title: 'Withdraw a document',
    description:
      "Use this to withdraw (void) a document at any time before everyone has signed it, with an optional reason: its links then say it was withdrawn (and why), nothing more can be signed, its reminders stop, and each recipient who was sent it is told by email unless notify is false. Refused once it is completed or declined, and once a payment was taken for it (refund that first).",
    input: z.object({ id: Id, reason: z.string().trim().max(2000).optional(), notify: z.boolean().default(true) }),
    output: DocumentOut,
    bearer: SIGNING_LINKS,
    tables: ['payments.documents', 'payments.document_events'],
    actionClass: 'irreversible',
    action: 'send',
    includes: [SEND_MESSAGE, BRAND_THEME],
    examples: [{ id: EXAMPLE_ID, reason: 'The prices changed; a new copy follows.' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const row = await visibleDocument(context, place, input.id, true);
      if (row.status === 'withdrawn') return kept(context, await documentOut(context, deps, place, row, { links: true }));
      if (row.status === 'completed' || row.status === 'declined') throw invalid('id', `This document is ${row.status}, so it can no longer be withdrawn.`);
      const invoice = row.invoice_id === null ? null : await invoiceRow(db, place, row.invoice_id);
      if (invoice && num(invoice.paid_micros) + num(invoice.processing_micros) > 0) throw invalid('id', 'A payment was taken for this document, so it cannot be withdrawn: refund the payment first.');
      const reason = input.reason === undefined || input.reason === '' ? null : input.reason;
      const changed = await changeDocument(context, place, row.id, "status = 'withdrawn', withdraw_reason = $4", [reason]);
      await addEvent(context, place, row.id, { contactId: null, action: 'withdrawn' });
      await cancelEvents(db, reminderKey(row.id));
      if (input.notify && row.status !== 'draft') {
        const told = (await recipientsOf(db, place, row.id)).filter((r) => r.token !== null && r.status !== 'waiting');
        const look = told.length === 0 ? null : await documentLook(context, await businessName(db, place));
        const byRole = new Map<RecipientRow['role'], Awaited<ReturnType<typeof withdrawnMessage>>>();
        for (const r of told) {
          if (look === null) break;
          const built = byRole.get(r.role) ?? (await withdrawnMessage(look, { title: row.title, role: r.role, reason }));
          byRole.set(r.role, built);
          await sendToContact(context, {
            contactId: r.contact_id,
            channel: 'email',
            to: null,
            subject: built.subject,
            body: built.sms,
            email: built.email,
            ...(built.action === null ? {} : { action: built.action }),
            key: `document-withdrawn-${row.id}-${r.contact_id}`,
          });
        }
      }
      return documentOut(context, deps, place, changed, { links: true });
    },
  });

  const remind = payTool({
    name: 'payments.documents.remind',
    title: 'Remind recipients to sign',
    description: "Use this to remind whoever has not signed a sent document yet and whose turn it is: they get their own link again, by the channels it was sent by. Refused once it is completed, declined, withdrawn or expired.",
    input: z.object({ id: Id }),
    output: z.object({ document: DocumentOut, reminded: z.number().int() }),
    bearer: { paths: ['document.recipients.url'], right: 'send' },
    tables: ['payments.document_recipients', 'payments.document_events'],
    actionClass: 'irreversible',
    action: 'send',
    includes: [SEND_MESSAGE, BRAND_THEME],
    examples: [{ id: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const row = await visibleDocument(context, place, input.id, true);
      const status = statusOf(row, context.now());
      if (status !== 'sent') throw invalid('id', status === 'awaiting-payment' ? 'Everyone signed this document; it waits only for payment.' : `This document is ${status}, so there is no one to remind.`);
      const reminded = await remindDue(context, deps, place, row);
      const out = { document: await documentOut(context, deps, place, row, { links: true }), reminded };
      return reminded === 0 ? kept(context, out) : out;
    },
  });

  const reminders = payTool({
    name: REMINDER_TOOL,
    title: 'Remind about a document waiting for signatures',
    description: "For the engine's timers only: every few days, as a document was sent with, sends whoever has not signed yet and whose turn it is their link again, until it is completed, declined, withdrawn or expired.",
    input: DueEvent,
    output: z.object({ reminded: z.number().int() }),
    tables: ['payments.document_recipients', 'payments.document_events'],
    actionClass: 'irreversible',
    undo: { none: 'A reminder that went cannot be taken back.' },
    action: 'send',
    principals: ['system'],
    platformCalls: [SEND_MESSAGE, BRAND_THEME],
    examples: [{ eventId: EXAMPLE_ID, type: REMINDER_EVENT, recordKind: 'document', recordId: EXAMPLE_ID, data: { documentId: EXAMPLE_ID }, activityId: null, occurredAt: '2027-02-04T00:00:00.000Z' }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const id = typeof input.data['documentId'] === 'string' ? input.data['documentId'] : null;
      const { due, row } = await dueUnder(context, place, input.eventId, 'document', id, (did) => documentOf(db, place, did, true));
      if (!due || !row || statusOf(row, context.now()) !== 'sent') return kept(context, { reminded: 0 });
      const reminded = await remindDue(context, deps, place, row);
      await keepReminder(context, place, row);
      return reminded === 0 ? kept(context, { reminded }) : { reminded };
    },
  });

  const countersign = payTool({
    name: 'payments.documents.countersign',
    title: "Sign a document for the business",
    description:
      "Use this when a User signs the role a document's business fills itself (its businessRole, such as 'Business'), in the app, before or after its recipients: the signature goes in every signature field of that role, initials in every initials field, today's date in its date fields, and values by field id in its text, checkbox and dropdown fields (a field not of that role, or a required one left empty, is refused). Only a person signs: no agent, workflow or App. Once its recipients have signed too (and paid, where it asks), the document is completed and everyone gets the signed copy.",
    input: z.object({
      id: Id,
      signature: z.object({ kind: z.enum(['drawn', 'typed']), value: z.string().min(1).max(400_000) }),
      initials: z.object({ kind: z.enum(['drawn', 'typed']), value: z.string().min(1).max(200_000) }).optional(),
      values: z.record(z.string().max(64), z.union([z.string().max(2_000), z.boolean()])).default({}),
    }),
    output: DocumentOut,
    bearer: SIGNING_LINKS,
    tables: ['payments.documents', 'payments.document_events', 'payments.invoices'],
    actionClass: 'irreversible',
    undo: { none: 'A signature stands as signed; withdraw the document and send a new one instead.' },
    action: 'send',
    principals: ['user'],
    includes: [SEND_MESSAGE, BUILDER_PDF, BRAND_THEME, 'session.get'],
    examples: [{ id: EXAMPLE_ID, signature: { kind: 'typed', value: 'Jordan Reyes' } }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const row = await visibleDocument(context, place, input.id, true);
      if (row.sender_role === null) throw invalid('id', 'This document has no role for the business to sign.');
      if (row.sender_signed_at !== null) return kept(context, await documentOut(context, deps, place, row, { links: true }));
      const why = closed(row, context.now());
      if (why !== null && row.status !== 'draft') throw invalid('id', why);
      if (row.status === 'completed') throw invalid('id', 'This document is completed already.');
      if (input.signature.kind === 'drawn' && !PNG.test(input.signature.value)) throw invalid('signature.value', 'A drawn signature is a PNG image (a data:image/png;base64 URL).');
      const now = new Date(context.now());
      const fills = fillsFor(fillablesIn(await shownBody(db, place, row)).filter((f) => f.role === row.sender_role), input, now.toISOString());
      const session = await context.tools.call('session.get', {});
      const user = session.ok ? (session.data as { user?: { name?: string; email?: string } | null }).user : null;
      let changed = await changeDocument(context, place, row.id, 'sender_fills = $4, sender_signature = $5, sender_signed_by = $6, sender_signed_at = $7', [
        fills === null ? null : JSON.stringify(fills),
        JSON.stringify({ kind: input.signature.kind, value: input.signature.value.trim(), ...(user?.name ? { name: user.name.slice(0, 200) } : {}), ...(user?.email ? { email: user.email.slice(0, 320) } : {}) }),
        context.tenant.principal.id,
        now,
      ]);
      await addEvent(context, place, row.id, { contactId: null, action: 'countersigned', device: deviceOf(context), address: addressOf(context) });
      const recipients = await recipientsOf(db, place, row.id);
      if ((changed.status === 'sent' || changed.status === 'awaiting-payment') && allSigned(recipients) && !(changed.payment === 'on-sign' && !(await paidFor(db, place, changed)))) {
        await finish(context, deps, place, changed, recipients);
        changed = (await documentOf(db, place, row.id)) ?? changed;
      }
      return documentOut(context, deps, place, changed, { links: true });
    },
  });

  const clone = payTool({
    name: 'payments.documents.clone',
    title: 'Copy a document',
    description:
      "Use this to make a new draft from a document, to change and send again (a document already sent never changes: withdraw it, then send its copy): the same template (as it is now), recipients with their roles and order, Record and reminders. Nothing is sent.",
    input: z.object({ id: Id }),
    output: DocumentOut,
    bearer: SIGNING_LINKS,
    tables: ['payments.documents', 'payments.document_recipients', 'payments.document_events'],
    actionClass: 'reversible',
    action: 'create',
    includes: ['payments.documents.create'],
    examples: [{ id: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const row = await visibleDocument(context, place, input.id);
      const recipients = await recipientsOf(dbOf(context), place, row.id);
      const made = await context.tools.call('payments.documents.create', {
        templateId: row.template_id,
        ...(row.record_id === null ? {} : { recordId: row.record_id }),
        recipients: recipients.map((r) => ({ contactId: r.contact_id, role: r.role, ...(r.sign_order === null ? {} : { order: r.sign_order }), ...(r.field_role === null ? {} : { as: r.field_role }) })),
        ...(row.remind_every_days === null ? {} : { remindEveryDays: row.remind_every_days }),
        ...(row.sender_role === null ? {} : { businessRole: row.sender_role }),
      });
      if (!made.ok) throw new ToolError(made.error);
      return made.data as DocumentOut;
    },
  });

  const get = payTool({
    name: 'payments.documents.get',
    title: 'Read a document',
    description:
      "A document: its status, recipients with their links and turn, its history (every send, view, signature and decline with its time, device and the SHA-256 of what was shown), its invoice, and once completed its signed PDF's file (records.files.link) and SHA-256. For a Role that may send documents, each recipient's delivery says how the latest link or reminder sent to them fared (its message read from Conversations): failed (an email bounced, a text not delivered), complained (marked as spam) or blocked (never sent), with the reason, which sending again fixes once their email or phone is right.",
    input: z.object({ id: Id }),
    output: DocumentOut,
    bearer: SIGNING_LINKS,
    tables: [],
    actionClass: 'read',
    action: 'view',
    includes: [MESSAGE_GET],
    examples: [{ id: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const row = await visibleDocument(context, place, input.id);
      const links = await linksFor(context, place);
      return documentOut(context, deps, place, row, { links, delivery: links });
    },
  });

  const list = payTool({
    name: 'payments.documents.list',
    title: 'List documents',
    description:
      "The Sub-account's documents, newest first, a page at a time (cursor, limit: 50 unless given), optionally of one status, one recipient (contactId), about one Record (recordId: an Opportunity or a Company), made from one day to another (from, to) or whose title or a recipient's name or email holds words (query). counts says how many there are of each status with the other filters, for tabs.",
    input: PageInput.extend({
      status: DocumentOut.shape.status.optional(),
      contactId: Id.optional(),
      recordId: Id.optional(),
      query: z.string().trim().min(1).max(200).optional(),
      from: LocalDate.optional(),
      to: LocalDate.optional(),
    }),
    output: z.object({
      documents: z.array(DocumentOut),
      cursor: z.string().nullable(),
      counts: z.record(DocumentOut.shape.status, z.number().int()),
    }),
    bearer: SIGNING_LINKS_IN_LIST,
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{}],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      checkRange(input.from, input.to);
      const words = input.query === undefined ? null : `%${input.query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const found = await rows<DocumentRow>(
        db,
        `SELECT ${DOC_COLUMNS} FROM payments.documents d WHERE d.sub_account_id = $1 AND d.account_id = $2 AND d.deleted_at IS NULL
           AND ($3::uuid IS NULL OR EXISTS (SELECT 1 FROM payments.document_recipients r WHERE r.sub_account_id = d.sub_account_id AND r.account_id = d.account_id AND r.document_id = d.id AND r.contact_id = $3))
           AND ($4::uuid IS NULL OR d.record_id = $4)
           AND ($5::date IS NULL OR d.created_at >= $5::date) AND ($6::date IS NULL OR d.created_at < $6::date + 1)
           AND ($7::text IS NULL OR d.title ILIKE $7 OR EXISTS (SELECT 1 FROM payments.document_recipients r WHERE r.sub_account_id = d.sub_account_id AND r.account_id = d.account_id AND r.document_id = d.id AND (r.shown_name ILIKE $7 OR r.shown_email ILIKE $7)))
         ORDER BY d.created_at DESC, d.id DESC`,
        [place.subAccountId, place.accountId, input.contactId ?? null, input.recordId ?? null, input.from ?? null, input.to ?? null, words],
      );
      const visible = await seenDocuments(context, place, found);
      const counts = Object.fromEntries(DocumentOut.shape.status.options.map((st) => [st, 0])) as Record<DocumentOut['status'], number>;
      const matching: DocumentRow[] = [];
      for (const row of found) {
        if (!visible.has(row.id)) continue;
        const status = statusOf(row, context.now());
        counts[status] += 1;
        if (input.status === undefined || status === input.status) matching.push(row);
      }
      const { rows: shown, cursor } = pageOfList(matching, input, 'payments.documents', (d) => d.created_at);
      const links = await linksFor(context, place);
      const out: DocumentOut[] = [];
      for (const row of shown) out.push(await documentOut(context, deps, place, row, { links }));
      return { documents: out, cursor, counts };
    },
  });

  async function byToken(context: ToolContext, place: Place, token: string): Promise<{ r: RecipientRow; doc: DocumentRow }> {
    const db = dbOf(context);
    const recipient = (sql: string) => one<RecipientRow>(db, `SELECT * FROM payments.document_recipients WHERE sub_account_id = $1 AND account_id = $2 AND token = $3${sql}`, [place.subAccountId, place.accountId, token]);
    const seen = await recipient('');
    if (!seen) throw notFound();
    const { r, doc } = await lockUnder(context, place, 'document', seen.document_id, async () => {
      const held = await recipient(' FOR UPDATE');
      return { r: held, doc: held === undefined ? null : await documentOf(db, place, held.document_id, true) };
    });
    if (!r || !doc) throw notFound();
    return { r, doc };
  }

  function closed(doc: DocumentRow, now: number): string | null {
    const status = statusOf(doc, now);
    if (status === 'withdrawn') return doc.withdraw_reason ? `This document was withdrawn, so nothing can be signed: ${doc.withdraw_reason}` : 'This document was withdrawn, so nothing can be signed.';
    if (status === 'declined') return 'This document was declined, so nothing more can be signed.';
    if (status === 'expired') return `This document expired on ${doc.expires_on === null ? '' : day(doc.expires_on)}, so it can no longer be signed.`;
    if (status === 'draft') return 'This document has not been sent yet.';
    return null;
  }

  const SignerView = z.object({
    document: DocumentOut,
    you: z.object({ contactId: Id, role: Role, status: Signer.shape.status, yourTurn: z.boolean(), as: z.string().nullable(), name: z.string() }),
    closed: z.string().nullable(),
    content: z.unknown().nullable(),
    signingFields: z.array(SigningField),
    priced: z
      .object({
        lines: z.array(z.object({ name: z.string(), quantity: z.number(), unitPrice: Money, amount: Money })),
        totals: z.object({ subtotal: Money, discountTotal: Money, taxes: z.array(z.object({ name: z.string(), rate: z.number(), amount: Money })), total: Money }),
      })
      .nullable(),
    filled: z.record(z.string(), z.object({ text: z.string().optional(), image: z.string().optional(), checked: z.boolean().optional(), at: z.string().optional() })),
    pdfBase64: z.string().nullable(),
    pdfSha256: z.string().nullable(),
    payUrl: z.string().nullable(),
  });

  const SignerPage = SignerView.extend({
    business: z.string(),
    theme: CheckoutTheme,
    fieldsUrl: z.string().nullable(),
  });

  async function signingFields(context: ToolContext, place: Place, r: RecipientRow, doc: DocumentRow): Promise<string | null> {
    if (doc.payment !== 'on-sign' || doc.items.length === 0 || r.role === 'viewer' || doc.status === 'completed' || closed(doc, context.now()) !== null) return null;
    const db = dbOf(context);
    if (await paidFor(db, place, doc)) return null;
    const invoice = doc.invoice_id === null ? null : await invoiceRow(db, place, doc.invoice_id);
    if (invoice && invoice.state === 'void') return null;
    let account: AccountRow | null;
    let methods: readonly PaymentMethodKind[];
    if (invoice) {
      account = invoice.payment_account_id ? await accountOf(db, context.tenant, invoice.payment_account_id) : null;
      methods = invoice.methods;
    } else {
      account = await salesAccount(db, place);
      const offered = methodsOf(deps, account);
      methods = (await settingsOf(db, place)).methods.invoices.filter((m) => offered.includes(m));
    }
    if (!account || !canTakePayments(account) || !methods.includes('card')) return null;
    const customer = invoice?.contact_id ?? r.contact_id;
    const provider = providerOf(deps, account.provider);
    const { setupId } = await provider.startCardSetup({ providerAccountId: account.provider_account_id, customer, idempotencyKey: `document-page:${doc.id}:${customer}` });
    return provider.cardFields({ providerAccountId: account.provider_account_id, setupId }).url;
  }

  async function pageOf(context: ToolContext, place: Place, r: RecipientRow, doc: DocumentRow): Promise<z.output<typeof SignerView>> {
    const db = dbOf(context);
    const recipients = await recipientsOf(db, place, doc.id);
    const me = recipients.find((x) => x.id === r.id) ?? r;
    const pdf = await one<{ shown_pdf: Buffer | null; signed_pdf: Buffer | null }>(db, 'SELECT shown_pdf, signed_pdf FROM payments.documents WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
      place.subAccountId,
      place.accountId,
      doc.id,
    ]);
    const bytes = doc.status === 'completed' ? (pdf?.signed_pdf ?? null) : (pdf?.shown_pdf ?? null);
    const invoice = doc.invoice_id === null ? null : await invoiceRow(db, place, doc.invoice_id);
    const body = await shownBody(db, place, doc);
    const content = shownContent(body, doc.shown_values);
    return {
      document: await documentOut(context, deps, place, doc, { links: false }),
      you: { contactId: me.contact_id, role: me.role, status: me.status, yourTurn: inTurn(recipients).some((x) => x.id === me.id) && me.status !== 'signed', as: me.field_role, name: (me.shown_name ?? (await contactInfo(db, place, me.contact_id))?.name ?? '').slice(0, 200) },
      closed: closed(doc, context.now()),
      content: content === null ? null : await inlineImages(deps, content),
      signingFields: fillablesIn(body),
      priced: doc.shown_lines === null ? null : pricedOut(doc.shown_lines),
      filled: fillsOf(recipients, doc),
      pdfBase64: bytes === null ? null : bytes.toString('base64'),
      pdfSha256: doc.status === 'completed' ? doc.sha256 : doc.shown_sha256,
      payUrl: invoice ? (await pageLinks(deps, place)).invoice(invoice.pay_token) : null,
    };
  }

  const open = payTool({
    name: 'payments.documents.open',
    title: 'Open a document to sign',
    description:
      "What a recipient's own link shows: who sends it, the document's PDF (the signed one once everyone signed), whether it is their turn, why nothing can be signed when it was withdrawn, declined or expired, and, while it asks for payment on signing and is not paid yet, the payment provider's own card fields (fieldsUrl), whose token payments.documents.sign takes as card. Each opening is kept in the document's history with its time, device and the SHA-256 of the PDF shown.",
    input: z.object({ token: z.string().min(1) }),
    output: SignerPage,
    bearer: { paths: ['document.recipients.url'], right: 'send' },
    tables: ['payments.document_recipients', 'payments.document_events'],
    actionClass: 'irreversible',
    undo: { none: 'A view is kept as it happened.' },
    action: 'view',
    principals: ['visitor'],
    visitor: { token: (input) => ({ kind: SIGNER_KIND, value: input.token }) },
    examples: [{ token: 'signer-token' }],
    async handler(input, context) {
      const place = placeOf(context);
      const { r, doc } = await byToken(context, place, input.token);
      if (r.status === 'sent') {
        await changeRecipient(context, place, r.id, "status = 'viewed'", []);
        documentEvent(context, 'viewed', doc, { contactId: r.contact_id });
      }
      await addEvent(context, place, doc.id, { contactId: r.contact_id, action: 'viewed', device: deviceOf(context), seen: doc.status === 'completed' ? doc.sha256 : doc.shown_sha256, address: addressOf(context) });
      const page = { ...(await pageOf(context, place, r, doc)), business: await businessName(dbOf(context), place), theme: await checkoutTheme(dbOf(context), place), fieldsUrl: await signingFields(context, place, r, doc) };
      return context.activity.recorded ? page : kept(context, page);
    },
  });

  const SignResult = DocumentOut.extend({
    you: SignerView.shape.you,
    payUrl: z.string().nullable(),
    payment: z.object({ paid: z.boolean(), reason: z.string().nullable(), payment: Payment.nullable() }).nullable(),
  });
  type SignResult = z.output<typeof SignResult>;

  async function resultOf(context: ToolContext, place: Place, r: RecipientRow, doc: DocumentRow, payment: SignResult['payment']): Promise<SignResult> {
    const page = await pageOf(context, place, r, doc);
    return { ...page.document, you: page.you, payUrl: page.payUrl, payment };
  }

  const sign = payTool({
    name: 'payments.documents.sign',
    title: 'Sign a document',
    description:
      "The recipient on their own link signs (drawn: a PNG data URL; typed: their name), in the document's order, filling in their own fields of the role they take: the signature goes in every signature field of theirs, initials (given, or a typed name's) in every initials field, today's date in every date field, and values by field id in their text, checkbox and dropdown fields; a required field left empty, a field that is someone else's or one that does not exist is refused, naming it. A document that asks for payment on signing takes the card from the provider's hosted fields (card, a token) for its invoice; a declined card keeps the signature, and the document waits for payment, payable again on the same link (sign again with a card, or the invoice's payUrl). Refused when it is not their turn, or the document was withdrawn, declined or expired. Once everyone signed (and paid), the signed PDF is frozen and everyone gets it.",
    input: z.object({
      token: z.string().min(1),
      signature: z.object({ kind: z.enum(['drawn', 'typed']), value: z.string().min(1).max(400_000) }),
      initials: z.object({ kind: z.enum(['drawn', 'typed']), value: z.string().min(1).max(200_000) }).optional(),
      values: z.record(z.string().max(64), z.union([z.string().max(2_000), z.boolean()])).default({}),
      card: z.string().min(1).optional(),
    }),
    output: SignResult,
    bearer: SIGNING_LINKS,
    tables: ['payments.documents', 'payments.document_recipients', 'payments.document_events', 'payments.invoices', 'payments.payments'],
    actionClass: 'irreversible',
    undo: { none: 'A signature stands as signed; a payment is refunded with payments.refunds.create.' },
    action: 'create',
    principals: ['visitor'],
    visitor: { token: (input) => ({ kind: SIGNER_KIND, value: input.token }) },
    examples: [{ token: 'signer-token', signature: { kind: 'typed', value: 'Ada Lovelace' } }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      const { r, doc } = await byToken(context, place, input.token);
      const why = closed(doc, context.now());
      if (why !== null) throw invalid('token', why);
      if (r.role === 'viewer') throw invalid('token', 'You were sent this document to read; there is nothing for you to sign.');
      if (input.signature.kind === 'drawn' && !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(input.signature.value)) throw invalid('signature.value', 'A drawn signature is a PNG image (a data:image/png;base64 URL).');
      if (input.signature.kind === 'typed' && input.signature.value.trim().length > 200) throw invalid('signature.value', 'A typed signature is your name, at most 200 characters.');
      let current = doc;
      if (r.status !== 'signed') {
        if (doc.status === 'completed') throw invalid('token', 'This document is completed already.');
        const all = await recipientsOf(db, place, doc.id);
        if (!inTurn(all).some((x) => x.id === r.id)) throw invalid('token', `It is not your turn to sign yet: it waits for ${waitsFor(all)} to sign first, and you are sent it then.`);
        const fills = fillsFor(fillablesIn(await shownBody(db, place, doc)).filter((f) => r.field_role !== null && f.role === r.field_role), input, new Date(context.now()).toISOString());
        await changeRecipient(context, place, r.id, "status = 'signed', signature = $4, signed_at = $5, fills = $6", [
          JSON.stringify({ kind: input.signature.kind, value: input.signature.value.trim() }),
          new Date(context.now()),
          fills === null ? null : JSON.stringify(fills),
        ]);
        await addEvent(context, place, doc.id, { contactId: r.contact_id, action: r.role === 'approver' ? 'approved' : 'signed', device: deviceOf(context), seen: doc.shown_sha256, address: addressOf(context) });
        documentEvent(context, 'signed', doc, { contactId: r.contact_id });
      } else if (!(doc.payment === 'on-sign' && input.card !== undefined && !(await paidFor(db, place, doc)))) {
        return kept(context, await resultOf(context, place, r, doc, null));
      }
      let payment: SignResult['payment'] = null;
      if (doc.payment === 'on-sign' && input.card !== undefined && !(await paidFor(db, place, doc))) {
        current = await withInvoice(context, deps, place, current, r.contact_id, 'sent');
        payment = await payInvoice(context, deps, place, current, input.card);
        await addEvent(context, place, doc.id, { contactId: r.contact_id, action: payment.paid ? 'paid' : 'payment-declined', device: deviceOf(context) });
      }
      const recipients = await recipientsOf(db, place, doc.id);
      if (allSigned(recipients) && doc.payment === 'on-sign' && !(await paidFor(db, place, current))) {
        if (current.status !== 'awaiting-payment') current = await changeDocument(context, place, doc.id, "status = 'awaiting-payment'", []);
      } else {
        context.activity.event({ type: DOCUMENT_DUE, schemaVersion: 1, recordKind: 'document', recordId: doc.id, data: { documentId: doc.id } });
      }
      const fresh = await one<RecipientRow>(db, 'SELECT * FROM payments.document_recipients WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, r.id]);
      return resultOf(context, place, fresh ?? r, current, payment);
    },
  });

  const decline = payTool({
    name: 'payments.documents.decline',
    title: 'Decline a document',
    description: 'The recipient on their own link declines the document with their reason: it is declined, nobody after them is asked to sign, and its history keeps the reason with the time and device.',
    input: z.object({ token: z.string().min(1), reason: z.string().trim().min(1).max(2000) }),
    output: SignResult,
    bearer: SIGNING_LINKS,
    tables: ['payments.documents', 'payments.document_recipients', 'payments.document_events'],
    actionClass: 'irreversible',
    undo: { none: 'A decline stands; send a new document instead.' },
    action: 'create',
    principals: ['visitor'],
    visitor: { token: (input) => ({ kind: SIGNER_KIND, value: input.token }) },
    examples: [{ token: 'signer-token', reason: 'The dates are wrong.' }],
    async handler(input, context) {
      const place = placeOf(context);
      const { r, doc } = await byToken(context, place, input.token);
      if (r.role === 'viewer') throw invalid('token', 'You were sent this document to read; there is nothing for you to decline.');
      if (r.status === 'signed' || r.status === 'declined') throw invalid('token', `You ${r.status} this document already.`);
      const why = closed(doc, context.now());
      if (why !== null) throw invalid('token', why);
      if (doc.status === 'completed') throw invalid('token', 'This document is completed already.');
      await changeRecipient(context, place, r.id, "status = 'declined', decline_reason = $4", [input.reason]);
      const changed = await changeDocument(context, place, doc.id, "status = 'declined'", []);
      await addEvent(context, place, doc.id, { contactId: r.contact_id, action: 'declined', device: deviceOf(context), seen: doc.shown_sha256, address: addressOf(context) });
      documentEvent(context, 'declined', doc, { contactId: r.contact_id }, { reason: input.reason });
      const fresh = await one<RecipientRow>(dbOf(context), 'SELECT * FROM payments.document_recipients WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, r.id]);
      return resultOf(context, place, fresh ?? r, changed, null);
    },
  });

  const pdf = payTool({
    name: 'payments.documents.pdf',
    title: "Read a document's PDF",
    description: "A document's PDF and its SHA-256: the signed one once completed (its bytes frozen when the last signer finished), else the one made for its recipients to sign.",
    input: z.object({ id: Id }),
    output: z.object({ pdfBase64: z.string(), sha256: z.string(), signed: z.boolean() }),
    tables: [],
    actionClass: 'read',
    action: 'view',
    examples: [{ id: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      await visibleDocument(context, place, input.id);
      const row = await one<{ status: string; shown_pdf: Buffer | null; signed_pdf: Buffer | null }>(
        db,
        'SELECT status, shown_pdf, signed_pdf FROM payments.documents WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL',
        [place.subAccountId, place.accountId, input.id],
      );
      if (!row) throw notFound();
      const bytes = row.status === 'completed' && row.signed_pdf ? row.signed_pdf : row.shown_pdf;
      if (!bytes) throw notFound();
      return { pdfBase64: bytes.toString('base64'), sha256: sha256(bytes), signed: row.status === 'completed' && row.signed_pdf !== null };
    },
  });

  const advance = payTool({
    name: ADVANCE_TOOL,
    title: 'Take a document on',
    description:
      "The platform's own job, after a signature or once a document's invoice is paid in full however it was paid: sends their links to the recipients whose turn came, and once everyone signed (and paid, where the document asks for it) renders the signed PDF with each signature, freezes its bytes and their SHA-256, emails every recipient their link to it, and makes and sends the invoice of a document that invoices after signing.",
    input: EventJobInput,
    output: z.object({ outcome: z.enum(['sent', 'completed', 'waiting']) }),
    tables: ['payments.documents', 'payments.document_recipients', 'payments.document_events', 'payments.invoices', 'messages', 'message_dispatches'],
    actionClass: 'irreversible',
    action: 'send',
    principals: ['system'],
    onEvents: [DOCUMENT_DUE, INVOICE_PAID],
    platformCalls: [SEND_MESSAGE, BUILDER_PDF, BRAND_THEME],
    examples: [{ eventId: EXAMPLE_ID, type: DOCUMENT_DUE, recordKind: 'document', recordId: EXAMPLE_ID }],
    async handler(input, context) {
      const place = placeOf(context);
      const db = dbOf(context);
      if (input.recordId === null || (input.recordKind !== 'document' && input.recordKind !== 'invoice')) return kept(context, { outcome: 'waiting' as const });
      const documentId = input.recordKind === 'document' ? input.recordId : (await documentOfInvoice(db, place, input.recordId));
      if (documentId === null) return kept(context, { outcome: 'waiting' as const });
      const doc = await lockUnder(context, place, 'document', documentId, () => documentOf(db, place, documentId, true));
      if (!doc || doc.status === 'completed' || doc.status === 'withdrawn' || doc.status === 'declined') return kept(context, { outcome: 'waiting' as const });
      const recipients = await recipientsOf(db, place, doc.id);
      if (!allSigned(recipients)) {
        const due = inTurn(recipients).filter((r) => r.status === 'waiting');
        if (due.length === 0) return kept(context, { outcome: 'waiting' as const });
        const channels = await channelsOf(db, place, doc.id);
        for (const r of due) await sendLink(context, deps, place, doc, r, channels, { kind: 'turn' });
        return { outcome: 'sent' as const };
      }
      if (doc.payment === 'on-sign' && !(await paidFor(db, place, doc))) return kept(context, { outcome: 'waiting' as const });
      if (doc.sender_role !== null && doc.sender_signed_at === null) return kept(context, { outcome: 'waiting' as const });
      await finish(context, deps, place, doc, recipients);
      return { outcome: 'completed' as const };
    },
  });

  return [templateCreate, templateUpdate, templateDelete, templateDuplicate, templateGet, templateVersions, templateList, templatePreview, create, send, withdraw, remind, reminders, countersign, clone, get, list, open, sign, decline, pdf, advance];
}

const nameOf = (contact: { name: string }) => contact.name || 'This Contact';

async function mayCreate(context: ToolContext, place: Place): Promise<boolean> {
  return mayDo(context, place, 'payments', 'create');
}

async function recordsFor(context: ToolContext, place: Place, contactId: string | undefined, recordId: string | undefined): Promise<Record<string, string>> {
  const records: Record<string, string> = {};
  if (contactId !== undefined) records['contact'] = contactId;
  if (recordId !== undefined) {
    const found = (await findRecords(dbOf(context), place, [recordId])).get(recordId);
    if (!found || (found.kind !== 'opportunity' && found.kind !== 'company') || !canSee(context, found)) throw invalid('recordId', 'That is not an Opportunity or a Company you can see.');
    records[found.kind] = recordId;
  }
  return records;
}

async function pricedFor(context: ToolContext, deps: Deps, place: Place, items: readonly z.output<typeof LineInput>[], contactId: string | null): Promise<Priced | null> {
  if (items.length === 0) return null;
  const db = dbOf(context);
  return priceLines(db, place, items, contactId === null ? NO_BUYER : await buyerOf(context, place, contactId), await taxBook(db, place, { deps }), 'items');
}

function pricedTotals(priced: Priced) {
  const m = (amountMicros: number) => ({ amountMicros, currency: priced.currency });
  const taxes = new Map<number, number>();
  for (const line of priced.lines) if (line.taxMicros !== 0) taxes.set(line.taxRateBps, (taxes.get(line.taxRateBps) ?? 0) + line.taxMicros);
  const discount = (priced as { discount?: number }).discount ?? 0;
  return {
    lines: priced.lines.map((l) => ({ name: l.description, quantity: l.quantity, unitPrice: m(l.unitMicros), amount: m(discount > 0 ? l.unitMicros * l.quantity : l.totalMicros) })),
    subtotal: m(priced.subtotal + discount),
    discount: m(discount),
    taxes: [...taxes].sort(([a], [b]) => a - b).map(([bps, amount]) => ({ name: 'Tax', rate: bps / 100, amount: m(amount) })),
    total: m(priced.total),
  };
}

function pricedOut(priced: Priced) {
  const { lines, subtotal, discount, taxes, total } = pricedTotals(priced);
  return { lines, totals: { subtotal, discountTotal: discount, taxes, total } };
}

function printData(priced: Priced | null): Record<string, unknown> {
  if (priced === null) return {};
  const { lines, subtotal, discount, taxes, total } = pricedTotals(priced);
  return { lines, totals: { subtotal, ...(discount.amountMicros > 0 ? { discount } : {}), taxes, total } };
}

function legacySigners(body: unknown): string[] {
  const names: string[] = [];
  const walk = (value: unknown) => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === 'object') {
      const o = value as Record<string, unknown>;
      if ((o['type'] === 'signature' || o['type'] === 'initials' || o['type'] === 'signed-date') && o['props'] !== null && typeof o['props'] === 'object') {
        const signer = (o['props'] as Record<string, unknown>)['signer'];
        if (typeof signer === 'string' && signer.trim() !== '' && !names.includes(signer.trim())) names.push(signer.trim());
      }
      Object.values(o).forEach(walk);
    }
  };
  walk(body);
  return names;
}

export function rolesOf(body: unknown): string[] {
  const roles: string[] = [];
  for (const name of [...fillablesIn(body).map((f) => f.role), ...legacySigners(body)]) if (!roles.includes(name)) roles.push(name);
  return roles;
}

async function shownBody(db: ClientBase, place: Place, doc: Pick<DocumentRow, 'template_id' | 'template_version'>): Promise<unknown> {
  const found = await one<{ body: unknown }>(db, 'SELECT body FROM payments.document_template_versions WHERE sub_account_id = $1 AND account_id = $2 AND template_id = $3 AND template_version = $4', [
    place.subAccountId,
    place.accountId,
    doc.template_id,
    doc.template_version,
  ]);
  return found?.body ?? null;
}

function signaturesOf(body: unknown, recipients: readonly RecipientRow[], doc?: DocumentRow): Record<string, { text?: string; image?: string; at?: string }> {
  const names = legacySigners(body);
  const signed = recipients.filter((r) => signs(r) && r.signature !== null);
  const out: Record<string, { text?: string; image?: string; at?: string }> = {};
  signed.forEach((r, i) => {
    const s = r.signature;
    if (!s) return;
    const entry = { ...(s.kind === 'drawn' ? { image: s.value } : { text: s.value }), ...(r.signed_at ? { at: r.signed_at.toISOString() } : {}) };
    out[r.contact_id] = entry;
    const name = r.field_role ?? names[i];
    if (name !== undefined) out[name] = entry;
  });
  const s = doc?.sender_signature;
  if (doc?.sender_role && s) out[doc.sender_role] = { ...(s.kind === 'drawn' ? { image: s.value } : { text: s.value }), ...(doc.sender_signed_at ? { at: doc.sender_signed_at.toISOString() } : {}) };
  return out;
}

function fillsOf(recipients: readonly RecipientRow[], doc?: DocumentRow): Record<string, FilledIn> {
  const out: Record<string, FilledIn> = {};
  for (const r of recipients) if (r.status === 'signed' && r.fills) Object.assign(out, r.fills);
  if (doc?.sender_fills) Object.assign(out, doc.sender_fills);
  return out;
}

const initialsOf = (name: string) =>
  name
    .split(/\s+/)
    .filter((w) => w !== '')
    .map((w) => [...w][0]?.toUpperCase() ?? '')
    .join('')
    .slice(0, 6);

function shownContent(body: unknown, values: Record<string, string> | null): unknown {
  const parts = typeof body === 'object' && body !== null && Array.isArray((body as { body?: unknown }).body) ? ((body as { body: unknown[] }).body) : [];
  const prose = parts.find((c): c is { type: 'prose'; props: { doc: unknown } } => typeof c === 'object' && c !== null && (c as { type?: unknown }).type === 'prose');
  if (!prose) return null;
  return mapProseText(prose.props.doc, (text) => fillMergeFields(text, (field) => values?.[field.trim().toLowerCase()]));
}

function assignRoles(roles: readonly string[], recipients: readonly { contactId: string; role: string; order?: number | undefined; as?: string | undefined }[]): Map<string, string> {
  const out = new Map<string, string>();
  const taken = new Set<string>();
  recipients.forEach((r, i) => {
    if (r.as === undefined) return;
    if (r.role === 'viewer') throw invalid(`recipients.${i}.as`, 'A viewer reads the document and fills in nothing, so they take no role.');
    if (!roles.includes(r.as)) throw invalid(`recipients.${i}.as`, roles.length === 0 ? 'This template has no fields to fill, so there is no role to take.' : `This template has no role "${r.as}". Its roles are: ${roles.join(', ')}.`);
    if (taken.has(r.as)) throw invalid(`recipients.${i}.as`, `Another recipient fills "${r.as}" already; each role is one recipient's.`);
    taken.add(r.as);
    out.set(r.contactId, r.as);
  });
  const left = roles.filter((role) => !taken.has(role));
  const rest = recipients
    .map((r, i) => ({ r, i }))
    .filter(({ r }) => r.role !== 'viewer' && r.as === undefined)
    .sort((a, b) => (a.r.order ?? -1) - (b.r.order ?? -1) || a.i - b.i);
  rest.forEach(({ r }, i) => {
    const role = left[i];
    if (role !== undefined) out.set(r.contactId, role);
  });
  return out;
}

const INITIALS_MAX = 10;

const PNG = /^data:image\/png;base64,[A-Za-z0-9+/=]+$/;

function fillsFor(
  mine: readonly Fillable[],
  input: { signature: { kind: 'drawn' | 'typed'; value: string }; initials?: { kind: 'drawn' | 'typed'; value: string } | undefined; values: Record<string, string | boolean> },
  at: string,
): Record<string, FilledIn> | null {
  const byId = new Map(mine.map((f) => [f.id, f]));
  const given = (id: string): string | boolean | undefined => (Object.hasOwn(input.values, id) ? input.values[id] : undefined);
  for (const id of Object.keys(input.values)) {
    const f = byId.get(id);
    if (!f || (f.kind !== 'text' && f.kind !== 'checkbox' && f.kind !== 'dropdown')) throw invalid(`values.${id}`, 'This is not one of your fields to fill in.');
  }
  if (mine.length === 0) return null;
  const mark = (given: { kind: 'drawn' | 'typed'; value: string }, path: string): FilledIn => {
    if (given.kind === 'drawn') {
      if (!PNG.test(given.value)) throw invalid(`${path}.value`, 'A drawn mark is a PNG image (a data:image/png;base64 URL).');
      return { image: given.value, at };
    }
    return { text: given.value.trim().slice(0, 200), at };
  };
  const out: Record<string, FilledIn> = {};
  for (const f of mine) {
    const label = f.label.trim() || f.kind;
    switch (f.kind) {
      case 'signature':
        out[f.id] = mark(input.signature, 'signature');
        break;
      case 'initials': {
        const typed = input.signature.kind === 'typed' ? initialsOf(input.signature.value) : '';
        const given = input.initials ?? (typed === '' ? undefined : { kind: 'typed' as const, value: typed });
        if (given === undefined) throw invalid('initials', 'This document asks for your initials: type or draw them.');
        if (given.kind === 'typed' && [...given.value.trim()].length > INITIALS_MAX) throw invalid('initials.value', `Initials are at most ${INITIALS_MAX} characters ("AL" for Ada Lovelace): type your initials, not your name.`);
        out[f.id] = mark(given, 'initials');
        break;
      }
      case 'date':
        out[f.id] = { at };
        break;
      case 'text': {
        const value = given(f.id);
        if (value !== undefined && typeof value !== 'string') throw invalid(`values.${f.id}`, `"${label}" takes words.`);
        const text = (value ?? '').trim();
        if (text === '' && f.required) throw invalid(`values.${f.id}`, `Fill in "${label}": it is required.`);
        if (text !== '') out[f.id] = { text, at };
        break;
      }
      case 'checkbox': {
        const value = given(f.id);
        if (value !== undefined && typeof value !== 'boolean') throw invalid(`values.${f.id}`, `"${label}" is ticked (true) or not (false).`);
        if (value !== true && f.required) throw invalid(`values.${f.id}`, `Tick "${label}": it is required.`);
        out[f.id] = { checked: value === true, at };
        break;
      }
      case 'dropdown': {
        const value = given(f.id);
        if (value !== undefined && (typeof value !== 'string' || (value !== '' && !f.options.includes(value)))) throw invalid(`values.${f.id}`, `Pick one of the options for "${label}": ${f.options.join(', ')}.`);
        if ((value ?? '') === '' && f.required) throw invalid(`values.${f.id}`, `Pick an option for "${label}": it is required.`);
        if (typeof value === 'string' && value !== '') out[f.id] = { text: value, at };
        break;
      }
    }
  }
  return out;
}

const PAGE_IMAGE_BYTES = 2 * 1024 * 1024;
const PAGE_IMAGES_BYTES = 8 * 1024 * 1024;

async function inlineImages(deps: Deps, content: unknown): Promise<unknown> {
  let total = 0;
  const walk = async (node: unknown): Promise<unknown> => {
    if (node === null || typeof node !== 'object') return node;
    const n = node as { type?: unknown; attrs?: Record<string, unknown>; content?: unknown[] };
    if (n.type === 'image') {
      const src = typeof n.attrs?.['src'] === 'string' ? n.attrs['src'] : '';
      if (total >= PAGE_IMAGES_BYTES) return null;
      if (/^data:image\/(png|jpeg|gif|webp);base64,/i.test(src) && src.length <= PAGE_IMAGE_BYTES * 1.4) {
        total += src.length;
        return n;
      }
      const response = deps.media && /^https:\/\//i.test(src) ? await deps.media(src) : null;
      const type = (response?.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
      if (!response || response.status !== 200 || !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(type)) return null;
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > PAGE_IMAGE_BYTES || total + bytes.length > PAGE_IMAGES_BYTES) return null;
      total += bytes.length;
      return { ...n, attrs: { ...n.attrs, src: `data:${type};base64,${bytes.toString('base64')}` } };
    }
    if (!Array.isArray(n.content)) return n;
    const kids: unknown[] = [];
    for (const k of n.content) {
      const out = await walk(k);
      if (out !== null) kids.push(out);
    }
    return { ...n, content: kids };
  };
  return walk(content);
}

function deviceFor(device: string): string {
  if (device.length <= 400) return device;
  const tail = /(;\s*[^;()/]{1,160})?;\s*address [0-9a-f]{6,64}$/i.exec(device)?.[0] ?? '';
  return `${device.slice(0, 400 - tail.length)}${tail}`;
}

async function certificateOf(db: ClientBase, place: Place, doc: DocumentRow, recipients: readonly RecipientRow[], completedAt: Date) {
  const people = new Map<string, { name: string; email: string }>();
  for (const r of recipients) {
    if (r.shown_name !== null) {
      people.set(r.contact_id, { name: r.shown_name.slice(0, 200), email: (r.shown_email ?? '').slice(0, 320) });
      continue;
    }
    const c = await contactInfo(db, place, r.contact_id);
    people.set(r.contact_id, { name: (c?.name ?? '').slice(0, 200), email: (c?.email ?? '').slice(0, 320) });
  }
  const events = await rows<{ contact_id: string | null; action: string; at: Date; device: string | null; address: string | null }>(
    db,
    "SELECT * FROM ((SELECT contact_id, action, at, device, address, id FROM payments.document_events WHERE sub_account_id = $1 AND account_id = $2 AND document_id = $3 AND action NOT LIKE 'channel:%' ORDER BY at, id LIMIT 1000) UNION (SELECT contact_id, action, at, device, address, id FROM payments.document_events WHERE sub_account_id = $1 AND account_id = $2 AND document_id = $3 AND action NOT LIKE 'channel:%' ORDER BY at DESC, id DESC LIMIT 998)) e ORDER BY at, id",
    [place.subAccountId, place.accountId, doc.id],
  );
  const sig = doc.sender_signature;
  const handle = sig?.name !== undefined && sig.name.toLowerCase() === sig.email?.split('@')[0]?.toLowerCase();
  const person = (sig?.name !== undefined && !handle ? sig.name : sig?.kind === 'typed' ? sig.value : '').trim();
  const signedFor = doc.sender_role === null ? '' : (await businessName(db, place)) || 'the business';
  const business = (signedFor === '' ? 'The business' : person === '' ? `Signed for ${signedFor}` : `Signed for ${signedFor} by ${person}`).slice(0, 200);
  return {
    title: doc.title,
    documentId: doc.id,
    shownSha256: doc.shown_sha256,
    completedAt: completedAt.toISOString(),
    recipients: [
      ...recipients.map((r) => ({ name: people.get(r.contact_id)?.name ?? '', email: people.get(r.contact_id)?.email ?? '', role: r.role, ...(r.field_role === null ? {} : { as: r.field_role }) })),
      ...(doc.sender_role === null ? [] : [{ name: business, email: doc.sender_signature?.email ?? '', role: 'signer', as: doc.sender_role, ...(person === '' ? {} : { person: person.slice(0, 200) }), business: signedFor.slice(0, 200) }]),
    ],
    events: [
      ...events.map((e) => ({
        at: e.at.toISOString(),
        who: e.contact_id === null ? (e.action === 'countersigned' ? business : 'The business') : (people.get(e.contact_id)?.name ?? ''),
        action: e.action,
        ...(e.device === null ? {} : { device: deviceFor(e.device) }),
        ...(e.address === null ? {} : { address: e.address }),
      })),
      { at: completedAt.toISOString(), who: 'The business', action: 'completed' },
    ],
  };
}

function documentEvent(context: ToolContext, kind: 'viewed' | 'signed' | 'declined' | 'completed', doc: DocumentRow, who: { contactId: string } | { contactIds: string[] }, extra: Record<string, string> = {}): void {
  context.activity.event({
    type: `payments.document.${kind}`,
    schemaVersion: 1,
    recordKind: 'document',
    recordId: doc.id,
    data: { documentId: doc.id, templateId: doc.template_id, title: doc.title, ...who, ...extra },
  });
}

async function finish(context: ToolContext, deps: Deps, place: Place, doc: DocumentRow, recipients: readonly RecipientRow[]): Promise<void> {
  const db = dbOf(context);
  const firstSigner = recipients.find(signs)?.contact_id;
  const lines = doc.shown_lines ?? (await pricedFor(context, deps, place, doc.items, firstSigner ?? null));
  const data = {
    ...printData(lines),
    signatures: signaturesOf(await shownBody(db, place, doc), recipients, doc),
    fields: fillsOf(recipients, doc),
    certificate: await certificateOf(db, place, doc, recipients, new Date(context.now())),
  };
  const out =
    doc.shown_values === null
      ? await render(context, doc.project_id, doc.project_version, await recordsFor(context, place, firstSigner, doc.record_id ?? undefined), data, undefined, doc.title)
      : await render(context, doc.project_id, doc.project_version, {}, data, doc.shown_values, doc.title);
  const bytes = Buffer.from(out.pdfBase64, 'base64');
  let completed = await changeDocument(context, place, doc.id, "status = 'completed', signed_pdf = $4, sha256 = $5, completed_at = $6", [bytes, sha256(bytes), new Date(context.now())]);
  await addEvent(context, place, doc.id, { contactId: null, action: 'completed', seen: sha256(bytes) });
  await cancelEvents(db, reminderKey(doc.id));
  documentEvent(context, 'completed', doc, { contactIds: recipients.map((r) => r.contact_id) });
  const links = await pageLinks(deps, place);
  const look = recipients.some((r) => r.token !== null) ? await documentLook(context, await businessName(db, place)) : null;
  for (const r of recipients) {
    if (r.token === null || look === null) continue;
    const built = await completedMessage(look, { title: doc.title, url: links.document(r.token), completedOn: new Date(context.now()) });
    await sendToContact(context, {
      contactId: r.contact_id,
      channel: 'email',
      to: null,
      subject: built.subject,
      body: built.sms,
      email: built.email,
      ...(built.action === null ? {} : { action: built.action }),
      key: `document-signed-${doc.id}-${r.contact_id}`,
    });
  }
  if (doc.payment === 'invoice-after' && doc.items.length > 0 && doc.invoice_id === null) {
    const last = [...recipients].filter(signs).sort((a, b) => (a.signed_at?.getTime() ?? 0) - (b.signed_at?.getTime() ?? 0)).at(-1);
    if (last) {
      completed = await withInvoice(context, deps, place, completed, last.contact_id, 'draft');
      const invoice = completed.invoice_id === null ? null : await invoiceRow(db, place, completed.invoice_id);
      const contact = await contactInfo(db, place, last.contact_id);
      if (invoice && contact) {
        await sendInvoice(context, place, links, { row: invoice, name: contact.name, email: contact.email, phone: contact.phone, takes: (await salesAccount(db, place))?.id ?? null }, ['email']);
      }
    }
  }
}

async function paidFor(db: ClientBase, place: Place, doc: DocumentRow): Promise<boolean> {
  if (doc.invoice_id === null) return false;
  const invoice = await invoiceRow(db, place, doc.invoice_id);
  return invoice !== null && invoice.state !== 'void' && num(invoice.paid_micros) >= num(invoice.total_micros);
}

async function withInvoice(context: ToolContext, deps: Deps, place: Place, doc: DocumentRow, contactId: string, state: 'draft' | 'sent'): Promise<DocumentRow> {
  if (doc.invoice_id !== null) return doc;
  const db = dbOf(context);
  const settings = await settingsOf(db, place);
  const account = await salesAccount(db, place);
  const priced = doc.shown_lines ?? (await priceLines(db, place, doc.items, await buyerOf(context, place, contactId), await taxBook(db, place, { settings, deps, paymentAccountId: account?.id ?? null }), 'items'));
  const issuedOn = today(context);
  const invoice = await insertInvoice(context, place, {
    contactId,
    priced,
    issuedOn,
    dueOn: issuedOn,
    allowPartial: false,
    methods: settings.methods.invoices.filter((m) => methodsOf(deps, account).includes(m)),
    account,
    kind: 'invoice',
    state,
  });
  return changeDocument(context, place, doc.id, 'invoice_id = $4', [invoice.id]);
}

async function payInvoice(context: ToolContext, deps: Deps, place: Place, doc: DocumentRow, card: string): Promise<{ paid: boolean; reason: string | null; payment: z.output<typeof Payment> | null }> {
  const db = dbOf(context);
  const invoice = doc.invoice_id === null ? null : await invoiceRow(db, place, doc.invoice_id, { lock: true });
  if (!invoice) return { paid: false, reason: 'This document has no invoice to pay.', payment: null };
  try {
    const payment = paymentOut(await payInvoiceRow(context, deps, place, invoice, { method: 'card', card }));
    return { paid: payment.status === 'succeeded', reason: null, payment };
  } catch (error) {
    if (error instanceof ToolError && error.body.code === 'invalid_input') return { paid: false, reason: error.body.message, payment: null };
    throw error;
  }
}
