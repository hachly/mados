// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { secrets } from '@mados/db';
import { DispatchPrepared, DispatchRef, DispatchSettlement, enqueueSend, type DispatchMessage } from '@mados/engine';
import { EXAMPLE_ID, hiddenKeys, holdRecords, loadFields, MOVED_SINCE, requireStaff, takeAgain, type Place } from '@mados/record-core';
import { textCharge, textItem, walletNotSent, replaceEmails } from '@mados/shared';
import { EventJobInput, kept, recordUsage, type AnyTool, type RecordVisibility, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { contactNamed, contactSeenBy, e164, event, here, invalid, phoneTool } from '../common.ts';
import { NUMBER, type NumberData, type NumberObj } from '../numbers.ts';
import { ownCarrierSender, routeTo, sendStop, senderRef, type Sender } from '../routes.ts';
import { Id } from '../schemas.ts';
import { byKey, insert, list, listWhere, load, save, type Obj, type Where } from '../store.ts';

export const TEXT_FORWARD = 'text-forward';
export const TEXT_REPLY = 'text-reply';
export const REPLY_RECEIVED = 'phone.text.reply-received';
const PURPOSE = 'informational:notification';
const SEND = 'conversations.send';
export const CODE_MASK = '******';
const CODE_SECRET = 'phone.forwarding-code';

interface ForwardData {
  userId: string;
  to: string;
  from: string;
  account?: string;
  fromId?: string;
  numberId: string;
  contactId: string | null;
  body: string;
  status: 'queued' | 'sent' | 'failed' | 'blocked' | 'unknown';
  detail: string | null;
  providerId: string | null;
  reservationId: string | null;
  units?: number;
  sentAt?: string;
  ownAccount?: boolean;
  contactName?: string;
  codeId?: string;
}

interface Choice {
  contactId: string;
  name: string;
  numberId: string;
}

interface ReplyData {
  userId: string;
  mobile: string;
  numberId: string;
  contactId: string;
  body: string;
  status: 'received' | 'sent' | 'blocked' | 'asked';
  messageId: string | null;
  name?: string;
  choices?: Choice[];
  askedAt?: string;
  via?: string;
}

const ASK_WITHIN_MS = 30 * 60_000;

const ANSWER_MAX = 20;
const CHOICE_FILLER: ReadonlySet<string> = new Set(['please', 'pls', 'plz', 'thanks', 'thank', 'you', 'thx', 'ty', 'number', 'no', 'option']);

export function choiceOf(body: string): { pick: number | null } | null {
  if (body.trim().length > ANSWER_MAX) return null;
  const numbers = body.match(/\d+/g) ?? [];
  const words = body.toLowerCase().replace(/\d+/g, ' ').split(/[^\p{L}]+/u).filter((w) => w !== '');
  return { pick: numbers.length === 1 && words.every((w) => CHOICE_FILLER.has(w)) ? Number(numbers[0]) : null };
}

async function takeReply(db: ClientBase, place: Place, where: Where, id: string): Promise<Obj<ReplyData> | null> {
  return takeAgain(db, 'The recipient of this reply is changing. Try again.', async () => {
    const before = await load<ReplyData>(db, where, TEXT_REPLY, id);
    if (!before || before.data.status !== 'received') return before;
    await holdRecords(db, place, [before.data.contactId]);
    const reply = await load<ReplyData>(db, where, TEXT_REPLY, id, { lock: true });
    return reply?.data.status === 'received' && reply.data.contactId !== before.data.contactId ? MOVED_SINCE : reply;
  });
}

interface UserSettingsData {
  userId: string;
  forwardTextsTo: string | null;
  verifiedMobile?: string | null;
}

async function forwarding(db: ClientBase, where: Where): Promise<{ userId: string; mobile: string }[]> {
  return (await list<UserSettingsData>(db, where, 'user-settings')).flatMap((s) => (s.data.forwardTextsTo && s.data.verifiedMobile === s.data.forwardTextsTo ? [{ userId: s.data.userId, mobile: s.data.forwardTextsTo }] : []));
}

export async function forwardingUser(db: ClientBase, where: Where, phone: string): Promise<string | null> {
  return (await forwarding(db, where)).find((f) => f.mobile === phone)?.userId ?? null;
}

export async function textMobile(context: ToolContext, db: ClientBase, where: Where, number: NumberObj, data: Omit<ForwardData, 'from' | 'account' | 'fromId' | 'numberId' | 'status' | 'detail' | 'providerId' | 'reservationId' | 'units' | 'codeId'>, key: string | null = null, code: string | null = null): Promise<Obj<ForwardData>> {
  const own: Sender = { kind: 'number', obj: number };
  const stop = await sendStop(db, where, own, data.to);
  const route = stop === null ? null : await routeTo(db, where, data.to, data.userId);
  const other = route !== null && route.channelAccountId !== number.id && (await sendStop(db, where, route.sender, data.to)) === null ? route : null;
  const via =
    stop === null ? { from: number.data.number, account: number.data.number, ownAccount: ownCarrierSender(own) }
    : other === null ? null
    : { from: other.number, account: other.how === 'sender-name' ? senderRef(other.channelAccountId) : other.number, fromId: other.channelAccountId, ownAccount: ownCarrierSender(other.sender) };
  const charge = textCharge(data.body, data.to, via?.from ?? null);
  const held = via === null || via.ownAccount ? null : await context.reserve(charge);
  const refused = held?.status === 'refused';
  const made = await insert<ForwardData>(context, db, where, TEXT_FORWARD, {
    ...data,
    ...(via ?? { from: number.data.number }),
    numberId: number.id,
    status: via === null || refused ? 'blocked' : 'queued',
    detail: via === null ? (stop?.reason ?? null) : refused ? walletNotSent(held.reason, null) : null,
    providerId: null,
    reservationId: held?.status === 'reserved' ? held.id : null,
    units: charge.units,
    ...(code === null ? {} : { codeId: await secrets.put(db, { purpose: CODE_SECRET, value: code }) }),
  }, { key });
  if (made.data.status === 'queued') await enqueueSend(db, { id: made.id, module: 'phone', channel: 'sms', purpose: PURPOSE, reservationId: made.data.reservationId });
  return made;
}

const READ = 'conversations.get';

async function contactNameFor(db: ClientBase, place: Place, contactId: string, visibility: RecordVisibility): Promise<string> {
  return (await contactNamed(db, place, contactId, visibility)) ?? 'A Contact';
}

async function withoutHiddenAddresses(db: ClientBase, place: Place, words: string, visibility: RecordVisibility): Promise<string> {
  const hidden = hiddenKeys(await loadFields(db, place, 'contact'), visibility);
  let out = words;
  if (hidden.has('email') || hidden.has('emails')) out = replaceEmails(out, '[hidden]', { stops: /[\s<>()"',;]/, dotted: false });
  if (hidden.has('phone') || hidden.has('phones')) out = out.replace(/\+?\d[\d ().-]{5,}\d/g, '[hidden]');
  return out;
}

export function forwardingTools(): AnyTool[] {
  const forward = phoneTool({
    name: 'phone.texts.forward',
    title: "Copy a Contact's text to Users' mobiles",
    description:
      "For Conversations, as the carrier's signed event brings a Contact's text to one of our numbers: copies it, from that number, to the mobile of each User who forwards texts (users.phone-settings.update), gets the number's texts (its own Users, or all who forward when it has none) and may read that Contact's conversation, named as that User sees the Contact (contactName is not shown). Each copy holds its price in the Wallet.",
    input: z.object({ channelAccountId: Id, messageId: Id, contactId: Id, contactName: z.string(), body: z.string() }),
    output: z.object({ forwarded: z.number().int().nonnegative() }),
    tables: ['phone.objects'],
    actionClass: 'irreversible',
    permission: { module: 'conversations', action: 'edit' },
    principals: ['provider'],
    examples: [{ channelAccountId: EXAMPLE_ID, messageId: EXAMPLE_ID, contactId: EXAMPLE_ID, contactName: 'Ada Lovelace', body: 'Is my order ready?' }],
    handler: async (input, context) => {
      const { db, place, where } = here(context);
      const number = await load<NumberData>(db, where, NUMBER, input.channelAccountId);
      if (!number || number.data.status !== 'active' || !number.data.abilities.includes('sms')) return kept(context, { forwarded: 0 });
      const assigned = number.data.userIds;
      const to = (await forwarding(db, where)).filter((f) => assigned.length === 0 || assigned.includes(f.userId));
      let forwarded = 0;
      for (const f of to) {
        const key = `${input.messageId}:${f.userId}`;
        if (await byKey(db, where, TEXT_FORWARD, key)) continue;
        const sight = await contactSeenBy(context, db, place, f.userId, input.contactId, READ);
        if (sight === null) continue;
        const name = await contactNameFor(db, place, input.contactId, sight);
        await textMobile(context, db, where, number, { userId: f.userId, to: f.mobile, contactId: input.contactId, contactName: name, body: `${name}: ${input.body}` }, key);
        forwarded++;
      }
      if (!context.activity.recorded) context.activity.keep();
      return { forwarded };
    },
  });

  const reply = phoneTool({
    name: 'phone.texts.reply',
    title: "Take a User's reply from their mobile",
    description:
      "For Conversations, as the carrier's signed event brings a text to one of our numbers from a mobile a User forwards texts to: it is that User's reply to the Contact whose text the carrier took there last from the number. It is kept, and the platform's own job sends it to the Contact as that User, through the same consent check, and tells the mobile whom it went to. When texts from more than one Contact reached the mobile in the last 30 minutes, since the User last replied from it, it is not guessed: the mobile is asked whom it is for, and the number it texts back picks the Contact. With no text to answer, the mobile is told so.",
    input: z.object({ channelAccountId: Id, from: z.string().min(1), body: z.string() }),
    output: z.object({ userId: Id.nullable(), contactId: Id.nullable() }),
    tables: ['phone.objects'],
    actionClass: 'irreversible',
    permission: { module: 'conversations', action: 'edit' },
    principals: ['provider'],
    examples: [{ channelAccountId: EXAMPLE_ID, from: '+12025550188', body: 'Yes, come by at 5' }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const mobile = e164(input.from);
      const number = await load<NumberData>(db, where, NUMBER, input.channelAccountId);
      const userId = mobile === null ? null : await forwardingUser(db, where, mobile);
      if (!number || mobile === null || userId === null) throw invalid('from', 'That phone forwards no User\'s texts here.');
      const copies = (await listWhere<ForwardData>(db, where, TEXT_FORWARD, 'to', mobile))
        .filter((f) => (f.data.fromId ?? f.data.numberId) === number.id && f.data.contactId !== null && f.data.status === 'sent')
        .sort((a, b) => (a.data.sentAt ?? '').localeCompare(b.data.sentAt ?? ''));
      const last = copies.at(-1);
      const now = context.now();
      const replies = (await listWhere<ReplyData>(db, where, TEXT_REPLY, 'mobile', mobile))
        .filter((r) => r.data.userId === userId && (r.data.via ?? r.data.numberId) === number.id)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      const answeredAt = Date.parse(replies.at(-1)?.createdAt ?? '') || 0;
      const asked = replies.filter((r) => r.data.status === 'asked' && now - Date.parse(r.data.askedAt ?? '') <= ASK_WITHIN_MS).at(-1);
      const answer = asked === undefined ? null : choiceOf(input.body);
      if (asked && answer) {
        const chosen = answer.pick === null ? undefined : asked.data.choices?.[answer.pick - 1];
        if (chosen) {
          await save(context, db, asked, { ...asked.data, status: 'received', contactId: chosen.contactId, numberId: chosen.numberId, name: chosen.name });
          event(context, REPLY_RECEIVED, { replyId: asked.id }, asked.id);
          return { userId, contactId: chosen.contactId };
        }
        const shown = asked.data.choices ?? [];
        await textMobile(context, db, where, number, { userId, to: mobile, contactId: null, body: `Not sent: that is not one of the choices. Who is it for? Reply ${shown.map((c, i) => `${i + 1} for ${c.name}`).join(', ')}.` });
        return { userId, contactId: null };
      }
      if (!last?.data.contactId) {
        await textMobile(context, db, where, number, { userId, to: mobile, contactId: null, body: 'Not sent: no text from a Contact has come to you from this number yet, so there is no one to reply to.' });
        return { userId, contactId: null };
      }
      const choices: Choice[] = [];
      for (const f of [...copies].reverse()) {
        const at = Date.parse(f.data.sentAt ?? '');
        if (f.data.contactId === null || !(at > answeredAt) || now - at > ASK_WITHIN_MS || choices.some((c) => c.contactId === f.data.contactId)) continue;
        choices.push({ contactId: f.data.contactId, name: f.data.contactName ?? 'a Contact', numberId: f.data.numberId });
      }
      if (choices.length > 1) {
        const shown = choices.slice(0, 9);
        await insert<ReplyData>(context, db, where, TEXT_REPLY, { userId, mobile, numberId: last.data.numberId, contactId: last.data.contactId, body: input.body, status: 'asked', messageId: null, choices: shown, askedAt: new Date(now).toISOString(), via: number.id });
        await textMobile(context, db, where, number, { userId, to: mobile, contactId: null, body: `Not sent yet: texts from more than one Contact came to you. Who is it for? Reply ${shown.map((c, i) => `${i + 1} for ${c.name}`).join(', ')}.` });
        return { userId, contactId: null };
      }
      const made = await insert<ReplyData>(context, db, where, TEXT_REPLY, { userId, mobile, numberId: last.data.numberId, contactId: last.data.contactId, body: input.body, status: 'received', messageId: null, via: number.id, ...(last.data.contactName === undefined ? {} : { name: last.data.contactName }) });
      event(context, REPLY_RECEIVED, { replyId: made.id }, made.id);
      return { userId, contactId: last.data.contactId };
    },
  });

  const send = phoneTool({
    name: 'phone.texts.reply.send',
    title: "Send a User's reply from their mobile",
    description:
      "The platform's own job: sends a reply a User texted from the mobile their texts are forwarded to, to the Contact it answers, from the number, as that User, through conversations.send and its checks, only while that User's own rights let them send to that Contact, and tells the mobile whom it went to. A reply stopped is explained to the mobile, with no address their Role hides.",
    input: EventJobInput,
    output: z.object({ sent: z.boolean(), reason: z.string().nullable() }),
    tables: ['phone.objects', 'messages', 'message_dispatches'],
    actionClass: 'irreversible',
    permission: { module: 'conversations', action: 'view' },
    principals: ['system'],
    onEvents: [REPLY_RECEIVED],
    platformCalls: [SEND],
    examples: [{ eventId: EXAMPLE_ID, type: REPLY_RECEIVED, recordKind: 'text', recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, place, where } = here(context);
      const reply = input.recordId === null ? null : await takeReply(db, place, where, input.recordId);
      if (!reply || reply.data.status !== 'received') return kept(context, { sent: false, reason: 'The reply is gone or was sent already.' });
      const number = await load<NumberData>(db, where, NUMBER, reply.data.numberId);
      const staff = await requireStaff(db, place, reply.data.userId, 'userId').then(() => true, () => false);
      const sight = staff ? await contactSeenBy(context, db, place, reply.data.userId, reply.data.contactId, SEND) : null;
      const sent = sight === null ? null : await context.tools.call(SEND, { contactId: reply.data.contactId, channel: 'sms', channelAccountId: reply.data.numberId, body: reply.data.body, asUser: reply.data.userId });
      const message = sent?.ok ? (sent.data as { id: string; status: string; statusDetail: string | null }) : null;
      const why =
        !staff ? 'You no longer work in this Sub-account.'
        : sent === null ? 'Your Role no longer lets you send messages to this Contact.'
        : !sent.ok ? sent.error.message
        : message?.status === 'blocked' ? (message.statusDetail ?? 'The send was stopped.')
        : null;
      await save(context, db, reply, { ...reply.data, status: why === null ? 'sent' : 'blocked', messageId: message?.id ?? null });
      if (number) {
        const told = why === null || sight === null ? why : await withoutHiddenAddresses(db, place, why, sight);
        await textMobile(context, db, where, number, { userId: reply.data.userId, to: reply.data.mobile, contactId: null, body: told === null ? `Sent to ${reply.data.name ?? 'the Contact'}.` : `Your reply was not sent. ${told}` });
      }
      return { sent: why === null, reason: why };
    },
  });

  const prepare = phoneTool({
    name: 'phone.dispatch.prepare',
    title: "Prepare a text to a User's mobile to go",
    description: "For the dispatcher only: a text queued to a User's mobile (a Contact's text forwarded there, or a notice), as it leaves for the carrier. One no longer queued says so instead.",
    input: DispatchRef,
    output: DispatchPrepared,
    tables: [],
    actionClass: 'read',
    permission: { module: 'conversations', action: 'view' },
    principals: ['system'],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const text = await load<ForwardData>(db, where, TEXT_FORWARD, input.id);
      if (!text) return { dispatch: { gone: { reason: 'The text is gone.' } } };
      if (text.data.status !== 'queued') return { dispatch: { gone: { reason: `The text is ${text.data.status}.` } } };
      const code = text.data.codeId === undefined ? null : await secrets.get(db, text.data.codeId, CODE_SECRET);
      if (text.data.codeId !== undefined && code === null) return { dispatch: { gone: { reason: 'The code is gone.' } } };
      const body = code === null ? text.data.body : text.data.body.replace(CODE_MASK, code);
      const send: DispatchMessage = { channel: 'sms', to: text.data.to, body, from: text.data.from, account: text.data.account ?? text.data.from };
      const charge = text.data.ownAccount === true ? { none: "sent over the Sub-account's own carrier account" } : textCharge(text.data.body, text.data.to, text.data.from);
      const consent = code === null ? { none: "a text to the Sub-account's own User's mobile, about their work" } : { channel: 'sms', purpose: 'informational:verification', checks: [{ destination: { phone: text.data.to } }] };
      return { dispatch: { send, consent, charge } };
    },
  });

  const settle = phoneTool({
    name: 'phone.dispatch.settle',
    title: "Record what became of a text to a User's mobile",
    description: "For the dispatcher only: what the carrier answered when a text to a User's mobile was handed over, recorded on it and charged to the Wallet once sent.",
    input: DispatchSettlement,
    output: z.object({ id: z.uuid(), status: z.string() }),
    tables: ['phone.objects'],
    actionClass: 'irreversible',
    permission: { module: 'conversations', action: 'view' },
    principals: ['system'],
    examples: [{ id: EXAMPLE_ID, outcome: 'sent', providerId: 'SM0001' }],
    handler: async (input, context) => {
      const { db, where } = here(context);
      const text = await load<ForwardData>(db, where, TEXT_FORWARD, input.id, { lock: true });
      if (!text) return { id: input.id, status: 'gone' };
      const status: ForwardData['status'] =
        input.outcome === 'sent' ? 'sent' : input.outcome === 'unknown' ? 'unknown' : input.outcome === 'stopped' && input.status === 'blocked' ? 'blocked' : 'failed';
      const detail =
        input.outcome === 'sent' ? null : (input.reason ?? (input.outcome === 'unknown' ? 'We cannot tell whether it reached the carrier, so it is not sent again.' : 'Not sent: it could not be handed to the carrier.'));
      const next = { ...text.data, status, detail, providerId: input.providerId ?? text.data.providerId, ...(input.outcome === 'sent' ? { sentAt: text.data.sentAt ?? new Date(context.now()).toISOString() } : {}) };
      if (JSON.stringify(next) !== JSON.stringify(text.data)) await save(context, db, text, next);
      else context.activity.keep();
      if (text.data.codeId !== undefined) await secrets.delete(db, text.data.codeId);
      const sent = input.outcome === 'sent';
      const reservationId = input.reservationId ?? text.data.reservationId ?? undefined;
      if (sent || (reservationId !== undefined && input.outcome !== 'unknown')) {
        recordUsage(context.activity, {
          key: `phone:text:${text.id}`,
          item: textItem(text.data.to),
          quantity: sent ? (text.data.units ?? textCharge(text.data.body, text.data.to, text.data.from).units) : 0,
          ...(reservationId === undefined ? {} : { reservationId }),
          ...(input.providerId === undefined ? {} : { providerRef: input.providerId }),
          ...(text.data.ownAccount === true ? { ownAccount: true as const } : {}),
        });
      }
      return { id: text.id, status };
    },
  });

  return [forward, reply, send, prepare, settle];
}
