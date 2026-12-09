// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Buffer } from 'node:buffer';
import { SEND_LIMIT_CHECK, WEBHOOK_CHANNEL, enqueueSend, holdOutsideSendLimit } from '@mados/engine';
import { EXAMPLE_ID, Id, PRINCIPALS, actingUser, addRecordFile, contactDisplayName, contactPhoneCountry, customValuesFor, dbOf, findRecords, forbidden, holdRecords, invalid, kept, notFound, one, placeOf, recordTool, requireStaff, rows, type Place } from '@mados/record-core';
import { hiddenAddresses, hidesAny, isWalletStop, normaliseEmail, reportedState, STILL_DUE_TOOLS, stillDueStop, type StillDue, SystemEmailInput, systemEmailAllowed, textCharge, textCountryOf, textItem, textSegments, UNPRICED, walletNotSent, walletRefused, walletStop, withFooter, withoutAddresses, isEmailShaped } from '@mados/shared';
import { isE164 } from '@mados/shared/phone';
import { NeedsPerson, ToolError, maskAppLinks, notByAPerson, platformField, recordUsage, setupProblem, uuidv7, type AnyTool, type HeldReservation, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { ADDRESSES, EMAIL_RETRY, PERSONALIZE, libraryFile, type LibraryFile, MAY_OPT_OUT, PHONE_LOOKUP, SMS_ESTIMATE, callTool, callsOnly, consentApply, consentFor, consentRead, contactOf, contactsWith, destinationFor, isOwnAddress, lookUpPhone, personalized, reachOf, smsVerdict, textingNumber, usersOwn, UsersOwnAddress, type ContactInfo } from '../calls.ts';
import type { Deps } from '../deps.ts';
import { fillTemplate, mergeFieldsOf, render, renderHtml } from '../merge.ts';
import { ATTACHMENT, CHANNEL_ACCOUNT, CONVERSATION, DRAFT, MESSAGE, TYPING, changeObject, loadObject, logObject, updateObject, type Row, str } from '../objects.ts';
import { COMMENTS_IN_THREAD, FAILED_FEE_EXEMPT, FAILED_TEXT, WHATSAPP_MARKETING_OFF, carrierBlockCode, carrierBlocked, SENT_AS_LINK, deliveryError, mmsAsLink, rulesOf, whatsAppForms } from '../catalogue.ts';
import { mediaProblem } from '../providers.ts';
import { placeWithin, textVolume } from '../volume.ts';
import { onceInBulk } from './bulk.ts';
import { BULK_SENDING, SEND_WINDOWS, SETTINGS_GET, sendHoursOf, whenSaid } from '../send-hours.ts';
import { Attachment, ChannelKind, Instant, Message, Money, PageInput, Purpose, SenderAuthenticationShape, type MessageOut, type MessageStatus, type NotSentTo } from '../schemas.ts';
import {
  MODULE,
  authorOf,
  conversationFor,
  forgetSendText,
  insertMessage,
  liveConversationOf,
  messageOut,
  messageSightSql,
  messageRow,
  messagesOut,
  newestHolder,
  seesContact,
  sendTextOf,
  setStatus,
  takeMessage,
  visibleConversation,
  visibleMessage,
  conversationUnderContact,
  holdContactToSend,
} from '../store.ts';
import { answersTickets, openTicketOf, ticketAnswered, ticketOnInbound } from '../tickets.ts';
import { APP_CHANNEL_PREFIX, channelAccountRow, reportsFor } from './channels.ts';

interface Emailed {
  status: string;
  statusDetail: string | null;
  blockReason?: string | null;
  replyTo: string | null;
  providerId: string | null;
  from: string;
  mailboxId?: string | null;
  notSentTo?: NotSentTo[];
}

function copiesWent(cc: readonly string[] | undefined, bcc: readonly string[] | undefined, notSentTo: readonly NotSentTo[]): { cc?: string[]; bcc?: string[] } {
  const left = (role: NotSentTo['role'], address: string) => notSentTo.some((n) => n.role === role && n.address === (normaliseEmail(address) ?? address));
  return { ...(cc === undefined ? {} : { cc: cc.filter((a) => !left('cc', a)) }), ...(bcc === undefined ? {} : { bcc: bcc.filter((a) => !left('bcc', a)) }) };
}

interface Going {
  status: 'queued' | 'scheduled' | 'blocked';
  detail: string | null;
  reason: string | null;
  body: string;
  dueAt: string | undefined;
  deferred: boolean;
  textCap: number | null;
}

export const DEFAULT_PURPOSE = 'informational:conversation';
const CAP_RETRY_SECONDS = 15 * 60;
const SEND_PRINCIPALS = [...PRINCIPALS, 'workflow-ai-step', 'live-ai-agent'] as const;
const PHONE_CHANNELS = new Set(['sms', 'mms', 'whatsapp', 'call']);
export const BSUID = /^[A-Z]{2}\.\d{5,40}$/;
const WORKFLOW_PRINCIPALS: ReadonlySet<string> = new Set(['workflow', 'workflow-ai-step']);
const NETWORKS: Readonly<Record<string, string>> = { whatsapp: 'WhatsApp', facebook: 'Messenger', instagram: 'Instagram', telegram: 'Telegram', tiktok: 'TikTok', 'live-chat': 'live chat' };
const HOUR = 3_600_000;
const MASKED = '\u2022\u2022\u2022\u2022';
const SCHEDULED_DUE = 'conversations.scheduled.due';

function estimate(guidePrice: Deps['guidePrice'], channel: string | undefined, body = '', attachments = 0, to?: string): { amountMicros: number; currency: string; description: string } {
  const text = walletItem(channel ?? 'sms', body, attachments, to !== undefined && isE164(to) ? to : undefined);
  if (text) {
    const description = text.item.startsWith('mms.out') ? 'One MMS, before carrier fees' : text.units === 1 ? 'One SMS segment, before carrier fees' : `${text.units} SMS segments, before carrier fees`;
    if (!hasPrice(guidePrice, text.item)) return { amountMicros: 0, currency: 'USD', description: 'A text to a country with no price here yet, which is not sent' };
    return { amountMicros: guidePrice(text.item, text.units), currency: 'USD', description };
  }
  if (channel === 'email') return { amountMicros: 100, currency: 'USD', description: 'One email' };
  if (channel === 'whatsapp') return { amountMicros: 0, currency: 'USD', description: "One WhatsApp message, which Meta bills to the business's own WhatsApp account" };
  return { amountMicros: 0, currency: 'USD', description: `One ${channel} message` };
}

export function walletItem(channel: string | undefined, body = '', attachments = 0, to?: string, sentBody?: string, from?: string | null): { item: string; units: number } | null {
  if (channel !== 'sms' && channel !== 'mms') return null;
  if (attachments > 0 && to !== undefined && mmsAsLink(to)) {
    return textCharge(sentBody ?? [body.trim(), ...Array.from({ length: attachments }, () => 'x'.repeat(LINK_CHARS))].filter((part) => part !== '').join('\n'), to, from);
  }
  if (attachments > 0) return { item: textItem(to, 'mms.out'), units: 1 };
  return textCharge(body, to, from);
}

const LINK_CHARS = 260;

export const TEXTING_HELD = 'texting-held';

export function heldAtSend(channel: string | undefined, body = '', attachments = 0, to?: string, from?: string | null): { item: string; units: number } | null {
  return attachments > 0 || to === undefined ? null : walletItem(channel, body, 0, to, undefined, from);
}

const ASKS_REPLY: ReadonlySet<string> = new Set(['informational:consent-confirmation']);
const asksReply = (purpose: string | null | undefined): boolean => purpose !== null && purpose !== undefined && ASKS_REPLY.has(purpose);

async function automaticSender(context: ToolContext, db: ClientBase, place: Place, used: Row, contactId: string, to: string, replies: boolean): Promise<Row | null> {
  if (str(used['channel']) !== 'sms') return null;
  const verdict = await smsVerdict(context, { body: '', contactId, channelAccountId: used.id, to, ...(replies ? { replies } : {}) });
  if (verdict.stop === null && !(replies && verdict.refuse !== null)) return null;
  const from = await textingNumber(context, contactId, to, replies);
  if (from === null || from === used.id) return null;
  return (await one<Row>(db, "SELECT * FROM channel_accounts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL AND status <> 'disconnected'", [place.subAccountId, place.accountId, from])) ?? null;
}

function hasPrice(guidePrice: Deps['guidePrice'], item: string): boolean {
  try {
    guidePrice(item, 1);
    return true;
  } catch {
    return false;
  }
}

export function receivedItem(guidePrice: Deps['guidePrice'], base: 'sms.in' | 'mms.in', number: string | null): string {
  const country = number === null ? null : textCountryOf(number);
  if (country === null || country === 'US') return base;
  const line = `${base}.${country.toLowerCase()}`;
  return hasPrice(guidePrice, line) ? line : base;
}

function nameOf(contact: ContactInfo): string {
  return contactDisplayName(contact) || 'This Contact';
}

async function lastInbound(db: ClientBase, place: Place, conversationId: string, channelAccountId: string): Promise<Row | null> {
  return (
    (await one<Row>(
      db,
      `SELECT * FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND conversation_id = $3 AND channel_account_id = $4 AND direction = 'inbound' AND deleted_at IS NULL
       ORDER BY at DESC, id DESC LIMIT 1`,
      [place.subAccountId, place.accountId, conversationId, channelAccountId],
    )) ?? null
  );
}

async function lastTexted(db: ClientBase, place: Place, conversationId: string, lastUsed: string | null): Promise<string | null> {
  const found = await one<{ channel_account_id: string }>(
    db,
    `SELECT channel_account_id FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND conversation_id = $3 AND channel IN ('sms', 'mms')
        AND direction = 'inbound' AND deleted_at IS NULL AND channel_account_id IS NOT NULL ORDER BY at DESC, id DESC LIMIT 1`,
    [place.subAccountId, place.accountId, conversationId],
  );
  return found?.channel_account_id ?? lastUsed;
}

async function wroteFrom(context: ToolContext, db: ClientBase, place: Place, contact: ContactInfo, channel: string, conversation: Row | null): Promise<string | null> {
  if (conversation === null) return null;
  const channels = channel === 'email' ? ['email'] : channel === 'whatsapp' ? ['whatsapp'] : ['sms', 'mms'];
  const params: unknown[] = [place.subAccountId, place.accountId, conversation.id, channels];
  const sight = await messageSightSql(context, place, params);
  const found = await one<{ from_address: string }>(
    db,
    `SELECT m.from_address FROM messages m WHERE m.sub_account_id = $1 AND m.account_id = $2 AND m.conversation_id = $3 AND m.channel = ANY ($4::text[])
       AND m.direction = 'inbound' AND m.kind = 'message' AND m.deleted_at IS NULL AND m.from_address IS NOT NULL AND ${sight} ORDER BY m.at DESC, m.id DESC LIMIT 1`,
    params,
  );
  const from = found?.from_address ?? null;
  if (from === null || !isOwnAddress(contact, from)) return null;
  return channel === 'email' || isE164(from) ? from : null;
}

async function destinationOf(context: ToolContext, db: ClientBase, place: Place, contact: ContactInfo, channel: string, account: Row | null, conversation: Row | null): Promise<string | null> {
  if (PHONE_CHANNELS.has(channel)) return (await wroteFrom(context, db, place, contact, channel, conversation)) ?? contact.phone;
  if (channel === 'email') return (await wroteFrom(context, db, place, contact, channel, conversation)) ?? contact.email;
  if (!account) return null;
  if (channel === 'live-chat' && conversation) {
    const writer = await one<{ from_address: string }>(
      db,
      `SELECT m.from_address FROM messages m
         LEFT JOIN channel_handles h ON h.sub_account_id = m.sub_account_id AND h.account_id = m.account_id AND h.channel_account_id = m.channel_account_id
                                    AND h.handle = m.from_address AND h.contact_id = m.contact_id
        WHERE m.sub_account_id = $1 AND m.account_id = $2 AND m.conversation_id = $3 AND m.channel_account_id = $4 AND m.contact_id = $5
          AND m.direction = 'inbound' AND m.deleted_at IS NULL AND m.from_address IS NOT NULL
        ORDER BY coalesce(h.verified, false) DESC, m.at DESC, m.id DESC LIMIT 1`,
      [place.subAccountId, place.accountId, conversation.id, account.id, contact.id],
    );
    if (writer) return writer.from_address;
  }
  const handle = await one<{ handle: string }>(
    db,
    'SELECT handle FROM channel_handles WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3 AND contact_id = $4 ORDER BY verified DESC, created_at DESC LIMIT 1',
    [place.subAccountId, place.accountId, account.id, contact.id],
  );
  if (handle) return handle.handle;
  if (conversation) {
    const inbound = await lastInbound(db, place, conversation.id, account.id);
    if (inbound?.['from_address']) return str(inbound['from_address']);
  }
  return null;
}

async function replySubject(context: ToolContext, db: ClientBase, place: Place, conversationId: string): Promise<string | undefined> {
  const params: unknown[] = [place.subAccountId, place.accountId, conversationId];
  const sight = await messageSightSql(context, place, params);
  const last = await one<{ subject: string }>(
    db,
    `SELECT m.subject FROM messages m WHERE m.sub_account_id = $1 AND m.account_id = $2 AND m.conversation_id = $3 AND m.channel = 'email' AND m.kind = 'message'
       AND m.deleted_at IS NULL AND btrim(coalesce(m.subject, '')) <> '' AND ${sight} ORDER BY m.at DESC, m.id DESC LIMIT 1`,
    params,
  );
  if (!last) return undefined;
  const subject = last.subject.trim();
  return /^re:/i.test(subject) ? subject : `Re: ${subject}`;
}

async function firstText(db: ClientBase, place: Place, accountId: string, contactId: string): Promise<boolean> {
  const earlier = await one<{ id: string }>(
    db,
    `SELECT id FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND channel_account_id = $4 AND direction = 'outbound' AND kind = 'message'
       AND status NOT IN ('blocked', 'failed', 'undelivered') LIMIT 1`,
    [place.subAccountId, place.accountId, contactId, accountId],
  );
  return earlier === undefined;
}

function missing(channel: string, contact: ContactInfo): string {
  if (PHONE_CHANNELS.has(channel)) return `${nameOf(contact)} has no phone for ${channel === 'whatsapp' ? 'WhatsApp' : 'SMS'}.`;
  if (channel === 'email') return `${nameOf(contact)} has no email address.`;
  return `${nameOf(contact)} has not written to this ${NETWORKS[channel] ?? channel} account, so there is no one to reply to on it.`;
}

async function lastWritten(db: ClientBase, place: Place, contactId: string, channelAccountId: string, directOnly: boolean, to: string | null = null): Promise<Row | null> {
  return (
    (await one<Row>(
      db,
      `SELECT * FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 AND channel_account_id = $4 AND direction = 'inbound' AND deleted_at IS NULL
         AND (NOT $5::boolean OR (social_comment IS NULL AND kind = 'message'))
         AND ($6::text[] IS NULL OR from_address = ANY ($6::text[]) OR left(coalesce(from_address, ''), 1) <> '+')
       ORDER BY at DESC, created_at DESC, id DESC LIMIT 1`,
      [place.subAccountId, place.accountId, contactId, channelAccountId, directOnly, to === null ? null : whatsAppForms(to)],
    )) ?? null
  );
}

function byHand(context: ToolContext, input: { bulkJobId?: string | undefined }): boolean {
  return context.tenant.principal.kind === 'user' && context.surface === 'web' && !notByAPerson(context) && (context.via ?? []).length === 0 && input.bulkJobId === undefined;
}

async function checkWindow(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  input: { templateId?: string | undefined; reply?: 'public' | 'private' | undefined; bulkJobId?: string | undefined },
  channel: string,
  account: Row,
  contactId: string,
  now: number,
  to: string | null = null,
): Promise<{ tag?: string }> {
  const rules = rulesOf(channel);
  if (!rules || (rules.replyWindowHours === null && !(rules.personWritesFirst && rules.writeFirst !== null))) return {};
  const comments = rules.privateReplyHours;
  if (comments !== null && input.reply !== undefined) return {};
  const last = await lastWritten(db, place, contactId, account.id, comments !== null, channel === 'whatsapp' && to !== null && isE164(to) ? to : null);
  const byComment = comments === null ? '' : ` A comment of theirs can be answered on its post, or once in private within ${comments / 24} days of it.`;
  if (last === null && rules.personWritesFirst && rules.writeFirst !== null) throw invalid('channelAccountId', `${rules.writeFirst}${byComment}`);
  const window = rules.replyWindowHours;
  if (window === null) return {};
  const age = last ? now - new Date(last['at'] as Date).getTime() : Number.POSITIVE_INFINITY;
  if (age <= window * HOUR) return {};
  const since = last ? `more than ${window} hours ago` : 'never';
  if (channel === 'whatsapp') {
    if (input.templateId !== undefined) return {};
    const approved = await rows<{ name: string }>(
      db,
      `SELECT name FROM whatsapp_templates WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3 AND status = 'approved' AND deleted_at IS NULL ORDER BY name LIMIT 10`,
      [place.subAccountId, place.accountId, account.id],
    );
    const offer = approved.length ? ` Send an approved template instead: ${approved.map((t) => t.name).join(', ')}.` : ' Send an approved template instead; none is approved yet.';
    throw invalid('channelAccountId', `WhatsApp's 24-hour window is closed: the person last wrote ${since}.${offer}`);
  }
  const human = rules.humanReplyHours;
  if (human !== null && age <= human * HOUR) {
    if (!byHand(context, input)) {
      throw invalid('channelAccountId', `${rules.name}'s ${window}-hour reply window is closed. After ${window} hours only a person replying in the app may answer, for up to ${human / 24} days.${byComment}`);
    }
    return { tag: 'HUMAN_AGENT' };
  }
  const longest = human ?? window;
  throw invalid('channelAccountId', `${rules.name}'s reply window is closed: the person last wrote ${last ? `more than ${longest % 24 === 0 && longest > 24 ? `${longest / 24} days` : `${longest} hours`} ago` : 'never'}.${byComment}`);
}

type SocialComment = { postId: string; hidden: boolean; privateReplyId: string | null };

async function answeredComment(db: ClientBase, place: Place, account: Row | null, conversation: Row | null, commentId?: string): Promise<Row & { social_comment: SocialComment }> {
  const comment = account && conversation
    ? await one<Row>(
        db,
        `SELECT * FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND conversation_id = $3 AND channel_account_id = $4 AND direction = 'inbound'
           AND social_comment IS NOT NULL AND deleted_at IS NULL AND ($5::uuid IS NULL OR id = $5) ORDER BY at DESC, id DESC LIMIT 1`,
        [place.subAccountId, place.accountId, conversation.id, account.id, commentId ?? null],
      )
    : null;
  if (!comment) throw invalid('reply', 'There is no comment here to reply to: a public or private reply answers a comment, in its conversation.');
  return comment as Row & { social_comment: SocialComment };
}

function onePrivateReply(input: { reply?: 'public' | 'private' | undefined }, comment: (Row & { social_comment: SocialComment }) | null): void {
  if (input.reply !== 'private' || !comment) return;
  if (comment.social_comment.privateReplyId) throw invalid('reply', 'This comment already has its one private reply.');
}

function privateReplyInTime(input: { reply?: 'public' | 'private' | undefined; scheduledAt?: string | undefined }, channel: string, comment: (Row & { social_comment: SocialComment }) | null, now: number): void {
  const rules = rulesOf(channel);
  const hours = rules?.privateReplyHours ?? null;
  if (input.reply !== 'private' || !comment || !rules || hours === null) return;
  const goes = input.scheduledAt === undefined ? now : new Date(input.scheduledAt).getTime();
  if (goes - new Date(comment['at'] as Date).getTime() > hours * HOUR) {
    const when = input.scheduledAt === undefined ? '' : ' by the time it goes';
    throw invalid('reply', `${rules.name} takes a comment's private reply only within ${hours / 24} days of the comment, and this one is older${when}; answer it on its post instead.`);
  }
}

async function attachmentsFor(db: ClientBase, place: Place, ids: readonly string[], conversationId: string | null, channel: string): Promise<Row[]> {
  if (ids.length === 0) return [];
  const found = await rows<Row>(
    db,
    'SELECT * FROM message_attachments WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) AND deleted_at IS NULL FOR UPDATE',
    [place.subAccountId, place.accountId, [...new Set(ids)]],
  );
  return ids.map((id, i) => {
    const row = found.find((f) => f.id === id);
    if (!row || (conversationId !== null && row['conversation_id'] !== conversationId)) throw notFound();
    if (row['message_id'] !== null) throw invalid(`attachmentIds.${i}`, `${str(row['file_name'])} was already sent; upload it again.`);
    if (row['blocked']) throw invalid(`attachmentIds.${i}`, `${str(row['file_name'])} was blocked by the scan and cannot be sent.`);
    const problem = mediaProblem(channel, str(row['content_type']), Number(row['size_bytes']));
    if (problem) throw invalid('attachmentIds', problem);
    return row;
  });
}

const MOST_FILE_BYTES = 50 * 1024 * 1024;

async function libraryFiles(context: ToolContext, deps: Deps, ids: readonly string[], channel: string): Promise<LibraryFile[]> {
  const out: LibraryFile[] = [];
  for (const [i, id] of ids.entries()) {
    const path = `mediaFileIds.${i}`;
    const file = await libraryFile(context, id, path, (contentType, size) => {
      if (size > MOST_FILE_BYTES) throw setupProblem(invalid(path, 'The file is over 50 MB, the most any Channel takes.'));
      const problem = mediaProblem(channel, contentType, size);
      if (problem) throw setupProblem(invalid(path, problem));
    });
    if ((await deps.scan(file.content, file.fileName)) === 'infected') throw setupProblem(invalid(path, `${file.fileName} was blocked by the scan and cannot be sent.`));
    out.push(file);
  }
  return out;
}

async function attachLibrary(context: ToolContext, db: ClientBase, place: Place, conversationId: string, list: readonly LibraryFile[]): Promise<Row[]> {
  const actor = authorOf(context);
  const out: Row[] = [];
  for (const file of list) {
    const row = await one<Row>(
      db,
      `INSERT INTO message_attachments (sub_account_id, account_id, id, conversation_id, file_name, content_type, size_bytes, content, blocked, uploaded_by_kind, uploaded_by_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, false, $9, $10) RETURNING *`,
      [place.subAccountId, place.accountId, uuidv7(), conversationId, file.fileName, file.contentType, file.content.length, file.content, actor.kind, actor.id],
    );
    if (!row) throw new Error('a new attachment came back empty');
    out.push(row);
  }
  return out;
}

const fileCount = (input: { attachmentIds?: readonly string[] | undefined; mediaFileIds?: readonly string[] | undefined }): number => (input.attachmentIds?.length ?? 0) + (input.mediaFileIds?.length ?? 0);

async function fileAttachments(context: ToolContext, db: ClientBase, place: Place, deps: Deps, list: readonly Row[], messageId: string, contactId: string, made: ReadonlySet<string>): Promise<void> {
  for (const row of list) {
    const content = row['content'] as Buffer | null;
    const filed =
      content && !row['blocked']
        ? await addRecordFile(db, place, deps.files, { recordId: contactId, name: str(row['file_name']), contentType: str(row['content_type']), content, createdBy: authorOf(context) })
        : null;
    const after = await updateObject(db, place, ATTACHMENT, row.id, { message_id: messageId, file_id: filed?.id ?? null });
    logObject(context, ATTACHMENT, made.has(row.id) ? null : row, after);
  }
}

async function touchConversation(db: ClientBase, place: Place, conversation: Row, message: Row, set: Record<string, unknown> = {}): Promise<Row> {
  return updateObject(db, place, CONVERSATION, conversation.id, {
    last_message_id: message.id,
    last_activity_at: new Date(message['at'] as Date).toISOString(),
    channel: message['channel'],
    channel_account_id: message['channel_account_id'],
    ...set,
  });
}

export function messageTools(deps: Deps): AnyTool[] {
  const send = recordTool({
    name: 'conversations.send',
    title: 'Send a message',
    description:
      "Use this to send a Contact (id from contacts_list) a message by SMS, email, WhatsApp or another Channel, by default the one they last used. A send can't be undone and may be charged to the Wallet; one the Contact's consent doesn't allow is kept as blocked and not sent.",
    input: z.object({
      contactId: Id.optional(),
      conversationId: Id.optional(),
      channel: ChannelKind.optional(),
      channelAccountId: Id.optional(),
      to: z.string().trim().min(1).optional(),
      body: z.string().optional().describe('The text. Merge fields such as {{contact.first_name|there}} fill from the Contact.'),
      snippetId: Id.optional().describe('A saved snippet to insert, its merge fields filled.'),
      templateId: Id.optional().describe('An approved WhatsApp template to send; its Purpose wins over purpose.'),
      emailTemplateId: Id.optional(),
      emailTemplateVersion: z.number().int().positive().optional(),
      previewText: z.string().max(500).optional(),
      variables: z.record(z.string(), z.string()).optional(),
      from: z.string().optional(),
      fromName: z.string().trim().min(1).optional(),
      replyTo: z.string().max(320).optional(),
      subject: z.string().optional(),
      html: z.string().optional(),
      cc: z.array(z.string()).optional(),
      bcc: z.array(z.string()).optional(),
      attachmentIds: z.array(Id).optional(),
      mediaFileIds: z.array(Id).max(10).optional(),
      reply: z.enum(['public', 'private']).optional(),
      commentId: Id.optional(),
      purpose: Purpose.optional(),
      scheduledAt: Instant.optional(),
      bulkJobId: platformField(Id).optional(),
      asUser: platformField(Id).optional(),
      stillDue: platformField(z.object({ tool: z.enum(STILL_DUE_TOOLS), input: z.record(z.string(), z.unknown()) })).optional(),
      system: platformField(SystemEmailInput).optional(),
      buttons: z.array(z.object({ text: z.string().trim().min(1).max(100), value: z.string().trim().min(1).max(500) })).max(10).optional(),
      replies: z.boolean().optional(),
      ai: platformField(
        z.object({
          agent: z.object({ name: z.string().max(200), version: z.number().int().positive() }),
          sources: z.array(z.object({ kind: z.string().trim().min(1).max(40), id: Id, title: z.string().max(300) })).max(50),
          tools: z.array(z.string().max(200)).max(50),
          cost: Money,
        }),
      ).optional(),
    }),
    output: Message,
    tables: ['messages', 'conversations', 'message_dispatches', 'message_attachments', 'record_files', 'tickets', 'live_chat_visitors'],
    actionClass: 'irreversible',
    permission: { module: MODULE, action: 'send' },
    principals: SEND_PRINCIPALS,
    includes: ['contacts.get', ADDRESSES, 'consent.check', SEND_LIMIT_CHECK, 'email.send', SMS_ESTIMATE, PHONE_LOOKUP, PERSONALIZE, BULK_SENDING, SEND_WINDOWS, SETTINGS_GET],
    spends: {
      estimate: (input, price) => estimate(price ?? deps.guidePrice, input.channel, input.body, fileCount(input), input.to),
      reserve: (input) => (input.scheduledAt === undefined ? heldAtSend(input.channel, input.body, fileCount(input), input.to) : null),
      whenRefused: 'handler',
    },
    consent: true,
    sensitive: { kind: 'bulk-send', appliesTo: (input) => (input.cc?.length ?? 0) + (input.bcc?.length ?? 0) >= 10 },
    examples: [{ contactId: EXAMPLE_ID, channel: 'sms', body: 'Your order is ready' }, { conversationId: EXAMPLE_ID, body: 'Thanks!' }],
    mcp: { core: true },
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = deps.now();

      let conversation: Row | null;
      let contactId: string;
      const busy = "This conversation's Contact is being merged. Send the message again.";
      if (input.conversationId !== undefined) {
        conversation = await conversationUnderContact(context, db, place, input.conversationId, busy);
        contactId = str(conversation['contact_id']);
        if (input.contactId !== undefined && input.contactId !== contactId) throw invalid('contactId', 'That conversation belongs to another Contact.');
      } else if (input.contactId !== undefined) {
        contactId = input.contactId;
        await holdContactToSend(context, db, place, contactId);
        if (!(await seesContact(context, db, place, contactId))) throw notFound();
        conversation = await liveConversationOf(db, place, contactId, true);
      } else {
        throw invalid('contactId', 'Name the Contact or the conversation to send to.');
      }
      const contact = await contactOf(context, contactId);
      if (!contact) throw notFound();
      const reach = await reachOf(context, contact);
      const hidden = hiddenAddresses(context.visibility.hiddenFields);
      if (input.asUser !== undefined) {
        if (context.tenant.principal.kind !== 'system') throw forbidden('Only the platform sends a message under another User.');
        await requireStaff(db, place, input.asUser, 'asUser');
      }
      const author = input.asUser === undefined ? undefined : { kind: 'user', id: input.asUser };
      if (input.scheduledAt !== undefined && new Date(input.scheduledAt).getTime() <= now) throw invalid('scheduledAt', 'The time to send must be in the future.');
      let account: Row | null = null;
      if (input.channelAccountId !== undefined) {
        try {
          account = await channelAccountRow(db, place, input.channelAccountId);
        } catch (error) {
          if (error instanceof ToolError && error.body.code === 'not_found') await callsOnly(context, input.channelAccountId);
          throw error;
        }
      }
      const wanted = input.channel ?? (account ? str(account['channel']) : undefined);
      const lastAny = conversation?.['channel_account_id'] ? str(conversation['channel_account_id']) : null;
      const lastUsed = conversation !== null && (wanted === 'sms' || wanted === 'mms') ? await lastTexted(db, place, conversation.id, lastAny) : lastAny;
      let replaced: Row | null = null;
      if (!account && wanted !== 'email' && lastUsed !== null) {
        const used = await one<Row>(db, 'SELECT * FROM channel_accounts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL', [place.subAccountId, place.accountId, lastUsed]);
        if (used && (wanted === undefined || used['channel'] === wanted || (wanted === 'mms' && used['channel'] === 'sms'))) {
          if (used['channel'] === 'sms' && used['status'] === 'disconnected') replaced = used;
          else account = used;
        }
      }
      const textTo = input.to ?? (await wroteFrom(context, db, place, reach, 'sms', conversation)) ?? reach.phone ?? null;
      const textPhone = textTo !== null && isE164(textTo) ? textTo : null;
      const replies = asksReply(input.purpose) || input.replies === true;
      let rerouted: Row | null = null;
      if (account !== null && input.channelAccountId === undefined && account.id === lastUsed && (wanted === undefined || wanted === 'sms' || wanted === 'mms') && textPhone !== null) {
        const other = await automaticSender(context, db, place, account, contactId, textPhone, replies);
        if (other !== null) {
          rerouted = account;
          account = other;
        }
      }
      const textChannel = wanted === 'sms' || wanted === 'mms' || (wanted === undefined && replaced !== null);
      if (!account && textChannel) {
        const from = await textingNumber(context, contactId, textPhone, replies);
        if (from !== null) account = (await one<Row>(db, "SELECT * FROM channel_accounts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL AND status <> 'disconnected'", [place.subAccountId, place.accountId, from])) ?? null;
      }
      if (!account && wanted !== 'email') {
        const candidates = await rows<Row>(
          db,
          `SELECT * FROM channel_accounts WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND status <> 'disconnected'
             AND ($3::text IS NULL OR channel = $3 OR ($3 = 'mms' AND channel = 'sms')) ORDER BY (id = $4::uuid) DESC NULLS LAST, created_at`,
          [place.subAccountId, place.accountId, wanted ?? null, lastUsed],
        );
        account = candidates[0] ?? null;
        if (!account) throw setupProblem(invalid('channelAccountId', `There is no ${wanted ?? 'Channel'} account to send from; connect one first.`));
      }
      const channel = wanted ?? str(account?.['channel'] ?? 'sms');
      const changedNumber =
        replaced !== null && account !== null
          ? `Sent from ${str(account['name'])}: ${str(replaced['name'])}, the number ${nameOf(contact)} last texted, is no longer one of this Sub-account's numbers.`
          : rerouted !== null && account !== null
            ? `Sent from ${str(account['name'])}: ${nameOf(contact)}'s phone cannot be texted from ${str(rerouted['name'])}, which last texted them${replies ? ', in a way they can reply to' : ''}.`
            : null;
      if (account) {
        const accountChannel = str(account['channel']);
        if (!(accountChannel === channel || (channel === 'mms' && accountChannel === 'sms'))) {
          throw invalid('channelAccountId', `${str(account['name'])} is a ${accountChannel} account, not ${channel}.`);
        }
        if (account['status'] === 'disconnected') {
          const id = account.id;
          context.keep(async (kept) => {
            await kept.query('UPDATE channel_accounts SET refused_send_at = now() WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, id]);
          });
          throw invalid('channelAccountId', `${str(account['name'])} is disconnected; reconnect it to send.`);
        }
        if (account['status'] === 'revoked') throw invalid('channelAccountId', `${str(account['name'])} cannot send: the provider revoked access (${str(account['status_reason'] ?? 'no reason given')}). Reconnect it.`);
        const abilities = (account['abilities'] as string[]) ?? [];
        if ((channel === 'sms' || channel === 'mms') && !abilities.includes('sms') && !abilities.includes('mms')) {
          throw invalid('channelAccountId', `${str(account['name'])} cannot send SMS: it is a ${abilities.join(', ') || 'calling'} number. Pick a number that can text.`);
        }
      }
      let reservation = context.reservation ?? null;
      const refusedOf = (held: HeldReservation | null) => (held?.status === 'refused' && account?.['own_account'] !== true ? held : null);
      let refusedHold = refusedOf(reservation);
      const waitsForWallet = input.bulkJobId !== undefined || context.tenant.principal.kind === 'workflow' || context.tenant.principal.kind === 'workflow-ai-step';
      const waitForWallet = (refused: { reason: string }): never => {
        if (refused.reason === UNPRICED) throw invalid('to', walletNotSent(refused.reason));
        const capped = refused.reason === 'daily_cap' || refused.reason === 'monthly_cap';
        throw new ToolError({ code: 'quota_exceeded', message: walletRefused(refused.reason, null), ...(capped ? { retryAfterSeconds: CAP_RETRY_SECONDS } : {}) });
      };
      if (waitsForWallet && refusedHold !== null) waitForWallet(refusedHold);

      let body = input.body ?? '';
      let purpose = input.purpose ?? DEFAULT_PURPOSE;
      let template: { name: string; language: string; variables: Record<string, string> } | undefined;
      let snippetSubject: string | null = null;
      if (input.snippetId !== undefined) {
        const snippet = await one<{ body: string; subject: string | null }>(db, 'SELECT body, subject FROM conversation_snippets WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL', [
          place.subAccountId,
          place.accountId,
          input.snippetId,
        ]);
        if (!snippet) throw notFound();
        body = snippet.body;
        snippetSubject = snippet.subject;
      }
      if (input.templateId !== undefined) {
        const t = await one<{ name: string; language: string; body: string; category: string; status: string; channel_account_id: string; variables: { name: string }[] }>(
          db,
          'SELECT name, language, body, category, status, channel_account_id, variables FROM whatsapp_templates WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL',
          [place.subAccountId, place.accountId, input.templateId],
        );
        if (!t) throw notFound();
        if (account && t.channel_account_id !== account.id) throw invalid('templateId', `${t.name} belongs to another WhatsApp number.`);
        if (t.status !== 'approved') throw invalid('templateId', `${t.name} is ${t.status}; only an approved template can be sent.`);
        const variables = input.variables ?? {};
        const missingVar = t.variables.find((v) => !(v.name in variables));
        if (missingVar) throw invalid(`variables.${missingVar.name}`, `${t.name} needs a value for {{${missingVar.name}}}.`);
        template = { name: t.name, language: t.language, variables };
        body = fillTemplate(t.body, variables);
        purpose = t.category === 'marketing' ? 'marketing' : `informational:${t.category}`;
      }
      let subject = input.subject ?? (channel === 'email' && snippetSubject !== null ? snippetSubject : undefined);
      let htmlIn = input.html;
      if (template === undefined) {
        const filledBefore = WORKFLOW_PRINCIPALS.has(context.tenant.principal.kind) && input.bulkJobId === undefined;
        const bodyFills = input.snippetId !== undefined || !filledBefore;
        const subjectOf = filledBefore ? undefined : subject;
        const used = [...(bodyFills ? mergeFieldsOf(body) : []), ...(bodyFills && htmlIn !== undefined ? mergeFieldsOf(htmlIn) : []), ...(subjectOf === undefined ? [] : mergeFieldsOf(subjectOf))];
        if (used.length > 0) {
          const custom = await customValuesFor(context, used);
          const country = await contactPhoneCountry(dbOf(context), placeOf(context.tenant), used);
          if (bodyFills) body = render(body, contact, custom, country);
          if (bodyFills && htmlIn !== undefined) htmlIn = renderHtml(htmlIn, contact, custom, country);
          if (subjectOf !== undefined) subject = render(subjectOf, contact, custom, country);
        }
      }
      body = await personalized(context, body, contactId);
      const html = htmlIn === undefined ? undefined : await personalized(context, htmlIn, contactId);
      const uploaded = await attachmentsFor(db, place, input.attachmentIds ?? [], conversation?.id ?? null, channel);
      const library = await libraryFiles(context, deps, input.mediaFileIds ?? [], channel);
      if (input.emailTemplateId !== undefined && channel !== 'email') throw invalid('emailTemplateId', 'An email template is sent by email only.');
      const emailTemplate = channel === 'email' ? input.emailTemplateId : undefined;
      if (body.trim() === '' && uploaded.length + library.length === 0 && template === undefined && emailTemplate === undefined) throw invalid('body', 'The message is empty: write something, or pick a snippet, a template or a file.');

      const comment = input.reply === undefined ? null : await answeredComment(db, place, account, conversation, input.commentId);
      const to = input.to ?? (comment ? str(comment['from_address'] ?? '') : await destinationOf(context, db, place, reach, channel, account, conversation));
      const window = account && input.scheduledAt === undefined ? await checkWindow(context, db, place, input, channel, account, contactId, now, to || null) : {};
      onePrivateReply(input, comment);
      privateReplyInTime(input, channel, comment, now);
      if (!to) throw invalid('to', missing(channel, contact));
      const shown = (text: string) => (input.to === undefined && hidesAny(hidden) ? withoutAddresses(text, [to]) : text);
      if (channel === 'email' && !isEmailShaped(to)) throw invalid('to', shown(`${to} is not an email address.`));
      if ((channel === 'sms' || channel === 'mms' || channel === 'whatsapp') && !isE164(to)) throw invalid('to', shown(`${to} is not a phone number in E.164, such as +14155550100.`));
      if (input.bulkJobId !== undefined) await onceInBulk(db, place, { jobId: input.bulkJobId, contactId, channel, to });
      if (channel !== 'email') await holdOutsideSendLimit(context, PHONE_CHANNELS.has(channel) || input.to !== undefined ? { to: [to] } : { to: [], handleOf: contactId });
      const pricedText = account?.['own_account'] === true ? null : walletItem(channel, body, uploaded.length + library.length, to);
      if (pricedText !== null && !hasPrice(deps.guidePrice, pricedText.item)) throw invalid('to', shown(`Not sent: texts to ${to} have no price here yet, so they are not sent.`));
      const from = typeof account?.['address'] === 'string' ? account['address'] : null;
      if (reservation === null && input.scheduledAt === undefined && account?.['own_account'] !== true && uploaded.length + library.length === 0) {
        const priced = walletItem(channel, body, 0, to, undefined, from);
        if (priced !== null) {
          reservation = await context.reserve(priced);
          refusedHold = refusedOf(reservation);
          if (waitsForWallet && refusedHold !== null) waitForWallet(refusedHold);
        }
      }
      if (waitsForWallet && reservation === null && input.scheduledAt === undefined && account?.['own_account'] !== true && uploaded.length + library.length > 0) {
        const priced = walletItem(channel, body, uploaded.length + library.length, to, undefined, from);
        if (priced !== null) {
          reservation = await context.reserve(priced);
          refusedHold = refusedOf(reservation);
          if (refusedHold !== null) waitForWallet(refusedHold);
        }
      }

      const made =
        input.conversationId !== undefined && conversation !== null
          ? { row: conversation, made: false }
          : await conversationFor(context, db, place, contactId, channel, account?.id ?? null);
      const before = made.made ? null : made.row;
      conversation = made.row;
      const ticket = await openTicketOf(db, place, conversation.id);
      const libraryRows = await attachLibrary(context, db, place, conversation.id, library);
      const files = [...uploaded, ...libraryRows];
      const copied: ReadonlySet<string> = new Set(libraryRows.map((r) => r.id));
      const attachmentIds = [...(input.attachmentIds ?? []), ...libraryRows.map((r) => r.id)];

      let emailFrom: string | null = channel === 'email' ? (input.from ?? null) : null;
      let emailed: Emailed | null = null;
      const messageId = uuidv7();
      if (channel === 'email') {
        if (!subject && emailTemplate === undefined && !made.made) subject = await replySubject(context, db, place, conversation.id);
        if (!subject && emailTemplate === undefined) throw invalid('subject', 'An email needs a subject.');
        const media = files.map((f) => ({ fileName: str(f['file_name']), contentType: str(f['content_type']), contentBase64: (f['content'] as Buffer | null)?.toString('base64') ?? '' }));
        const earlier = input.bulkJobId !== undefined ? [] : (
          await rows<{ id: string }>(
            db,
            "SELECT id FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND conversation_id = $3 AND channel = 'email' AND kind = 'message' AND deleted_at IS NULL ORDER BY at DESC, id DESC LIMIT 50",
            [place.subAccountId, place.accountId, conversation.id],
          )
        ).map((m) => m.id);
        const send = (from: string | null) =>
          callTool(context, 'email.send', {
            messageId,
            to,
            contactId,
            ...(from === null ? {} : { from }),
            ...(input.fromName === undefined ? {} : { fromName: input.fromName }),
            ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }),
            ...(subject ? { subject } : {}),
            ...(emailTemplate === undefined ? {} : { templateId: emailTemplate, ...(input.emailTemplateVersion === undefined ? {} : { templateVersion: input.emailTemplateVersion }) }),
            ...(emailTemplate === undefined || input.variables === undefined ? {} : { values: input.variables }),
            ...(emailTemplate === undefined || input.previewText === undefined ? {} : { previewText: input.previewText }),
            ...(html === undefined ? {} : { html }),
            ...(emailTemplate !== undefined && body.trim() === '' ? {} : { text: body }),
            purpose,
            ...(input.cc === undefined ? {} : { cc: input.cc }),
            ...(input.bcc === undefined ? {} : { bcc: input.bcc }),
            ...(media.length ? { attachments: media } : {}),
            ...(earlier.length ? { answers: earlier } : {}),
            ...(input.bulkJobId === undefined ? {} : { bulk: true, bulkJobId: input.bulkJobId }),
            ...(input.stillDue !== undefined && context.tenant.principal.kind === 'system'
              ? { stillDue: input.stillDue }
              : { stillDue: { tool: SCHEDULED_DUE, input: { messageId } } }),
            ...(input.scheduledAt === undefined ? {} : { scheduledAt: input.scheduledAt }),
            ...(input.system === undefined || !systemEmailAllowed(context) ? {} : { system: input.system }),
          });
        let sent = await send(emailFrom);
        const noDefault = !sent.ok && sent.error.code === 'invalid_input' && (sent.error.fields ?? []).some((f) => f.path === 'from');
        if (emailFrom === null && (noDefault || (!sent.ok && sent.error.code === 'unknown_tool'))) {
          emailFrom = await deps.defaultSender(place);
          if (emailFrom === null) throw setupProblem(invalid('from', 'An email needs a verified sender address in "from", and this Sub-account has no default sender.'));
          if (noDefault) sent = await send(emailFrom);
        }
        if (!sent.ok && sent.error.code !== 'unknown_tool') throw new ToolError(sent.error);
        if (sent.ok) emailed = sent.data as Emailed;
      }
      if (emailed !== null) {
        const email = emailed;
        const status = email.status === 'blocked' ? 'blocked' : email.status === 'held' ? 'scheduled' : email.status === 'sent' || email.status === 'delivered' ? 'sent' : 'queued';
        const message = await insertSent(context, db, place, {
          id: messageId,
          conversation,
          contactId,
          channel,
          account: null,
          mailboxId: email.mailboxId ?? null,
          from: email.from,
          to,
          body,
          input: { ...input, attachmentIds, subject, ...(html === undefined ? {} : { html }), ...copiesWent(input.cc, input.bcc, email.notSentTo ?? []) },
          notSentTo: email.notSentTo ?? [],
          purpose,
          bulkJobId: input.bulkJobId ?? null,
          status,
          statusDetail: email.statusDetail,
          statusReason: status === 'blocked' ? (email.blockReason ?? null) : null,
          replyTo: email.replyTo,
          ticketId: ticket?.id ?? null,
          template: undefined,
          tag: undefined,
          sentFromHere: false,
        });
        await finish(context, db, place, conversation, before, message, files, contactId, ticket, status !== 'blocked', copied);
        return messageOut(db, place, message, context);
      }

      const going = await goingOut(context, db, place, {
        account,
        channel,
        to,
        contactId,
        reach,
        named: input.to !== undefined,
        purpose,
        replies: replies || asksReply(purpose),
        body,
        files: files.length,
        scheduledAt: input.scheduledAt,
        bulkJobId: input.bulkJobId ?? null,
        refused: refusedHold,
        changedNumber,
        shown,
        now,
      });
      const { status, detail, reason, dueAt } = going;
      if (status === 'blocked' && reservation?.status === 'reserved') {
        recordUsage(context.activity, { key: `conversations:unsent:${reservation.id}`, item: reservation.item, quantity: 0, reservationId: reservation.id });
      }
      body = going.body;
      const message = await insertSent(context, db, place, {
        id: messageId,
        conversation,
        contactId,
        channel,
        account,
        from: account ? ((account['address'] as string | null) ?? str(account['name'])) : emailFrom,
        to,
        body,
        input: { ...input, attachmentIds, subject, ...(html === undefined ? {} : { html }), ...(dueAt === undefined ? {} : { scheduledAt: dueAt }) },
        purpose,
        bulkJobId: input.bulkJobId ?? null,
        status,
        statusDetail: detail,
        statusReason: status === 'blocked' ? reason : null,
        replyTo: null,
        ticketId: ticket?.id ?? null,
        template,
        tag: window.tag,
        inReplyTo: comment ? { kind: 'comment', externalId: str(comment['external_id'] ?? '') } : null,
        ...(author === undefined ? {} : { author }),
        sentFromHere: status !== 'blocked' || isWalletStop(reason) || reason === TEXTING_HELD,
        senderPicked: input.channelAccountId !== undefined,
      });
      if (status !== 'blocked' && input.reply === 'private' && comment) {
        await changeObject(context, db, place, MESSAGE, comment, { social_comment: { ...comment.social_comment, privateReplyId: message.id } });
      }
      if (status !== 'blocked') {
        await queueOut(context, db, place, {
          message,
          channel,
          account,
          to,
          contactId,
          purpose,
          going,
          now,
          reservation,
          files: files.length,
          attachmentIds,
          template: template ?? null,
          tag: window.tag ?? null,
          reply: input.reply ?? null,
          again: false,
        });
      }
      await finish(context, db, place, conversation, before, message, files, contactId, ticket, status !== 'blocked', copied);
      return messageOut(db, place, message, context);
    },
  });

  async function goingOut(
    context: ToolContext,
    db: ClientBase,
    place: Place,
    g: {
      account: Row | null;
      channel: string;
      to: string;
      contactId: string;
      reach: ContactInfo;
      named: boolean;
      purpose: string;
      replies: boolean;
      body: string;
      files: number;
      scheduledAt: string | undefined;
      bulkJobId: string | null;
      refused: { reason: string } | null;
      changedNumber: string | null;
      shown: (text: string) => string;
      now: number;
    },
  ): Promise<Going> {
    const { account, channel, to, contactId } = g;
    let status: Going['status'] = g.scheduledAt === undefined ? 'queued' : 'scheduled';
    let detail: string | null = g.scheduledAt === undefined ? null : `Scheduled for ${g.scheduledAt}; consent, the Wallet and the Send limit are checked when it goes.`;
    let reason: string | null = null;
    let body = g.body;
    if (account && account['status'] === 'failing') {
      status = 'blocked';
      detail = `Not sent: ${str(account['name'])} is failing: ${str(account['status_reason'] ?? 'its provider reported a problem')}`;
      reason = 'account-failing';
    } else if (g.refused !== null) {
      status = 'blocked';
      detail = walletNotSent(g.refused.reason);
      reason = walletStop(g.refused.reason);
    }
    if (status === 'queued') {
      const destination = destinationFor(channel, to);
      const own = isOwnAddress(g.reach, to) || (!g.named && !('handle' in destination));
      const decision = await consentFor(context, { contactId: own ? contactId : null, destination, channel, purpose: g.purpose });
      if (!decision.allowed) {
        status = 'blocked';
        detail = [decision.message || 'Not sent: the consent check stopped it.', decision.fix].filter(Boolean).join(' ');
        reason = 'consent';
      }
    }
    if (status !== 'blocked' && account && str(account['channel']) === 'sms' && (channel === 'sms' || channel === 'mms')) {
      const ask = { body, contactId, channelAccountId: account.id, to, replies: g.replies, mms: walletItem(channel, body, g.files, to)?.item.startsWith('mms.out') === true };
      let verdict = await smsVerdict(context, ask);
      if (verdict.lookup === 'needed' && (await lookUpPhone(context, { contactId, phone: to }))) verdict = await smsVerdict(context, ask);
      if (verdict.refuse !== null) throw invalid('to', g.shown(verdict.refuse));
      if (verdict.stop) {
        status = 'blocked';
        detail = verdict.stop.reason;
        reason = TEXTING_HELD;
        context.activity.event({ type: 'needs-attention.raised', schemaVersion: 1, data: verdict.stop.attention });
      } else if (verdict.footer !== null && (await firstText(db, place, account.id, contactId))) {
        body = withFooter(body, verdict.footer);
      }
    }
    let dueAt = g.scheduledAt;
    let deferred = false;
    let textCap: number | null = null;
    if (status !== 'blocked' && account && str(account['channel']) === 'sms' && (channel === 'sms' || channel === 'mms') && account['own_account'] !== true) {
      const volume = await textVolume(db, deps.textRamp);
      const wanted = dueAt === undefined ? g.now : Date.parse(dueAt);
      let placed = volume === null ? null : volume.place(wanted);
      const hours = volume !== null && placed !== null && placed.waitUntil !== null ? await sendHoursOf(context, { bulkJobId: g.bulkJobId, contactId, purpose: g.purpose, reach: g.reach, to, now: g.now }) : null;
      if (volume !== null && hours !== null) placed = placeWithin(volume, wanted, hours.opening);
      textCap = placed?.cap ?? null;
      const wait = placed?.waitUntil ?? null;
      if (volume !== null && hours !== null && wait !== null) {
        dueAt = new Date(wait).toISOString();
        deferred = true;
        status = 'scheduled';
        detail = `This Account is new, so it sends at most ${volume.perDay} texts a day for now, a volume that grows as it sends, and today's texts are used up. This text goes on ${whenSaid(wait, hours.zone)} (${dueAt}).`;
      }
    }
    if (status !== 'blocked' && g.changedNumber !== null) detail = detail === null ? g.changedNumber : `${g.changedNumber} ${detail}`;
    if (status !== 'blocked' && (channel === 'mms' || channel === 'sms') && g.files > 0 && mmsAsLink(to)) detail = detail === null ? SENT_AS_LINK : `${SENT_AS_LINK} ${detail}`;
    return { status, detail, reason, body, dueAt, deferred, textCap };
  }

  async function queueOut(
    context: ToolContext,
    db: ClientBase,
    place: Place,
    q: {
      message: Row;
      channel: string;
      account: Row | null;
      to: string;
      contactId: string;
      purpose: string;
      going: Going;
      now: number;
      reservation: HeldReservation | null;
      files: number;
      attachmentIds: readonly string[];
      template: { name: string; language: string; variables: Record<string, string> } | null;
      tag: string | null;
      reply: string | null;
      again: boolean;
    },
  ): Promise<void> {
    const { message, going, reservation } = q;
    const actor = context.tenant.principal;
    const again = q.again
      ? ` ON CONFLICT (sub_account_id, account_id, message_id) DO UPDATE SET ref = EXCLUDED.ref, state = 'pending', due_at = EXCLUDED.due_at, principal_kind = EXCLUDED.principal_kind,
         principal_id = EXCLUDED.principal_id, on_behalf_of = EXCLUDED.on_behalf_of, text_cap = EXCLUDED.text_cap, claimed_at = NULL, settled_at = NULL, outcome = NULL, created_at = now()`
      : '';
    await db.query(
      `INSERT INTO message_dispatches (sub_account_id, account_id, message_id, ref, due_at, principal_kind, principal_id, on_behalf_of, text_cap)
       VALUES ($1, $2, $3, $8, $4, $5, $6, $7, $9)${again}`,
      [place.subAccountId, place.accountId, message.id, going.dueAt ?? new Date(q.now).toISOString(), actor.kind, actor.id, actor.onBehalfOf ?? null, message.id, going.textCap],
    );
    if (going.deferred && reservation?.status === 'reserved') {
      recordUsage(context.activity, { key: `conversations:deferred:${reservation.id}`, item: reservation.item, quantity: 0, reservationId: reservation.id });
    }
    await enqueueSend(db, {
      id: message.id,
      module: 'conversations',
      channel: q.channel.startsWith(APP_CHANNEL_PREFIX) ? WEBHOOK_CHANNEL : q.channel === 'sms' && q.files > 0 ? 'mms' : q.channel,
      purpose: q.purpose,
      afterSeconds: going.dueAt === undefined ? null : (new Date(going.dueAt).getTime() - q.now) / 1000,
      reservationId: reservation?.status === 'reserved' && !going.deferred ? reservation.id : null,
      contactId: q.contactId,
    });
    context.activity.event({
      type: 'conversations.send.requested',
      schemaVersion: 1,
      recordKind: 'contact',
      recordId: q.contactId,
      data: {
        ref: message.id,
        messageId: message.id,
        channel: q.channel,
        channelAccountId: q.account?.id ?? null,
        to: q.to,
        dueAt: going.dueAt ?? new Date(q.now).toISOString(),
        purpose: q.purpose,
        attachmentIds: [...q.attachmentIds],
        template: q.template ? { ...q.template, variables: Object.fromEntries(Object.entries(q.template.variables).map(([name, value]) => [name, maskAppLinks(value)])) } : null,
        tag: q.tag,
        reply: q.reply,
      },
    });
  }

  async function insertSent(
    context: ToolContext,
    db: ClientBase,
    place: Place,
    m: {
      id?: string;
      conversation: Row;
      contactId: string;
      channel: string;
      account: Row | null;
      mailboxId?: string | null;
      from: string | null;
      to: string;
      body: string;
      input: { subject?: string | undefined; html?: string | undefined; cc?: string[] | undefined; bcc?: string[] | undefined; scheduledAt?: string | undefined; templateId?: string | undefined; variables?: Record<string, string> | undefined; reply?: 'public' | 'private' | undefined; attachmentIds?: string[] | undefined; stillDue?: { tool: string; input: Record<string, unknown> } | undefined; buttons?: { text: string; value: string }[] | undefined;
        ai?: { agent: { name: string; version: number }; sources: { kind: string; id: string; title: string }[]; tools: string[]; cost: { amountMicros: number; currency: string } } | undefined;
      };
      purpose: string;
      status: 'queued' | 'scheduled' | 'blocked' | 'sent';
      statusDetail: string | null;
      statusReason?: string | null;
      notSentTo?: NotSentTo[];
      replyTo: string | null;
      ticketId: string | null;
      template: { name: string } | undefined;
      tag: string | undefined;
      bulkJobId?: string | null;
      inReplyTo?: { kind: string; externalId: string } | null;
      author?: { kind: string; id: string };
      sentFromHere: boolean;
      senderPicked?: boolean;
    },
  ): Promise<Row> {
    const row = await insertMessage(db, place, {
      ...(m.id === undefined ? {} : { id: m.id }),
      conversationId: m.conversation.id,
      contactId: m.contactId,
      kind: 'message',
      direction: 'outbound',
      channel: m.channel,
      channelAccountId: m.account?.id ?? null,
      from: m.from,
      to: [m.to],
      cc: m.input.cc ?? [],
      bcc: m.input.bcc ?? [],
      notSentTo: m.notSentTo ?? [],
      subject: m.input.subject ?? null,
      body: m.body,
      html: m.input.html ?? null,
      status: m.status,
      statusDetail: m.statusDetail,
      statusReason: m.statusReason ?? null,
      replyTo: m.replyTo,
      purpose: m.purpose,
      at: new Date(deps.now()).toISOString(),
      scheduledFor: m.input.scheduledAt ?? null,
      author: m.author ?? authorOf(context),
      writtenByAi: context.tenant.principal.kind === 'live-ai-agent' || context.tenant.principal.kind === 'workflow-ai-step',
      providerTag: m.tag ?? null,
      ticketId: m.ticketId,
      templateId: m.input.templateId ?? null,
      variables: m.input.variables ?? null,
      attachmentIds: m.input.attachmentIds ?? [],
      replyKind: m.input.reply ?? null,
      inReplyTo: m.inReplyTo ?? null,
      mailboxId: m.mailboxId ?? null,
      bulkJobId: m.bulkJobId ?? null,
      stillDue: context.tenant.principal.kind === 'system' ? (m.input.stillDue ?? null) : null,
      sentFromHere: m.sentFromHere,
      senderPicked: m.senderPicked ?? false,
    }, context.now());
    if (!row) throw new Error('a new message came back empty');
    const ai = m.input.ai;
    if (ai !== undefined && context.tenant.principal.kind === 'live-ai-agent') {
      const info = { agent: { id: context.tenant.principal.id, name: ai.agent.name, version: ai.agent.version }, sources: ai.sources, tools: ai.tools, cost: ai.cost };
      await db.query('UPDATE messages SET ai_info = $4::jsonb WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.id, JSON.stringify(info)]);
    }
    if (m.input.buttons?.length && m.channel === 'live-chat') {
      await db.query('UPDATE messages SET buttons = $4::jsonb WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, row.id, JSON.stringify(m.input.buttons)]);
    }
    if (m.channel === 'live-chat' && m.account !== null && m.status !== 'blocked') {
      await db.query(
        `UPDATE live_chat_visitors SET first_reply_at = $5, first_reply_by = $6
          WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3 AND handle = $4 AND first_message_at IS NOT NULL AND first_reply_at IS NULL`,
        [place.subAccountId, place.accountId, m.account.id, m.to, row['at'], row['written_by_ai'] === true ? 'agent' : 'person'],
      );
    }
    return row;
  }

  async function finish(context: ToolContext, db: ClientBase, place: Place, conversation: Row, before: Row | null, message: Row, files: Row[], contactId: string, ticket: Awaited<ReturnType<typeof openTicketOf>>, goes: boolean, made: ReadonlySet<string> = new Set()): Promise<void> {
    await fileAttachments(context, db, place, deps, files, message.id, contactId, made);
    const after = await touchConversation(db, place, conversation, message, { ...(goes ? { awaiting_reply_since: null } : {}), ...(conversation['suggested_reply'] ? { suggested_reply: null, suggested_at: null } : {}) });
    logObject(context, CONVERSATION, before, after);
    logObject(context, MESSAGE, null, message);
    if (goes && ticket && answersTickets(context.tenant.principal.kind)) await ticketAnswered(context, db, place, ticket, new Date(message['at'] as Date).toISOString());
    context.activity.event({
      type: 'conversations.message.sent',
      schemaVersion: 1,
      recordKind: 'contact',
      recordId: contactId,
      data: { messageId: message.id, conversationId: conversation.id, contactId, channel: str(message['channel']), status: str(message['status']), at: new Date(message['at'] as Date).toISOString(), by: { kind: context.tenant.principal.kind, id: context.tenant.principal.id } },
    });
  }

  const retry = recordTool({
    name: 'conversations.messages.retry',
    title: 'Send again a message the Wallet or a carrier rule stopped',
    description:
      "Sends again a message that did not go because the Wallet stopped it (its statusReason wallet-empty, spending-cap or sending-paused), once the Wallet is topped up or the cap has reset, or because a carrier's rule for the sender it goes from stopped it before the carrier (statusReason texting-held: a number in no approved A2P campaign or not verified, a sender name waiting for its registration where it goes), once that is fixed: the same message goes through the send path once more (the Wallet's hold, the consent check, the carrier's rules, the dispatcher) with the whole text it was written with, from the same Channel account; one the sending order picked (no channelAccountId was named) that cannot text the phone now, or take the reply the text asks for, gives way to the sender the order picks there, saying so. The answer is the message as it now stands: queued to go, or still not sent, saying why. A message sent again already is answered as it is; any other message is refused, saying why. An email goes again as Email's own email (email.retry).",
    input: z.object({ id: Id }),
    output: Message,
    tables: ['messages', 'conversations', 'message_dispatches', 'tickets'],
    actionClass: 'irreversible',
    undo: { none: 'A message that went cannot be taken back.' },
    permission: { module: MODULE, action: 'send' },
    includes: ['contacts.get', ADDRESSES, 'consent.check', SEND_LIMIT_CHECK, EMAIL_RETRY, SMS_ESTIMATE, PHONE_LOOKUP, ...STILL_DUE_TOOLS, BULK_SENDING, SEND_WINDOWS, SETTINGS_GET],
    spends: { estimate: () => ({ amountMicros: 0, currency: 'USD', description: 'The message, held in the Wallet at its price as it goes again' }) },
    consent: true,
    sensitive: { kind: 'bulk-send', appliesTo: () => false, agentsAtRunTime: true },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = deps.now();
      await takeMessage(db, place, input.id, { busy: "This message's Contact is being merged. Send it again.", conversations: 'update' });
      let message = await visibleMessage(context, db, place, input.id, true);
      if (message['direction'] !== 'outbound' || message['kind'] !== 'message') throw invalid('id', 'Only a message sent from here can be sent again.');
      const status = str(message['status']);
      const reason = (message['status_reason'] as string | null) ?? null;
      const history = (message['status_history'] as { status: string }[] | null) ?? [];
      if (status !== 'blocked' && history.some((h) => h.status === 'blocked')) return kept(context, await messageOut(db, place, message, context));
      if (status !== 'blocked') throw invalid('id', `This message is ${status}: only a message the Wallet or a carrier's rule for its sender stopped is sent again.`);
      if (!isWalletStop(reason) && reason !== TEXTING_HELD) throw invalid('id', "This message was stopped by something other than the Wallet or a carrier's rule for its sender, which sending it again does not fix; its status says why.");
      const outdated = await stillDueStop(message['still_due'] as StillDue | null, (tool, ask) => callTool(context, tool, ask));
      if (outdated !== null) throw invalid('id', outdated);
      const contactId = str(message['contact_id']);
      const contact = await contactOf(context, contactId);
      if (!contact) throw notFound();
      const reach = await reachOf(context, contact);
      const channel = str(message['channel']);
      const to = ((message['to_addresses'] as string[] | null) ?? [])[0];
      if (to === undefined) throw invalid('id', 'This message names no one to send it to.');
      const copies = ((message['cc'] as string[] | null) ?? []).length + ((message['bcc'] as string[] | null) ?? []).length;
      if (copies >= 10 && notByAPerson(context) && context.approved !== true) {
        throw new NeedsPerson('bulk-send', `This sends the email again to ${copies + 1} recipients, so a person must approve it.`, copies + 1);
      }
      const conversation = await one<Row>(db, 'SELECT * FROM conversations WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, message['conversation_id']]);
      if (!conversation) throw notFound();

      let after: Row = message;
      if (channel === 'email') {
        const emailed = await callTool(context, EMAIL_RETRY, { messageId: message.id });
        if (!emailed.ok) {
          if (emailed.error.code === 'unknown_tool') throw invalid('id', 'Email sending is not set up here, so this email cannot be sent again.');
          throw new ToolError(emailed.error);
        }
        const email = emailed.data as Emailed;
        const next: MessageStatus = email.status === 'blocked' ? 'blocked' : email.status === 'held' ? 'scheduled' : email.status === 'sent' || email.status === 'delivered' ? 'sent' : 'queued';
        const nextReason = next === 'blocked' ? (email.blockReason ?? null) : null;
        const notSentTo = email.notSentTo ?? [];
        if (notSentTo.length > ((message['copies_not_sent'] as NotSentTo[] | null) ?? []).length) {
          const went = copiesWent((message['cc'] as string[] | null) ?? [], (message['bcc'] as string[] | null) ?? [], notSentTo);
          const moved = await one<Row>(
            db,
            'UPDATE messages SET cc = $4::text[], bcc = $5::text[], copies_not_sent = $6::jsonb, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING *',
            [place.subAccountId, place.accountId, message.id, went.cc ?? [], went.bcc ?? [], JSON.stringify(notSentTo)],
          );
          if (!moved) throw new Error(`the message ${message.id} is gone`);
          logObject(context, MESSAGE, after, moved);
          after = moved;
        }
        if (next !== status || email.statusDetail !== message['status_detail'] || nextReason !== reason) {
          after = await setStatus(context, db, place, after, next, email.statusDetail, undefined, nextReason);
        }
        if (next !== 'blocked') await answered(context, db, place, conversation);
      } else {
        const automatic = message['sender_picked'] !== true && (channel === 'sms' || channel === 'mms') && isE164(to);
        const replies = asksReply(message['purpose'] as string | null);
        const moveTo = async (from: Row, other: Row): Promise<Row> => {
          const moved = await one<Row>(
            db,
            'UPDATE messages SET channel_account_id = $4, from_address = $5, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING *',
            [place.subAccountId, place.accountId, from.id, other.id, other['address'] ?? str(other['name'])],
          );
          if (!moved) throw new Error(`the message ${from.id} is gone`);
          logObject(context, MESSAGE, from, moved);
          return moved;
        };
        let account: Row | null = null;
        let changedNumber: string | null = null;
        if (message['channel_account_id']) {
          account = (await one<Row>(db, 'SELECT * FROM channel_accounts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, message['channel_account_id']])) ?? null;
          const removed = !account || account['deleted_at'] !== null;
          const from = automatic && (removed || account?.['status'] === 'disconnected') ? await textingNumber(context, contactId, to, replies) : null;
          const other = from === null ? null : ((await one<Row>(db, "SELECT * FROM channel_accounts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL AND status <> 'disconnected'", [place.subAccountId, place.accountId, from])) ?? null);
          if (other !== null) {
            changedNumber = `Sent from ${str(other['name'])}: ${account ? str(account['name']) : 'the Channel account it went from'} ${removed ? 'was removed' : 'is disconnected'}.`;
            message = after = await moveTo(message, other);
            account = other;
          } else {
            if (!account || account['deleted_at'] !== null) throw invalid('id', 'The Channel account it went from was removed, so it cannot go from there again: send it as a new message.');
            if (account['status'] === 'disconnected') throw invalid('id', `${str(account['name'])} is disconnected; reconnect it to send this again.`);
            if (account['status'] === 'revoked') throw invalid('id', `${str(account['name'])} cannot send: the provider revoked access. Reconnect it to send this again.`);
          }
        }
        if (account !== null && changedNumber === null && automatic) {
          const other = await automaticSender(context, db, place, account, contactId, to, replies);
          if (other !== null) {
            changedNumber = `Sent from ${str(other['name'])}: ${nameOf(contact)}'s phone cannot be texted from ${str(account['name'])}${replies ? ' in a way they can reply to' : ''}.`;
            message = after = await moveTo(message, other);
            account = other;
          }
        }
        const text = sendTextOf(message);
        const attachmentIds = (message['attachment_ids'] as string[] | null) ?? [];
        if (message['send_body'] === null && text.body.includes(MASKED)) throw invalid('id', 'Its whole text was not kept, so its links would not open: send it as a new message.');
        if (text.body.trim() === '' && attachmentIds.length === 0) throw invalid('id', 'Its text is no longer kept, so there is nothing to send again.');
        const own = isOwnAddress(reach, to);
        await holdOutsideSendLimit(context, PHONE_CHANNELS.has(channel) || !own ? { to: [to] } : { to: [], handleOf: contactId });
        const charge = account?.['own_account'] === true ? null : heldAtSend(channel, text.body, attachmentIds.length, to, typeof account?.['address'] === 'string' ? account['address'] : null);
        const held = charge === null ? null : await context.reserve(charge);
        const hidden = hiddenAddresses(context.visibility.hiddenFields);
        const going = await goingOut(context, db, place, {
          account,
          channel,
          to,
          contactId,
          reach,
          named: true,
          purpose: (message['purpose'] as string | null) ?? DEFAULT_PURPOSE,
          replies,
          body: text.body,
          files: attachmentIds.length,
          scheduledAt: undefined,
          bulkJobId: (message['bulk_job_id'] as string | null) ?? null,
          refused: held?.status === 'refused' ? held : null,
          changedNumber,
          shown: (words) => (hidesAny(hidden) ? withoutAddresses(words, [to]) : words),
          now,
        });
        if (going.status === 'blocked' && held?.status === 'reserved') {
          recordUsage(context.activity, { key: `conversations:unsent:${held.id}`, item: held.item, quantity: 0, reservationId: held.id });
        }
        if (going.status !== status || going.detail !== message['status_detail'] || going.reason !== reason) {
          if (going.status !== 'blocked') {
            const masked = maskAppLinks(going.body);
            await db.query('UPDATE messages SET body = $4, send_body = $5, scheduled_for = $6 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
              place.subAccountId,
              place.accountId,
              message.id,
              masked,
              masked === going.body ? null : going.body,
              going.dueAt ?? null,
            ]);
          }
          after = await setStatus(context, db, place, message, going.status, going.detail, undefined, going.status === 'blocked' ? going.reason : null);
        }
        if (going.status !== 'blocked') {
          const templateRow = message['template_id']
            ? await one<{ name: string; language: string }>(db, 'SELECT name, language FROM whatsapp_templates WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, message['template_id']])
            : undefined;
          await queueOut(context, db, place, {
            message: after,
            channel,
            account,
            to,
            contactId,
            purpose: (message['purpose'] as string | null) ?? DEFAULT_PURPOSE,
            going,
            now,
            reservation: held,
            files: attachmentIds.length,
            attachmentIds,
            template: templateRow ? { ...templateRow, variables: (message['variables'] as Record<string, string> | null) ?? {} } : null,
            tag: (message['provider_tag'] as string | null) ?? null,
            reply: (message['reply_kind'] as string | null) ?? null,
            again: true,
          });
          await answered(context, db, place, conversation);
        } else if (!isWalletStop(going.reason) && going.reason !== TEXTING_HELD) {
          await forgetSendText(db, place, [message.id]);
        }
      }
      if (!context.activity.recorded) context.activity.keep();
      return messageOut(db, place, after, context);
    },
  });

  async function answered(context: ToolContext, db: ClientBase, place: Place, conversation: Row): Promise<void> {
    if (conversation['awaiting_reply_since'] !== null && conversation['awaiting_reply_since'] !== undefined) await changeObject(context, db, place, CONVERSATION, conversation, { awaiting_reply_since: null });
    const ticket = await openTicketOf(db, place, conversation.id);
    if (ticket && answersTickets(context.tenant.principal.kind)) await ticketAnswered(context, db, place, ticket, new Date(context.now()).toISOString());
  }

  const get = recordTool({
    name: 'conversations.messages.get',
    title: 'Read a message',
    description:
      "One entry of a conversation (a message, an internal comment, a call or a voicemail) with its delivery state and history, and an email's HTML body as it came (html; null for any other entry), which a screen shows only in a sandboxed frame with remote images off until the User asks for them.",
    input: z.object({ id: Id }),
    output: Message.extend({ html: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await visibleMessage(context, db, place, input.id);
      return { ...(await messageOut(db, place, row, context)), html: (row['html'] as string | null | undefined) ?? null };
    },
  });

  const volume = recordTool({
    name: 'conversations.texting-volume.get',
    title: "Read today's texting volume",
    description:
      "A new Account's daily texting volume from our numbers, which grows as it sends (the usual ramp for new senders): the texts a day it may send now, those due today across its Sub-accounts, and when the next day starts (UTC). A text past the day's volume waits for the next day with room. An established Account has no such volume (newAccount false).",
    input: z.object({}),
    output: z.object({ newAccount: z.boolean(), perDay: z.number().int().nullable(), dueToday: z.number().int(), nextDayAt: Instant.nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}],
    handler: async (_input, context) => {
      const found = await textVolume(dbOf(context), deps.textRamp);
      if (found === null) return { newAccount: false, perDay: null, dueToday: 0, nextDayAt: null };
      return { newAccount: true, perDay: found.perDay, dueToday: found.dueToday, nextDayAt: new Date(found.nextDayAt).toISOString() };
    },
  });

  const textCount = recordTool({
    name: 'conversations.texts.estimate',
    title: "Count a text's characters and segments as it goes",
    description:
      "The characters and segments a text to the conversation's Contact from channelAccountId takes as conversations.send sends it: with the line it ends with (phone.sms.estimate's footer) when it is their first text from that number, as charged. footer is that line, or null when this text gets none.",
    input: z.object({ conversationId: Id, channelAccountId: Id, body: z.string() }),
    output: z.object({ characters: z.number().int().nonnegative(), segments: z.number().int().nonnegative(), footer: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    includes: [SMS_ESTIMATE],
    examples: [{ conversationId: EXAMPLE_ID, channelAccountId: EXAMPLE_ID, body: 'Your order is ready.' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const contactId = str((await visibleConversation(context, db, place, input.conversationId))['contact_id']);
      const ask = (body: string) => callTool(context, SMS_ESTIMATE, { body, contactId, channelAccountId: input.channelAccountId });
      const plain = await ask(input.body);
      const said = plain.ok ? (plain.data as { segments: number; footer: string | null }) : { segments: textSegments(input.body).segments, footer: null };
      const footer = said.footer !== null && (await firstText(db, place, input.channelAccountId, contactId)) ? said.footer : null;
      if (footer === null) return { characters: input.body.length, segments: said.segments, footer };
      const going = withFooter(input.body, footer);
      const footed = await ask(going);
      return { characters: going.length, segments: footed.ok ? (footed.data as { segments: number }).segments : textSegments(going).segments, footer };
    },
  });

  const list = recordTool({
    name: 'conversations.messages.list',
    title: 'Read a conversation',
    mcp: { core: true },
    description: 'Use this to read a conversation (id from conversations_list), oldest first: its messages on every Channel, internal comments, calls and voicemails, a page at a time.',
    input: z.object({ conversationId: Id, ...PageInput.shape }),
    output: z.object({ messages: z.array(Message), cursor: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ conversationId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const conversation = await visibleConversation(context, db, place, input.conversationId);
      const limit = input.limit ?? 50;
      const offset = input.cursor === undefined ? 0 : Number.parseInt(input.cursor, 10);
      if (!Number.isInteger(offset) || offset < 0) throw invalid('cursor', 'This cursor is not valid; ask for the first page again.');
      const params: unknown[] = [place.subAccountId, place.accountId, conversation.id, limit + 1, offset];
      const sight = await messageSightSql(context, place, params);
      const found = await rows<Row>(
        db,
        `SELECT m.* FROM messages m WHERE m.sub_account_id = $1 AND m.account_id = $2 AND m.conversation_id = $3 AND m.deleted_at IS NULL AND ${sight} ORDER BY m.at, m.id LIMIT $4 OFFSET $5`,
        params,
      );
      const page = found.slice(0, limit);
      return { messages: await messagesOut(db, place, page, context), cursor: found.length > limit ? str(offset + limit) : null };
    },
  });

  const inbound = recordTool({
    name: 'conversations.inbound.add',
    title: 'Report an inbound message',
    description:
      "A message someone wrote to one of the Sub-account's Channel accounts, as its provider or an App's Channel reports it, or mail arriving at a reply domain (channel email, no Channel account). It joins the conversation of the Contact matched by normalised phone, email or handle (the newest with that address), or of a new Contact when nothing matches; an email answering one of ours joins that message's conversation. A repeat of the provider's externalId adds nothing. An opt-out word, START after a carrier's block and a YES to a waiting double opt-in are recorded in the consent ledger. An Import writes past messages with their original time, with no Notification and no inbound event, including ones the business sent (direction outbound, matched by the first of `to`).",
    input: InboundInput,
    output: Message,
    tables: ['messages', 'conversations', 'message_attachments', 'channel_handles', 'record_files', 'tickets', 'conversation_private_activity'],
    actionClass: 'irreversible',
    permission: { module: MODULE, action: 'edit' },
    principals: ['app', 'import', 'provider'],
    history: true,
    includes: ['contacts.upsert'],
    examples: [{ channelAccountId: EXAMPLE_ID, from: '+12025550143', body: 'Is my order ready?', externalId: 'SM0001' }],
    handler: async (input, context) => messageOut(dbOf(context), placeOf(context.tenant), await addInbound(deps, context, input), context),
  });

  const feedback = recordTool({
    name: 'conversations.feedback.add',
    title: "Add a Contact's feedback",
    description:
      "For a module's own job only (a review page's private feedback): puts what the Contact wrote on one of our own pages in their conversation (a new one when they have none) as an entry of kind feedback, on no Channel account, with the stars they gave (1 to 5) when the page asked for them. The conversation is unread and reopened as for a message, and its assignee is told; a reply goes on the Channel the conversation last used. A repeat of externalId adds nothing.",
    input: FeedbackInput,
    output: Message,
    tables: ['messages', 'conversations'],
    actionClass: 'irreversible',
    undo: { none: 'What the Contact wrote stays in their conversation; delete the conversation to take it out.' },
    permission: { module: MODULE, action: 'edit' },
    principals: ['system'],
    sensitive: false,
    examples: [{ contactId: EXAMPLE_ID, body: 'The wait was too long.', rating: 2, externalId: 'feedback:0001' }],
    handler: async (input, context) => messageOut(dbOf(context), placeOf(context.tenant), await addFeedback(deps, context, input), context),
  });

  const report = recordTool({
    name: 'conversations.status.report',
    title: 'Report a delivery state',
    description:
      "A provider's or App's report of a sent message's state: sent, delivered, read or failed, with the reason and the provider's error code. Email reports come from our email sending for its messages, which have no Channel account; a bounce is failed with the bounce kind as the reason, and a spam complaint is complained (email only), after delivered and read. States never go backwards. A carrier's 21610 (the number blocked this sender after STOP) also records the carrier's block in the consent ledger.",
    input: StatusInput,
    output: Message,
    tables: ['messages', 'message_dispatches'],
    actionClass: 'compensatable',
    undo: { none: 'A delivery state is what the provider reported; a later report corrects it.' },
    permission: { module: MODULE, action: 'edit' },
    principals: ['app', 'provider'],
    examples: [{ messageId: EXAMPLE_ID, status: 'delivered' }],
    handler: async (input, context) => messageOut(dbOf(context), placeOf(context.tenant), await reportStatus(context, input), context),
  });

  const callAdd = recordTool({
    name: 'conversations.calls.add',
    title: 'Add a call to a conversation',
    description:
      "Puts a call, a voicemail or a voicemail drop (an outbound voicemail) in the Contact's conversation, as the phone module reports it: an entry of kind call (or voicemail) holding the call, with statusDetail saying why it ended as it did. The same callId again updates that entry (a call that rang, then was answered and ended), so a call shows once. An inbound call nobody answered marks the conversation unread. The phone module calls it from its carrier's signed events and from calls.log; undoing it takes the entry out.",
    input: CallAddInput,
    output: Message,
    tables: ['messages', 'conversations'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    principals: [...PRINCIPALS, 'provider', 'import'],
    history: true,
    examples: [
      {
        contactId: EXAMPLE_ID,
        channelAccountId: EXAMPLE_ID,
        from: '+12025550143',
        to: '+14155550100',
        call: { callId: EXAMPLE_ID, direction: 'inbound', result: 'missed' },
      },
    ],
    handler: async (input, context) => messageOut(dbOf(context), placeOf(context.tenant), await addCall(deps, context, input), context),
  });

  const upload = recordTool({
    name: 'conversations.attachments.upload',
    title: 'Upload a file to send',
    description: "Uploads a file to send in a conversation. It is scanned first; a flagged file is kept blocked and never sent. Given the Channel, its size and type limit is checked now; otherwise when it is sent.",
    input: z.object({
      conversationId: Id,
      fileName: z.string().trim().min(1).max(255),
      contentType: z.string().min(1).max(200),
      contentBase64: z.string(),
      channel: ChannelKind.optional(),
    }),
    output: Attachment,
    tables: ['message_attachments'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'send' },
    examples: [{ conversationId: EXAMPLE_ID, fileName: 'menu.png', contentType: 'image/png', contentBase64: 'iVBORw0KGgo=' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const conversation = await visibleConversation(context, db, place, input.conversationId);
      const content = Buffer.from(input.contentBase64, 'base64');
      if (input.channel !== undefined) {
        const problem = mediaProblem(input.channel, input.contentType, content.length);
        if (problem) throw invalid('contentBase64', problem);
      }
      if (content.length > 50 * 1024 * 1024) throw invalid('contentBase64', 'The file is over 50 MB, the most any Channel takes.');
      const blocked = (await deps.scan(content, input.fileName)) === 'infected';
      const actor = authorOf(context);
      const row = await one<Row>(
        db,
        `INSERT INTO message_attachments (sub_account_id, account_id, id, conversation_id, file_name, content_type, size_bytes, content, blocked, uploaded_by_kind, uploaded_by_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
        [place.subAccountId, place.accountId, uuidv7(), conversation.id, input.fileName, input.contentType, content.length, blocked ? null : content, blocked, actor.kind, actor.id],
      );
      if (!row) throw new Error('a new attachment came back empty');
      logObject(context, ATTACHMENT, null, row);
      return { id: row.id, fileId: null, fileName: input.fileName, contentType: input.contentType, sizeBytes: content.length, blocked };
    },
  });

  const draft = recordTool({
    name: 'conversations.drafts.save',
    title: 'Save a draft',
    askedAs: ['draft a reply', 'draft a message', 'write a draft', "draft but don't send"],
    description:
      "Use this to draft a reply without sending it: kept in a conversation (or to a Contact, contactId, their conversation made when they have none), on every device, until it is sent or discarded; an empty body discards it. Only its writer sees it. An AI agent that only suggests replies drafts one for the conversation instead: every User who opens it without a draft of their own sees it, until someone sends a message there.",
    input: z.object({
      conversationId: Id.optional(),
      contactId: Id.optional(),
      channel: ChannelKind.optional(),
      body: z.string().max(20_000),
    }),
    output: z.object({ conversationId: Id, body: z.string(), savedAt: Instant }),
    tables: ['conversation_drafts', 'conversations'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'send' },
    principals: [...PRINCIPALS, 'live-ai-agent'],
    examples: [{ conversationId: EXAMPLE_ID, body: 'Hi Ada, about your order' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const me = actingUser(context.tenant);
      if (input.conversationId === undefined && input.contactId === undefined) throw invalid('conversationId', 'Name the conversation, or the Contact (contactId) to draft to.');
      if (context.tenant.principal.kind === 'live-ai-agent') {
        if (input.conversationId === undefined) throw invalid('conversationId', 'A suggested reply is for a conversation: name it.');
        const conversation = await visibleConversation(context, db, place, input.conversationId, { lock: true });
        const savedAt = new Date(deps.now()).toISOString();
        await changeObject(context, db, place, CONVERSATION, conversation, { suggested_reply: input.body.trim() === '' ? null : input.body, suggested_at: savedAt });
        return { conversationId: conversation.id, body: input.body, savedAt };
      }
      if (me === null) throw forbidden('Drafts belong to a User; this principal has none.');
      const conversation = await draftConversation(context, db, place, input);
      const savedAt = new Date(deps.now()).toISOString();
      const existing = await one<Row>(db, 'SELECT * FROM conversation_drafts WHERE sub_account_id = $1 AND account_id = $2 AND conversation_id = $3 AND user_id = $4 FOR UPDATE', [
        place.subAccountId,
        place.accountId,
        conversation.id,
        me,
      ]);
      const discard = input.body.trim() === '';
      if (!existing) {
        if (discard) return kept(context, { conversationId: conversation.id, body: '', savedAt });
        const row = await one<Row>(
          db,
          `INSERT INTO conversation_drafts (sub_account_id, account_id, id, conversation_id, user_id, body, saved_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
          [place.subAccountId, place.accountId, uuidv7(), conversation.id, me, input.body, savedAt],
        );
        if (!row) throw new Error('a new draft came back empty');
        logObject(context, DRAFT, null, row);
        return { conversationId: conversation.id, body: input.body, savedAt };
      }
      if (discard && existing['deleted_at'] !== null) return kept(context, { conversationId: conversation.id, body: '', savedAt });
      await changeObject(context, db, place, DRAFT, existing, discard ? { body: '', deleted_at: savedAt, saved_at: savedAt } : { body: input.body, deleted_at: null, saved_at: savedAt });
      return { conversationId: conversation.id, body: discard ? '' : input.body, savedAt };
    },
  });

  async function draftConversation(context: ToolContext, db: ClientBase, place: Place, input: { conversationId?: string | undefined; contactId?: string | undefined; channel?: string | undefined }): Promise<Row> {
    if (input.conversationId !== undefined) {
      const named = await visibleConversation(context, db, place, input.conversationId);
      if (input.contactId !== undefined && str(named['contact_id']) !== input.contactId) throw invalid('contactId', 'That conversation belongs to another Contact.');
      return named;
    }
    const contactId = input.contactId ?? '';
    if (!(await seesContact(context, db, place, contactId))) throw notFound();
    return (await liveConversationOf(db, place, contactId, true)) ?? (await conversationFor(context, db, place, contactId, input.channel ?? 'sms', null)).row;
  }

  const scheduledDue = recordTool({
    name: SCHEDULED_DUE,
    title: 'Say whether a waiting message still goes',
    description: "Whether a conversation's message waiting to go (a scheduled email, or one held for warm-up) still stands as it leaves: not when it was cancelled or deleted meanwhile.",
    input: z.object({ messageId: Id }),
    output: z.object({ due: z.boolean(), reason: z.string().nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ messageId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const message = await messageRow(dbOf(context), placeOf(context.tenant), input.messageId);
      if (!message || message['deleted_at'] !== null) return { due: false, reason: 'the message was deleted before it went' };
      if (message['status'] === 'cancelled') return { due: false, reason: 'the message was cancelled before it went' };
      return { due: true, reason: null };
    },
  });

  const cancel = recordTool({
    name: 'conversations.scheduled.cancel',
    title: 'Cancel a scheduled message',
    description: 'Cancels a scheduled message before it goes. It shows as cancelled; undo schedules it again.',
    input: z.object({ messageId: Id }),
    output: Message,
    tables: ['messages'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'send' },
    examples: [{ messageId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const message = await visibleMessage(context, db, place, input.messageId, true);
      if (message['status'] === 'cancelled') return kept(context, await messageOut(db, place, message, context));
      if (message['status'] !== 'scheduled') throw invalid('messageId', `This message is ${str(message['status'])}, not scheduled, so it cannot be cancelled.`);
      const dispatch = await one<{ state: string }>(db, 'SELECT state FROM message_dispatches WHERE sub_account_id = $1 AND account_id = $2 AND message_id = $3 FOR UPDATE', [
        place.subAccountId,
        place.accountId,
        message.id,
      ]);
      if (dispatch && dispatch.state !== 'pending') throw invalid('messageId', 'This message is already going out.');
      const going = await one<{ going: boolean }>(db, 'SELECT (send_state = 1 OR lease_until > now()) AS going FROM engine.dispatch WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        message.id,
      ]);
      if (going?.going) throw invalid('messageId', 'This message is already going out.');
      const after = await setStatus(context, db, place, message, 'cancelled', 'Cancelled before it went.');
      return messageOut(db, place, after, context);
    },
  });

  const typing = recordTool({
    name: 'conversations.typing.set',
    title: 'Show that you are typing',
    description: 'Shows the Contact (on Channels that can show it, such as live chat) that the caller is typing, for at most 5 seconds after the last call with typing true.',
    input: z.object({ conversationId: Id, typing: z.boolean() }),
    output: z.object({ conversationId: Id, typing: z.boolean(), until: Instant.nullable() }),
    tables: ['conversation_typing'],
    actionClass: 'irreversible',
    undo: { none: 'The indicator goes away by itself after 5 seconds.' },
    permission: { module: MODULE, action: 'send' },
    examples: [{ conversationId: EXAMPLE_ID, typing: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const conversation = await visibleConversation(context, db, place, input.conversationId);
      const until = input.typing ? new Date(deps.now() + 5_000).toISOString() : null;
      const actor = authorOf(context);
      const existing = await one<Row>(
        db,
        'SELECT * FROM conversation_typing WHERE sub_account_id = $1 AND account_id = $2 AND conversation_id = $3 AND principal_kind = $4 AND principal_id = $5 FOR UPDATE',
        [place.subAccountId, place.accountId, conversation.id, actor.kind, actor.id],
      );
      if (existing) {
        await changeObject(context, db, place, TYPING, existing, { until });
      } else {
        const row = await one<Row>(
          db,
          'INSERT INTO conversation_typing (sub_account_id, account_id, id, conversation_id, principal_kind, principal_id, until) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *',
          [place.subAccountId, place.accountId, uuidv7(), conversation.id, actor.kind, actor.id, until],
        );
        if (!row) throw new Error('a typing row came back empty');
        logObject(context, TYPING, null, row);
      }
      return { conversationId: conversation.id, typing: input.typing, until };
    },
  });

  const aiInfo = recordTool({
    name: 'conversations.messages.ai-info',
    title: 'What an AI reply relied on',
    description: 'For a message an AI agent or a workflow AI step wrote: the agent and its version, the sources and tools it used, and what it cost.',
    input: z.object({ messageId: Id }),
    output: z.object({
      messageId: Id,
      agent: z.object({ id: Id, name: z.string(), version: z.number().int() }),
      sources: z.array(z.object({ kind: z.string(), id: Id, title: z.string() })),
      tools: z.array(z.string()),
      cost: Money,
    }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ messageId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const message = await visibleMessage(context, db, place, input.messageId);
      const info = message['ai_info'] as { agent: { id: string; name: string; version: number }; sources?: { kind: string; id: string; title: string }[]; tools?: string[]; cost?: { amountMicros: number; currency: string } } | null;
      if (!message['written_by_ai'] || !info) throw invalid('messageId', 'This message was written by a person, not by AI.');
      return { messageId: message.id, agent: info.agent, sources: info.sources ?? [], tools: info.tools ?? [], cost: info.cost ?? { amountMicros: 0, currency: 'USD' } };
    },
  });

  const forgetMailboxMail = recordTool({
    name: 'conversations.mailbox-mail.delete',
    title: 'Delete mail synced from a mailbox',
    description:
      "For a mailbox's disconnect only: deletes for good, from their conversations, the entries synced from that connected mailbox that the person disconnecting chose to delete. Their subject and text are wiped. Mail sent from the inbox through the mailbox is never among them.",
    input: z.object({ mailboxId: Id, messageIds: z.array(Id).max(100_000) }),
    output: z.object({ deleted: z.number().int().nonnegative() }),
    tables: ['messages', 'conversations'],
    actionClass: 'irreversible',
    undo: { none: 'Mail deleted with its mailbox is wiped, so there is nothing to bring back.' },
    permission: { module: MODULE, action: 'delete' },
    nestedIn: ['mailboxes.disconnect'],
    examples: [{ mailboxId: EXAMPLE_ID, messageIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const found = await rows<Row>(
        db,
        `SELECT * FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND mailbox_id = $3 AND id = ANY ($4::uuid[]) AND author_kind IS NULL AND deleted_at IS NULL FOR UPDATE`,
        [place.subAccountId, place.accountId, input.mailboxId, input.messageIds],
      );
      const at = new Date(deps.now()).toISOString();
      for (const row of found) {
        await changeObject(context, db, place, MESSAGE, row, { deleted_at: at, subject: null, body: '', html: null, external_id: null });
      }
      const conversations = [...new Set(found.map((m) => str(m['conversation_id'])))];
      for (const id of conversations) {
        const conversation = await one<Row>(db, 'SELECT * FROM conversations WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
        if (!conversation || !found.some((m) => m.id === conversation['last_message_id'])) continue;
        const newest = await one<{ id: string }>(
          db,
          'SELECT id FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND conversation_id = $3 AND deleted_at IS NULL AND NOT (mailbox_id IS NOT NULL AND author_kind IS NULL) ORDER BY at DESC, id DESC LIMIT 1',
          [place.subAccountId, place.accountId, id],
        );
        await changeObject(context, db, place, CONVERSATION, conversation, { last_message_id: newest?.id ?? null });
      }
      return { deleted: found.length };
    },
  });

  const historyRemove = recordTool({
    name: 'conversations.history.remove',
    title: 'Remove imported messages',
    description:
      "For removing an Import: puts the messages and call entries it wrote, named by id, in the trash; a conversation keeps showing its newest entry left. Sends nothing; an entry the Import did not write is not found.",
    input: z.object({ ids: z.array(Id).min(1).max(500) }),
    output: z.object({ removed: z.array(Id) }),
    tables: ['messages', 'conversations'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'delete' },
    nestedIn: ['imports.remove'],
    examples: [{ ids: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const ids = [...new Set(input.ids)];
      const found = await rows<Row>(
        db,
        `SELECT m.* FROM messages m
          WHERE m.sub_account_id = $1 AND m.account_id = $2 AND m.id = ANY ($3::uuid[]) AND m.deleted_at IS NULL
            AND EXISTS (SELECT 1 FROM activity_log_lines l JOIN activity_log e ON e.account_id = l.account_id AND e.id = l.entry_id
                         WHERE l.account_id = m.account_id AND l.sub_account_id = m.sub_account_id AND l.record_kind = $4 AND l.record_id = m.id
                           AND l.before IS NULL AND e.principal_kind = 'import')
          ORDER BY m.id FOR UPDATE OF m`,
        [place.subAccountId, place.accountId, ids, MESSAGE.kind],
      );
      if (found.length !== ids.length) throw notFound();
      const at = new Date(deps.now()).toISOString();
      for (const row of found) await changeObject(context, db, place, MESSAGE, row, { deleted_at: at });
      for (const id of [...new Set(found.map((m) => str(m['conversation_id'])))]) {
        const conversation = await one<Row>(db, 'SELECT * FROM conversations WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
        if (!conversation || !found.some((m) => m.id === conversation['last_message_id'])) continue;
        const newest = await one<{ id: string }>(
          db,
          'SELECT id FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND conversation_id = $3 AND deleted_at IS NULL ORDER BY at DESC, id DESC LIMIT 1',
          [place.subAccountId, place.accountId, id],
        );
        await changeObject(context, db, place, CONVERSATION, conversation, { last_message_id: newest?.id ?? null });
      }
      return { removed: found.map((m) => m.id) };
    },
  });

  return [send, retry, callAdd, get, volume, textCount, list, inbound, feedback, report, upload, draft, scheduledDue, cancel, typing, aiInfo, forgetMailboxMail, historyRemove];
}

export const InboundInput = z.object({
  channelAccountId: Id.optional(),
  channel: ChannelKind.optional(),
  name: z.string().trim().min(1).max(200).optional(),
  to: z.array(z.string()).optional(),
  cc: z.array(z.string()).optional(),
  bcc: z.array(z.string()).optional(),
  subject: z.string().optional(),
  html: z.string().optional(),
  inReplyToMessageId: Id.optional(),
  mailboxId: Id.optional(),
  mailboxAddress: z.string().max(320).optional(),
  direction: z.enum(['inbound', 'outbound']).optional(),
  history: z.boolean().optional(),
  from: z.string().trim().min(1),
  body: z.string().default(''),
  externalId: z.string().min(1).max(500),
  at: Instant.optional(),
  attachments: z.array(z.object({ fileName: z.string().min(1), contentType: z.string().min(1), contentBase64: z.string(), blocked: z.boolean().optional() })).max(10).optional(),
  authentication: SenderAuthenticationShape.optional(),
  automated: z.boolean().optional(),
  knownOnly: z.boolean().optional(),
});
export type InboundIn = z.output<typeof InboundInput>;

export const FeedbackInput = z.object({
  contactId: Id,
  body: z.string().trim().min(1).max(20_000),
  rating: z.number().int().min(1).max(5).optional(),
  subject: z.string().trim().min(1).max(500).optional(),
  externalId: z.string().min(1).max(500),
});

export const CallAddInput = z.object({
  contactId: Id,
  channelAccountId: Id.optional(),
  kind: z.enum(['call', 'voicemail']).default('call'),
  from: z.string().trim().min(1).max(200),
  to: z.string().trim().min(1).max(200),
  at: Instant.optional(),
  statusDetail: z.string().trim().max(1000).nullable().optional(),
  call: z.object({
    callId: Id,
    direction: z.enum(['inbound', 'outbound']),
    result: z.string().trim().min(1).max(200),
    durationSeconds: z.number().int().nonnegative().nullable().default(null),
    answeredBy: Id.nullable().default(null),
    placedBy: Id.nullable().default(null),
    recording: z.boolean().default(false),
    transcript: z.string().nullable().default(null),
    outcome: z.string().nullable().default(null),
    spam: z.boolean().default(false),
    logged: z.boolean().default(false),
    recordingState: z.enum(['none', 'kept', 'stopped', 'expired', 'not-consented', 'failed']).default('none'),
    recordingUnavailable: z.literal(true).optional(),
    noVoicemail: z.literal(true).optional(),
    transcriptNote: z.string().nullable().default(null),
    byAiAgent: z.boolean().default(false),
  }),
});

const LIVE_CALL = new Set(['ringing', 'queued']);

function waitsOnSomeone(call: { direction?: unknown; result?: unknown } | null): boolean {
  return call !== null && call.direction === 'inbound' && call.result !== 'answered' && !LIVE_CALL.has(String(call.result));
}

async function addCall(deps: Deps, context: ToolContext, input: z.output<typeof CallAddInput>): Promise<Row> {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  await holdRecords(db, place, [input.contactId]);
  const contact = (await findRecords(db, place, [input.contactId])).get(input.contactId);
  if (!contact || contact.kind !== 'contact' || !(await seesContact(context, db, place, input.contactId))) throw notFound();
  const account = input.channelAccountId === undefined ? null : await channelAccountRow(db, place, input.channelAccountId);
  const call = input.call;
  const status = call.direction === 'inbound' ? 'received' : 'sent';
  const body = call.transcript ?? '';
  const knownSql = `SELECT * FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND kind IN ('call', 'voicemail') AND call ->> 'callId' = $3 AND deleted_at IS NULL`;
  const reported = waitsOnSomeone(call) ? await one<Row>(db, knownSql, [place.subAccountId, place.accountId, call.callId]) : undefined;
  if (reported && reported['contact_id'] === input.contactId) await db.query('SELECT id FROM conversations WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, reported['conversation_id']]);
  const known = await one<Row>(db, `${knownSql} FOR UPDATE`, [place.subAccountId, place.accountId, call.callId]);
  if (known) {
    if (known['contact_id'] !== input.contactId) throw invalid('call.callId', 'That call is in another Contact\'s conversation.');
    const detail = input.statusDetail === undefined ? (known['status_detail'] ?? null) : input.statusDetail;
    if (JSON.stringify(known['call']) === JSON.stringify(call) && known['body'] === body && known['kind'] === input.kind && (known['status_detail'] ?? null) === detail) return known;
    const after = await updateObject(db, place, MESSAGE, known.id, { call, body, kind: input.kind, status_detail: detail });
    logObject(context, MESSAGE, known, after);
    if (waitsOnSomeone(call) && !waitsOnSomeone(known['call'] as { direction?: unknown; result?: unknown } | null)) {
      const conversation = await one<Row>(db, 'SELECT * FROM conversations WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, known['conversation_id']]);
      if (conversation) {
        const touched = await touchConversation(db, place, conversation, after, { unread_count: Number(conversation['unread_count']) + 1, status: conversation['status'] === 'spam' ? 'spam' : 'open' });
        logObject(context, CONVERSATION, conversation, touched);
      }
    }
    context.activity.event({ type: 'conversations.call.updated', schemaVersion: 1, recordKind: 'contact', recordId: input.contactId, data: { messageId: known.id, callId: call.callId, result: call.result } });
    return after;
  }
  const channel = account?.['channel'] === 'whatsapp' ? 'whatsapp' : 'call';
  const made = await conversationFor(context, db, place, input.contactId, channel, account?.id ?? null);
  const conversation = made.row;
  const at = input.at ?? new Date(deps.now()).toISOString();
  const message = await insertMessage(db, place, {
    conversationId: conversation.id,
    contactId: input.contactId,
    kind: input.kind,
    direction: call.direction,
    channel,
    channelAccountId: account?.id ?? null,
    from: input.from,
    to: [input.to],
    body,
    status,
    statusDetail: input.statusDetail ?? null,
    at,
    author: call.direction === 'outbound' && call.placedBy !== null ? { kind: 'user', id: call.placedBy } : null,
    call,
  }, context.now());
  if (!message) throw new Error('a new call entry came back empty');
  const unanswered = waitsOnSomeone(call);
  const after = await touchConversation(db, place, conversation, message, unanswered ? { unread_count: Number(conversation['unread_count']) + 1, status: conversation['status'] === 'spam' ? 'spam' : 'open' } : {});
  logObject(context, CONVERSATION, made.made ? null : conversation, after);
  logObject(context, MESSAGE, null, message);
  context.activity.event({ type: 'conversations.call.added', schemaVersion: 1, recordKind: 'contact', recordId: input.contactId, data: { messageId: message.id, conversationId: conversation.id, callId: call.callId, direction: call.direction, result: call.result } });
  return message;
}

export interface InboundComment {
  postId: string;
}

async function receiveFiles(deps: Deps, context: ToolContext, conversationId: string, contactId: string, attachments: NonNullable<InboundIn['attachments']>, flagged: readonly boolean[]): Promise<Row[]> {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const files: Row[] = [];
  for (const [index, file] of attachments.entries()) {
    const content = Buffer.from(file.contentBase64, 'base64');
    const blocked = flagged[index] === true || file.blocked === true || (await deps.scan(content, file.fileName)) === 'infected';
    const row = await one<Row>(
      db,
      `INSERT INTO message_attachments (sub_account_id, account_id, id, conversation_id, file_name, content_type, size_bytes, content, blocked, uploaded_by_kind, uploaded_by_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
      [place.subAccountId, place.accountId, uuidv7(), conversationId, file.fileName, file.contentType, content.length, blocked ? null : content, blocked, 'contact', contactId],
    );
    if (row) files.push(row);
  }
  return files;
}

export async function editedFiles(deps: Deps, context: ToolContext, message: Row, attachments: NonNullable<InboundIn['attachments']>): Promise<string[]> {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const ids = (message['attachment_ids'] as string[] | null) ?? [];
  if (attachments.length === 0) return [];
  if (ids.length === attachments.length) {
    const previous = await rows<Row>(db, 'SELECT * FROM message_attachments WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) ORDER BY array_position($3::uuid[], id)', [place.subAccountId, place.accountId, ids]);
    if (attachments.every((file, i) => {
      const row = previous[i];
      return row && row['file_name'] === file.fileName && row['content_type'] === file.contentType && Buffer.isBuffer(row['content']) && row['content'].equals(Buffer.from(file.contentBase64, 'base64'));
    })) return ids;
  }
  const contactId = str(message['contact_id']);
  const files = await receiveFiles(deps, context, str(message['conversation_id']), contactId, attachments, []);
  const next = files.map((file) => file.id);
  await fileAttachments(context, db, place, deps, files, message.id, contactId, new Set(next));
  return next;
}

export async function addInbound(
  deps: Deps,
  context: ToolContext,
  input: InboundIn,
  extra: {
    comment?: InboundComment;
    flagged?: readonly boolean[];
    inReplyTo?: NonNullable<MessageOut['inReplyTo']>;
    lastName?: string;
    businessApp?: boolean;
    byVisitor?: boolean;
    statusDetail?: string;
    history?: boolean;
    optOut?: 'STOP' | 'START';
    shared?: { kind: string; title: string | null; url: string | null };
  } = {},
): Promise<Row> {
  const comment = extra.comment ?? null;
  const businessApp = extra.businessApp === true;
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const importing = context.tenant.principal.kind === 'import';
  const quiet = importing || extra.history === true;
  let account: Row | null = null;
  if (input.channelAccountId !== undefined) {
    account = await channelAccountRow(db, place, input.channelAccountId);
    if (!importing && !(extra.byVisitor === true && account['channel'] === 'live-chat') && !(await reportsFor(db, place, context, account))) {
      throw forbidden("Only the App that registered this Channel, or the provider of this account through its signed events, reports its messages.");
    }
  } else if (input.channel !== 'email') {
    throw invalid('channelAccountId', 'Name the Channel account the message came to; only email comes without one.');
  } else if (!importing && context.tenant.principal.kind !== 'provider') {
    throw forbidden('Only the email provider reports email that came on no Channel account; an App reports messages for a Channel it registered.');
  }
  const mailboxId = input.mailboxId ?? null;
  if (mailboxId !== null && (account !== null || input.channel !== 'email')) throw invalid('mailboxId', 'Only email comes from a connected mailbox.');
  if (input.direction === 'outbound' && mailboxId === null && !businessApp && !quiet) throw invalid('direction', 'Only mail synced from a connected mailbox is reported as sent.');
  const outbound = input.direction === 'outbound' || businessApp;
  const channel = account ? str(account['channel']) : 'email';
  const repeat = await one<Row>(
    db,
    account
      ? 'SELECT * FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3 AND external_id = $4'
      : "SELECT * FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id IS NULL AND channel = 'email' AND direction = $5 AND external_id = $4 AND $3::uuid IS NULL",
    [place.subAccountId, place.accountId, account?.id ?? null, input.externalId, ...(account ? [] : [outbound ? 'outbound' : 'inbound'])],
  );
  if (repeat) {
    context.activity.event({ type: 'conversations.inbound.repeated', schemaVersion: 1, data: { messageId: repeat.id, externalId: input.externalId } });
    return repeat;
  }
  const at = input.at ?? new Date(deps.now()).toISOString();
  const from = channel === 'email' ? input.from.trim().toLowerCase() : input.from;
  const party = !outbound ? from : mailboxId !== null ? await mailboxParty(context, [from, ...(input.mailboxAddress ? [input.mailboxAddress.trim().toLowerCase()] : [])], [...(input.to ?? []), ...(input.cc ?? []), ...(input.bcc ?? [])]) : (input.to?.[0]?.trim().toLowerCase() ?? '');

  let answered: Row | null = null;
  if (input.inReplyToMessageId !== undefined) {
    answered = await messageRow(db, place, input.inReplyToMessageId);
    if (!answered || answered['deleted_at'] !== null) throw notFound();
    await holdRecords(db, place, [str(answered['contact_id'])]);
    answered = await messageRow(db, place, input.inReplyToMessageId);
    if (!answered || answered['deleted_at'] !== null) throw notFound();
  }
  const matched = answered
    ? { contactId: str(answered['contact_id']), alsoMatched: [] as string[], verified: true }
    : await heldSender(context, db, place, account, channel, party, { firstName: input.name, lastName: extra.lastName }, mailboxId !== null || input.knownOnly === true);
  const { contactId, alsoMatched, verified } = matched;
  const made = answered
    ? await (async () => {
        const row = await one<Row>(db, 'SELECT * FROM conversations WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL FOR UPDATE', [
          place.subAccountId,
          place.accountId,
          str(answered['conversation_id']),
        ]);
        return row ? { row, made: false } : conversationFor(context, db, place, contactId, channel, null);
      })()
    : await conversationFor(context, db, place, contactId, channel, account?.id ?? null, {
        contactVerified: verified,
        alsoMatched,
        ...(comment && !COMMENTS_IN_THREAD.has(channel) ? { postId: comment.postId } : {}),
        ...(channel === 'live-chat' ? { chatHandle: from } : {}),
      });
  const conversation = made.row;
  const spam = conversation['status'] === 'spam';

  const files = await receiveFiles(deps, context, conversation.id, contactId, input.attachments ?? [], extra.flagged ?? []);
  const blockedCount = files.filter((f) => f['blocked']).length;
  const consent = outbound || quiet || comment !== null ? null : await consentRead(context, { contactId, channel, from, body: input.body, at, ...(extra.optOut === undefined ? {} : { carrier: extra.optOut }) });
  const ticket = quiet || outbound || mailboxId !== null ? null : await ticketOnInbound(context, db, place, conversation.id, new Date(at));
  const message = await insertMessage(db, place, {
    conversationId: conversation.id,
    contactId,
    kind: 'message',
    direction: outbound ? 'outbound' : 'inbound',
    channel,
    channelAccountId: account?.id ?? null,
    mailboxId,
    ...(mailboxId === null ? {} : { takenAt: new Date(deps.now()).toISOString() }),
    from,
    to: input.to ?? [account ? ((account['address'] as string | null) ?? str(account['name'])) : ''].filter((a) => a !== ''),
    cc: input.cc ?? [],
    bcc: input.bcc ?? [],
    subject: input.subject ?? null,
    body: input.body,
    html: input.html ?? null,
    status: outbound ? 'sent' : 'received',
    statusDetail:
      [blockedCount ? `${blockedCount === 1 ? 'A file was' : `${blockedCount} files were`} blocked by the scan: not shown and not filed.` : null, extra.statusDetail ?? null, consent?.reply.startsWithOptOut === true ? MAY_OPT_OUT : null].filter((d) => d !== null).join(' ') || null,
    at,
    author: businessApp && account ? { kind: 'business-app', id: account.id } : null,
    externalId: input.externalId,
    attachmentIds: files.map((f) => f.id),
    ticketId: ticket && (ticket.status === 'open' || ticket.status === 'waiting') ? ticket.id : null,
    socialComment: comment ? { postId: comment.postId, hidden: false, privateReplyId: null } : null,
    inReplyTo: extra.inReplyTo ?? null,
    shared: extra.shared ?? null,
    authentication: channel === 'email' && !outbound ? (input.authentication ?? null) : null,
  }, context.now());
  if (!message) throw new ToolError({ code: 'operation_in_progress', message: 'This message is being stored by another call. Retry.', retryAfterSeconds: 1 });
  if (account && account['channel'] === 'sms' && !outbound && !importing && context.tenant.principal.kind === 'provider') {
    recordUsage(context.activity, {
      key: `conversations:receive:${message.id}`,
      item: receivedItem(deps.guidePrice, files.length > 0 ? 'mms.in' : 'sms.in', typeof account['address'] === 'string' ? account['address'] : null),
      quantity: files.length > 0 ? 1 : Math.max(1, textSegments(input.body ?? '').segments),
      providerRef: input.externalId,
      ...(account['own_account'] === true ? { ownAccount: true as const } : {}),
    });
  }
  await fileAttachments(context, db, place, deps, files, message.id, contactId, new Set(files.map((f) => f.id)));

  let privateMail = mailboxId !== null;
  if (extra.history === true) {
    const lastAt = conversation['last_activity_at'] == null ? null : new Date(conversation['last_activity_at'] as Date).getTime();
    if (made.made || lastAt === null || new Date(message['at'] as Date).getTime() >= lastAt) {
      const after = await touchConversation(db, place, conversation, message, made.made ? { status: 'closed' } : {});
      logObject(context, CONVERSATION, made.made ? null : conversation, after);
    }
  } else if (mailboxId === null) {
    const status = spam ? 'spam' : 'open';
    const after = await touchConversation(db, place, conversation, message, {
      status,
      snoozed_until: null,
      unread_count: quiet || outbound ? Number(conversation['unread_count']) : Number(conversation['unread_count']) + 1,
      awaiting_reply_since: outbound ? null : (conversation['awaiting_reply_since'] ?? at),
      ...(alsoMatched.length ? { also_matched_contact_ids: alsoMatched } : {}),
      ...(made.made ? {} : { contact_verified: verified && Boolean(conversation['contact_verified']) }),
    });
    logObject(context, CONVERSATION, made.made ? null : conversation, after);
  } else {
    if (made.made) logObject(context, CONVERSATION, null, conversation);
    const noted =
      context.tenant.principal.kind === 'provider' &&
      (await one<{ noted: boolean }>(db, 'SELECT public.conversation_private_activity_note($1) AS noted', [message.id]))?.noted === true;
    privateMail = context.tenant.principal.kind !== 'provider' || noted;
    if (!noted) {
      await db.query('UPDATE conversations SET last_activity_at = greatest(last_activity_at, $4) WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        place.subAccountId,
        place.accountId,
        conversation.id,
        message['at'],
      ]);
    }
  }
  logObject(context, MESSAGE, null, message);

  if (outbound) return message;
  if (consent !== null) await consentApply(context, consent, { privateMail });
  if (!spam && !quiet && !privateMail && input.automated !== true) {
    const assignee = conversation['assignee_id'] && mailboxId === null ? [str(conversation['assignee_id'])] : [];
    const notifyAssignee = assignee.length ? { notify: { userIds: assignee, kind: 'message.new', title: comment ? 'New comment' : 'New message', body: maskAppLinks(input.body).slice(0, 140), recordId: conversation.id } } : {};
    context.activity.event({
      type: comment ? 'conversations.comment.received' : 'conversations.message.received',
      schemaVersion: 1,
      recordKind: 'contact',
      recordId: contactId,
      data: { messageId: message.id, conversationId: conversation.id, contactId, channel, channelAccountId: account?.id ?? null, at: new Date(message['at'] as Date).toISOString(), body: maskAppLinks(input.body).slice(0, 4000), subject: input.subject ?? null, attachments: files.filter((f) => !f['blocked']).length, ...(comment ? { postId: comment.postId } : {}), ...(input.history === true && mailboxId !== null ? { history: true } : {}), ...notifyAssignee },
    });
  }
  return message;
}

const FEEDBACK = 'feedback';

async function addFeedback(deps: Deps, context: ToolContext, input: z.output<typeof FeedbackInput>): Promise<Row> {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const contactId = input.contactId;
  await holdRecords(db, place, [contactId]);
  const contact = (await findRecords(db, place, [contactId])).get(contactId);
  if (!contact || contact.kind !== 'contact' || !(await seesContact(context, db, place, contactId))) throw notFound();
  await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('conversations.contact:' || $1, 0))`, [contactId]);
  const repeat = await one<Row>(
    db,
    'SELECT * FROM messages WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id IS NULL AND kind = $3 AND external_id = $4',
    [place.subAccountId, place.accountId, FEEDBACK, input.externalId],
  );
  if (repeat) {
    context.activity.event({ type: 'conversations.inbound.repeated', schemaVersion: 1, data: { messageId: repeat.id, externalId: input.externalId } });
    return repeat;
  }
  const made = await conversationFor(context, db, place, contactId, FEEDBACK, null);
  const conversation = made.row;
  const spam = conversation['status'] === 'spam';
  const at = new Date(deps.now()).toISOString();
  const message = await insertMessage(db, place, {
    conversationId: conversation.id,
    contactId,
    kind: FEEDBACK,
    direction: 'inbound',
    channel: FEEDBACK,
    channelAccountId: null,
    from: null,
    to: [],
    subject: input.subject ?? null,
    body: input.body,
    status: 'received',
    at,
    author: null,
    externalId: input.externalId,
    rating: input.rating ?? null,
  }, context.now());
  if (!message) throw new Error('a new feedback entry came back empty');
  const after = await touchConversation(db, place, conversation, message, {
    channel: conversation['channel'],
    channel_account_id: conversation['channel_account_id'],
    status: spam ? 'spam' : 'open',
    snoozed_until: null,
    unread_count: Number(conversation['unread_count']) + 1,
    awaiting_reply_since: conversation['awaiting_reply_since'] ?? at,
  });
  logObject(context, CONVERSATION, made.made ? null : conversation, after);
  logObject(context, MESSAGE, null, message);
  if (!spam) {
    const assignee = conversation['assignee_id'] ? [str(conversation['assignee_id'])] : [];
    const notify = assignee.length ? { notify: { userIds: assignee, kind: 'message.new', title: 'New feedback', body: maskAppLinks(input.body).slice(0, 140), recordId: conversation.id } } : {};
    context.activity.event({
      type: 'conversations.feedback.received',
      schemaVersion: 1,
      recordKind: 'contact',
      recordId: contactId,
      data: { messageId: message.id, conversationId: conversation.id, contactId, rating: input.rating ?? null, body: maskAppLinks(input.body).slice(0, 4000), ...notify },
    });
  }
  return message;
}

async function mailboxParty(context: ToolContext, own: readonly string[], recipients: readonly string[]): Promise<string> {
  const others = [...new Set(recipients.map((a) => a.trim().toLowerCase()).filter((a) => a !== '' && !own.includes(a)))].slice(0, MAILBOX_PARTIES);
  const first = others[0];
  if (first === undefined) throw notFound();
  if (others.length === 1) return first;
  const found = await callTool(context, 'contacts.list', { filter: { any: others.map((value) => ({ field: 'email', op: 'is', value })) }, limit: CONTACT_ROWS, count: false });
  if (!found.ok) throw new ToolError(found.error);
  const contacts = (found.data as { contacts: ContactInfo[] }).contacts;
  return others.find((a) => contacts.some((c) => isOwnAddress(c, a))) ?? first;
}

const MAILBOX_PARTIES = 50;
const CONTACT_ROWS = 500;

async function heldSender(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  account: Row | null,
  channel: string,
  from: string,
  name: { firstName: string | undefined; lastName: string | undefined },
  knownOnly: boolean,
): Promise<{ contactId: string; alsoMatched: string[]; verified: boolean }> {
  for (let tries = 0; tries < 3; tries++) {
    const matched = await matchSender(context, db, place, account, channel, from, name, knownOnly);
    await holdRecords(db, place, [matched.contactId]);
    const record = (await findRecords(db, place, [matched.contactId])).get(matched.contactId);
    if (record && record.deletedAt === null) return matched;
  }
  throw new ToolError({ code: 'operation_in_progress', message: "The sender's Contact is being merged or deleted. Send it again.", retryAfterSeconds: 1 });
}

async function matchSender(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  account: Row | null,
  channel: string,
  from: string,
  name: { firstName: string | undefined; lastName: string | undefined },
  knownOnly = false,
): Promise<{ contactId: string; alsoMatched: string[]; verified: boolean }> {
  const handle = account
    ? await one<{ contact_id: string; verified: boolean }>(
        db,
        'SELECT contact_id, verified FROM channel_handles WHERE sub_account_id = $1 AND account_id = $2 AND channel_account_id = $3 AND handle = $4',
        [place.subAccountId, place.accountId, account.id, from],
      )
    : undefined;
  const own = context.tenant.principal.kind === 'visitor' || (context.tenant.principal.kind === 'member' && handle?.contact_id === context.tenant.principal.id);
  if (handle) await holdRecords(db, place, [handle.contact_id]);
  const live = async (id: string) => (await findRecords(db, place, [id])).get(id)?.deletedAt === null;
  if (handle && (own ? await live(handle.contact_id) : await seesContact(context, db, place, handle.contact_id))) return { contactId: handle.contact_id, alsoMatched: [], verified: handle.verified };
  const field = (PHONE_CHANNELS.has(channel) && !BSUID.test(from)) || /^\+[1-9]\d{6,14}$/.test(from) ? 'phone' : from.includes('@') ? 'email' : null;
  if (field !== null) {
    const matches = await contactsWith(context, field, field === 'email' ? from.toLowerCase() : from);
    if (matches.length > 0) {
      const chosen = (await newestHolder(db, place, matches.map((c) => c.id))) ?? '';
      return { contactId: chosen, alsoMatched: matches.map((c) => c.id).filter((id) => id !== chosen), verified: true };
    }
  }
  if (knownOnly) throw notFound();
  if (field !== null && context.tenant.principal.kind !== 'import' && (await usersOwn(context, from))) throw new UsersOwnAddress();
  const values = field === 'phone' ? { phone: from } : field === 'email' ? { email: from.toLowerCase() } : {};
  const source = channel === 'sms' || channel === 'mms' ? 'SMS' : channel === 'email' ? 'Email' : (NETWORKS[channel] ?? channel);
  const byHandle = field === null ? { handle: { channel: channel.replace(/[^a-z0-9-]+/g, '-').replace(/^[^a-z]+/, '') || 'channel', value: from } } : {};
  const idAlone = field === null && (channel === 'facebook' || channel === 'instagram');
  const made = await callTool(context, 'contacts.upsert', { ...values, ...byHandle, ...(name.firstName ? { firstName: name.firstName } : field === null && !idAlone ? { firstName: from } : {}), ...(name.lastName ? { lastName: name.lastName } : {}), ...(channel === 'telegram' ? { blanksOnly: true } : {}), source });
  if (!made.ok) throw new ToolError(made.error);
  const contact = (made.data as { contact: { id: string } }).contact;
  if (field === null && account) {
    await db.query(
      `INSERT INTO channel_handles AS h (sub_account_id, account_id, channel_account_id, handle, contact_id, verified) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (sub_account_id, account_id, channel_account_id, handle) DO UPDATE SET contact_id = EXCLUDED.contact_id, verified = EXCLUDED.verified
       WHERE EXISTS (SELECT 1 FROM records r WHERE r.sub_account_id = h.sub_account_id AND r.account_id = h.account_id AND r.id = h.contact_id AND r.deleted_at IS NOT NULL)`,
      [place.subAccountId, place.accountId, account.id, from, contact.id, channel !== 'live-chat'],
    );
  }
  return { contactId: contact.id, alsoMatched: [], verified: true };
}

export const StatusInput = z.object({
  messageId: Id,
  status: z.enum(['sent', 'delivered', 'read', 'failed', 'undelivered', 'complained']),
  reason: z.string().max(1000).optional(),
  errorCode: z.string().max(40).optional(),
});

export async function reportStatus(context: ToolContext, input: z.output<typeof StatusInput>): Promise<Row> {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const failure = input.status === 'failed' || input.status === 'undelivered';
  const block = failure ? carrierBlockCode(input.errorCode) : null;
  const marketingOff = failure && input.errorCode === WHATSAPP_MARKETING_OFF;
  const message = await takeMessage(db, place, input.messageId, { busy: "This message's Contact is being merged; send the report again.", lockContacts: block !== null || marketingOff });
  if (!message || message['direction'] !== 'outbound') throw notFound();
  const channel = str(message['channel']);
  const accountId = message['channel_account_id'] as string | null;
  if (accountId === null) {
    if (message['channel'] !== 'email' || context.tenant.principal.kind !== 'provider') throw notFound();
  } else {
    const account = await loadObject(db, place, CHANNEL_ACCOUNT, accountId);
    if (!account || !(await reportsFor(db, place, context, account))) throw notFound();
  }
  if (input.status === 'complained' && message['channel'] !== 'email') throw invalid('status', 'Only an email is marked as spam; this message is not one.');
  const order = ['queued', 'scheduled', 'sent', 'delivered', 'read', 'complained'];
  const current = str(message['status']);
  const backwards = reportedState(order, current, input.status) !== input.status;
  const status = backwards ? (current as 'sent') : input.status;
  const detail = failure
    ? block !== null
      ? carrierBlocked(block)
      : (deliveryError(channel, input.errorCode, input.reason) ?? `The provider could not deliver it${input.reason ? `: ${input.reason}` : ''}${input.errorCode ? ` (error ${input.errorCode})` : ''}.`)
    : status === 'sent'
      ? 'Sent; delivery is not yet confirmed by the provider.'
      : status === 'complained'
        ? 'They marked it as spam, so email from this business no longer goes to them.'
        : null;
  if (status === current && (backwards || (message['status_detail'] ?? null) === detail)) return kept(context, message);
  const after = await setStatus(context, db, place, message, status, backwards ? (message['status_detail'] as string | null) : detail);
  await db.query(`UPDATE message_dispatches SET state = CASE WHEN state IN ('sending', 'uncertain', 'pending') THEN 'sent' ELSE state END, settled_at = coalesce(settled_at, now())
    WHERE sub_account_id = $1 AND account_id = $2 AND message_id = $3`, [place.subAccountId, place.accountId, message.id]);
  if (block !== null) {
    const to = ((message['to_addresses'] as string[]) ?? [])[0];
    await callTool(context, 'consent.withdraw', {
      ...(message['contact_id'] ? { contactId: str(message['contact_id']) } : {}),
      ...(to ? { destination: { phone: to } } : {}),
      kind: 'carrier-block',
      channel: 'sms',
      method: 'carrier',
      note: `The carrier blocked this sender after STOP (error ${block}); the person must text START to get texts again.`,
    });
  }
  if (marketingOff && channel === 'whatsapp' && current !== status) {
    const to = ((message['to_addresses'] as string[]) ?? [])[0];
    await callTool(context, 'consent.withdraw', {
      ...(message['contact_id'] ? { contactId: str(message['contact_id']) } : {}),
      ...(to ? { destination: { phone: to } } : {}),
      channel: 'whatsapp',
      purpose: 'marketing',
      method: 'network',
      note: 'WhatsApp reported that the person turned off marketing messages from this business (error 131050).',
    });
  }
  if (input.status === 'failed' && current !== 'failed' && (channel === 'sms' || channel === 'mms')) {
    recordUsage(context.activity, { key: `conversations:failed:${message.id}`, item: FAILED_TEXT, quantity: FAILED_FEE_EXEMPT.has(input.errorCode ?? '') ? 0 : 1, replaces: `conversations:send:${message.id}` });
  }
  context.activity.event({
    type: 'conversations.message.status',
    schemaVersion: 1,
    ...(message['contact_id'] ? { recordKind: 'contact', recordId: str(message['contact_id']) } : {}),
    data: { messageId: message.id, status, errorCode: block ?? input.errorCode ?? null, contactId: (message['contact_id'] as string | null) ?? null, channel: str(message['channel']) },
  });
  return after;
}
