// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { AGENT_PRINCIPALS, EXAMPLE_ID, Id, MOVED_SINCE, PLAN_ROOM_CHECK, PRINCIPALS, applyValues, canSee, checkRequired, dbOf, ensureTags, findRecords, forbidden, hiddenKindModule, holdRecords, seenIds, invalid, kept, lockOwnerChange, lockRecords, lockRoom, notFound, phoneCountry, placeOf, planRoom, recordLines, recordTool, rememberVisitorFields, requireStaff, requirePlanRoom, saveStates, stateOf, tagNames, takeAgain, unseenIds, requireRight, type Place } from '@mados/record-core';
import { rightInWords, bigWholeNumber, platformField, ToolError, type AnyTool } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { addContact, checkNewValues, CONTACT_CREATE_TABLES, linkToCompanies, fieldsFor, logNewTag, matchedContact, newTyped, refuseNoValue, replayedContact, saveContact, valuesOf, visibleContact } from '../contact.ts';
import { holders, limitAgentDeletes, loadSettings, lockValues, refuseDuplicates } from '../rules.ts';
import { Addresses, Attribution, Contact, DND_CHANNELS, Holders, ContactType, Handle, NewValues, PostalAddress, ValueInput, type PhoneLookup } from '../schemas.ts';

const PHONE_LOOKUPS = 'phone-lookups.list';
import { KIND, describeTyped, handleKey, loadRows, nameOf, readContact, refuseHidden, typedOf, withoutHidden, type Typed } from '../store.ts';
import { checkedAddress, checkedDate, checkedList, checkedTimeZone, checkedValue, normalise, primaryOf, text, withAdded, withPrimary, type ValueKind } from '../values.ts';
import { databaseNow } from '@mados/db';

const CONTACTS = 'contacts';
const ADDRESS_READERS = ['conversations.send', 'conversations.messages.retry', 'email.send', 'email.retry', 'calls.start', 'voicemail-drops.send', 'consent.check', 'consent.dispatch.check', 'ad-conversions.send', 'ad-conversions.capture', 'ad-conversions.retry'];
const valuePath = (kind: ValueKind) => kind;
const valueKey = (v: { kind: string; value: string }) => `${v.kind}:${v.value}`;
const UPSERT_MOVING = 'The Contact with this email, phone or handle was being merged or changed while this was sent, and nothing was changed. Send it again.';
const UPDATE_MOVING = "The Contact's emails or phones were being changed while this was saved, and nothing was changed. Send it again.";
const RESTORE_MOVING = "The Contact's emails or phones were being changed while it was restored, and nothing was changed. Restore it again.";

const blankName = (value: string | null) => value === null || value.trim() === '';
const noFirstName = (t: Pick<Typed, 'firstName' | 'handles'>) => blankName(t.firstName) || t.handles.some((h) => h.value === t.firstName);

function namedValues(
  input: { email?: string | undefined; phone?: string | undefined; emails?: readonly { value: string }[] | undefined; phones?: readonly { value: string }[] | undefined },
  country: string,
): { kind: ValueKind; value: string }[] {
  const out: { kind: ValueKind; value: string }[] = [];
  for (const kind of ['email', 'phone'] as const) {
    const listed = (kind === 'email' ? input.emails : input.phones) ?? [];
    const single = text(input[kind]);
    for (const raw of [...listed.map((v) => v.value), ...(single === null ? [] : [single])]) {
      const value = normalise(kind, raw, country);
      if (value !== null) out.push({ kind, value });
    }
  }
  return out;
}

async function lockAtOnce(db: ClientBase, place: Place, id: string): Promise<boolean> {
  await db.query('SAVEPOINT upsert_fill');
  try {
    await db.query('SELECT id FROM records WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR NO KEY UPDATE NOWAIT', [place.subAccountId, place.accountId, id]);
    await db.query('SELECT id FROM contacts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE NOWAIT', [place.subAccountId, place.accountId, id]);
  } catch (error) {
    await db.query('ROLLBACK TO SAVEPOINT upsert_fill');
    await db.query('RELEASE SAVEPOINT upsert_fill');
    if ((error as { code?: unknown }).code === '55P03') return false;
    throw error;
  }
  await db.query('RELEASE SAVEPOINT upsert_fill');
  return true;
}

export function coreTools(): AnyTool[] {
  const create = recordTool({
    name: 'contacts.create',
    title: 'Add a Contact',
    description:
      "Use this to add a Contact with a name, an email or a phone (at least one of them). When the Sub-account doesn't allow duplicates, an email or phone another Contact already has is refused.",
    input: z.object({
      ...NewValues,
      emails: z.array(ValueInput).max(20).optional().describe('All email addresses with labels and primary, instead of email.'),
      phones: z.array(ValueInput).max(20).optional().describe('All phone numbers with labels and primary, instead of phone.'),
      dnd: z.array(z.enum(DND_CHANNELS)).optional().describe('Channels on which to block outbound contact from creation.'),
      tags: z.array(z.string()).optional(),
      ownerId: Id.optional(),
    }),
    output: Contact,
    answerReplay: (saved, context) => replayedContact(context, saved),
    tables: CONTACT_CREATE_TABLES,
    actionClass: 'reversible',
    permission: { module: CONTACTS, action: 'create' },
    includes: [PLAN_ROOM_CHECK],
    examples: [
      { firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com', phone: '+12025550143' },
      { firstName: 'Bob', phone: '(202) 555-0199', type: 'customer', city: 'Paris', tags: ['vip'] },
    ],
    mcp: { core: true },
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      refuseHidden(input, (await fieldsFor(context, db, place)).hidden);
      const typed = newTyped(input, '', await phoneCountry(db, place));
      if (input.ownerId !== undefined) await requireStaff(db, place, input.ownerId, 'ownerId');
      await refuseDuplicates(context, db, place, valuesOf(typed, valuePath), []);
      const id = await addContact(context, db, place, typed, { ownerId: input.ownerId ?? null, tags: input.tags, fields: input.fields });
      await linkToCompanies(context, [id]);
      return readContact(db, place, id, context.visibility);
    },
  });

  const get = recordTool({
    name: 'contacts.get',
    title: 'Read a Contact',
    description: 'Use this to read one Contact by its id (from contacts_list or records_search): its name, emails, phones, owner, followers, tags and custom fields.',
    input: z.object({ id: Id }),
    output: Contact,
    tables: [],
    actionClass: 'read',
    permission: { module: CONTACTS, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    mcp: { core: true },
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await visibleContact(context, place, input.id);
      const contact = await readContact(db, place, input.id, context.visibility);
      const phones = contact.phones ?? [];
      if (phones.length === 0) return contact;
      const looked = await context.tools.call(PHONE_LOOKUPS, { phones: phones.map((p) => p.value) });
      const lookups = looked.ok ? ((looked.data as { lookups?: z.output<typeof PhoneLookup>[] }).lookups ?? []) : [];
      return { ...contact, phones: phones.map((p) => ({ ...p, lookup: lookups.find((l) => l.phone === p.value) ?? null })) };
    },
  });

  const addresses = recordTool({
    name: 'contacts.addresses.get',
    title: "Read a Contact's addresses for a send",
    description:
      "A Contact's emails, phones, Channel handles, Do Not Disturb, postal address and time zone, for a tool that sends to them or checks their consent; it runs only inside those tools, and they never show the values to their caller. A Contact the caller may not see, or in the trash, is not found, as on contacts.get.",
    input: z.object({ id: Id }),
    output: Addresses,
    tables: [],
    actionClass: 'read',
    permission: { module: CONTACTS, action: 'view' },
    principals: AGENT_PRINCIPALS,
    nestedIn: [...ADDRESS_READERS, 'calls.native-dial.place'],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const { record, row } = await visibleContact(context, placeOf(context.tenant), input.id);
      return {
        id: record.id,
        email: row.email,
        phone: row.phone,
        emails: row.emails,
        phones: row.phones,
        handles: row.handles,
        dnd: row.dnd as z.input<typeof Addresses>['dnd'],
        address: row.address,
        timeZone: row.timeZone,
      };
    },
  });

  const addressesMany = recordTool({
    name: 'contacts.addresses.list',
    title: "Read many Contacts' addresses for a check",
    description:
      "As contacts.addresses.get, for up to 1,000 Contacts at once: each one's emails, phones, Channel handles, Do Not Disturb, postal address and time zone, for a tool that checks their consent; it runs only inside those tools. A Contact the caller may not see, or in the trash, is left out, as contacts.get would not find it.",
    input: z.object({ ids: z.array(Id).min(1).max(1000) }),
    output: z.object({ contacts: z.array(Addresses) }),
    tables: [],
    actionClass: 'read',
    permission: { module: CONTACTS, action: 'view' },
    principals: AGENT_PRINCIPALS,
    nestedIn: ['consent.check.many'],
    examples: [{ ids: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const hidden = await hiddenKindModule(context, place, KIND);
      if (hidden !== null) throw forbidden(`Your Role does not allow you to ${rightInWords(hidden, 'view')}.`);
      const found = await findRecords(dbOf(context), place, [...new Set(input.ids)]);
      const live = [...found.values()].filter((r) => r.kind === KIND && r.deletedAt === null);
      const seen = await seenIds(context, place, live);
      const rows = await loadRows(dbOf(context), place, [...seen]);
      const contacts = [];
      for (const id of new Set(input.ids)) {
        const row = seen.has(id) ? rows.get(id) : undefined;
        if (!row || row.erasedAt !== null) continue;
        contacts.push({ id, email: row.email, phone: row.phone, emails: row.emails, phones: row.phones, handles: row.handles, dnd: row.dnd as z.input<typeof Addresses>['dnd'], address: row.address, timeZone: row.timeZone });
      }
      return { contacts };
    },
  });

  const holdersOf = recordTool({
    name: 'contacts.holders.find',
    title: 'Find the Contacts holding an address for a send',
    description:
      "The live Contacts holding an email or a phone (oldest first, at most 50), each with its Do Not Disturb and whether the caller may see it, and contactId: the one Contact holding it, when there is exactly one and the caller may see it (else null). For a tool that sends to an address or checks its consent; it runs only inside those tools, and they never show it to their caller. A phone without a country code takes the Sub-account's country.",
    input: z.object({ phone: z.string().trim().min(1).max(64).optional(), email: z.string().trim().min(1).max(320).optional() }),
    output: Holders,
    tables: [],
    actionClass: 'read',
    permission: { module: CONTACTS, action: 'view' },
    principals: AGENT_PRINCIPALS,
    nestedIn: ADDRESS_READERS,
    examples: [{ phone: '+12025550143' }, { email: 'ada@example.com' }],
    handler: async (input, context) => {
      if ((input.phone === undefined) === (input.email === undefined)) throw invalid(input.phone === undefined ? 'phone' : 'email', 'Give a phone or an email, one of them.');
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const kind: ValueKind = input.phone === undefined ? 'email' : 'phone';
      const value = kind === 'phone' ? checkedValue('phone', input.phone ?? '', 'phone', await phoneCountry(db, place)) : checkedValue('email', input.email ?? '', 'email');
      const ids = ((await holders(db, place, [{ kind, value }])).get(`${kind}:${value}`) ?? []).slice(0, 50);
      const rows = await loadRows(db, place, ids);
      const live = ids.filter((id) => rows.get(id)?.erasedAt === null);
      const hidden = await unseenIds(context, place, live);
      const found = live.map((id) => ({ id, dnd: (rows.get(id)?.dnd ?? []) as z.input<typeof Holders>['holders'][number]['dnd'], seen: !hidden.has(id) }));
      const sole = found.length === 1 ? found[0] : undefined;
      return { holders: found, contactId: sole !== undefined && sole.seen ? sole.id : null };
    },
  });

  const update = recordTool({
    name: 'contacts.update',
    title: 'Edit a Contact',
    description:
      "Use this to change a Contact's name, emails, phones, type or custom fields (id from contacts_list). email and phone replace only the primary value; emails and phones replace the whole list.",
    input: z.object({
      id: Id,
      version: bigWholeNumber().optional().describe('The version you saw; a newer stored version refuses the save.'),
      firstName: z.string().trim().max(200).optional(),
      lastName: z.string().max(200).nullable().optional(),
      email: z.string().max(320).optional().describe('Replaces the primary email.'),
      phone: z.string().max(40).optional().describe('Replaces the primary phone.'),
      emails: z.array(ValueInput).max(20).optional(),
      phones: z.array(ValueInput).max(20).optional(),
      type: z.string().optional().describe('lead or customer'),
      city: z.string().max(200).nullable().optional(),
      companyName: z.string().max(200).nullable().optional(),
      dateOfBirth: z.string().nullable().optional(),
      photoFileId: Id.nullable().optional().describe("One of the Contact's own files, from records.files.upload."),
      address: PostalAddress.nullable().optional(),
      timeZone: z.string().nullable().optional(),
      source: z.string().max(200).nullable().optional(),
      fields: z.record(z.string(), z.unknown()).optional().describe('Custom field values by key; null clears one.'),
    }),
    output: Contact,
    answerReplay: (saved, context) => replayedContact(context, saved),
    tables: ['records', 'contacts', 'contact_values', 'record_state', 'custom_field_index'],
    actionClass: 'reversible',
    permission: { module: CONTACTS, action: 'edit' },
    principals: AGENT_PRINCIPALS,
    examples: [{ id: EXAMPLE_ID, city: 'Paris' }, { id: EXAMPLE_ID, type: 'customer' }],
    mcp: { core: true },
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const settings = await loadSettings(db, place);
      const country = await phoneCountry(db, place);
      const named = settings.duplicates === 'not-allowed' ? namedValues(input, country) : [];
      const current = await takeAgain(db, UPDATE_MOVING, async () => {
        const unlocked = named.length === 0 ? undefined : (await loadRows(db, place, [input.id])).get(input.id);
        const had = new Set(unlocked === undefined ? [] : valuesOf(unlocked, valuePath).map(valueKey));
        const fresh = named.filter((v) => !had.has(valueKey(v)));
        await lockValues(db, place, fresh);
        const taken = await visibleContact(context, place, input.id, { lock: true });
        const has = new Set(valuesOf(taken.row, valuePath).map(valueKey));
        const locked = new Set(fresh.map(valueKey));
        return named.some((v) => !has.has(valueKey(v)) && !locked.has(valueKey(v))) ? MOVED_SINCE : taken;
      });
      const { record, row } = current;
      const { hidden } = await fieldsFor(context, db, place);
      refuseHidden(input, hidden);
      if (input.version !== undefined && input.version !== record.version) {
        throw invalid(
          'version',
          `${nameOf(withoutHidden(typedOf(row), hidden)) || 'The Contact'} was changed since version ${input.version}: it is now version ${record.version}, with ${describeTyped(typedOf(row), hidden)}. Read it again and save your change on top.`,
        );
      }
      const next: Typed = typedOf(row);
      if (input.firstName !== undefined) next.firstName = input.firstName === '' ? null : input.firstName;
      if (input.lastName !== undefined) next.lastName = text(input.lastName);
      if (input.type !== undefined) {
        const type = ContactType.safeParse(input.type);
        if (!type.success) throw invalid('type', `"${input.type}" is not a type; a Contact is a lead or a customer.`);
        next.type = type.data;
      }
      if (input.city !== undefined) next.city = text(input.city);
      if (input.companyName !== undefined) next.companyName = text(input.companyName);
      if (input.source !== undefined) next.source = text(input.source);
      if (input.dateOfBirth !== undefined) {
        const dob = text(input.dateOfBirth);
        next.dateOfBirth = dob === null ? null : checkedDate(dob, 'dateOfBirth');
      }
      if (input.timeZone !== undefined) {
        const zone = text(input.timeZone);
        next.timeZone = zone === null ? null : checkedTimeZone(zone, 'timeZone');
      }
      if (input.address !== undefined) next.address = input.address === null ? null : checkedAddress(input.address, 'address');
      if (input.photoFileId !== undefined) {
        if (input.photoFileId !== null) {
          const file = await db.query(
            `SELECT 1 FROM record_files WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND record_id = $4 AND deleted_at IS NULL`,
            [place.subAccountId, place.accountId, input.photoFileId, record.id],
          );
          if (file.rowCount === 0) throw invalid('photoFileId', `There is no file ${input.photoFileId} on ${nameOf(row)}; upload it with records.files.upload first.`);
        }
        next.photoFileId = input.photoFileId;
      }
      const paths = new Map<string, string>();
      for (const kind of ['email', 'phone'] as const) {
        const list = kind === 'email' ? input.emails : input.phones;
        const key = kind === 'email' ? 'emails' : 'phones';
        if (list !== undefined) {
          next[key] = checkedList(kind, list, row[key], key, country);
          next[key].forEach((v, i) => paths.set(`${kind}:${v.value}`, `${key}.${i}.value`));
        }
        const single = input[kind];
        if (single !== undefined) {
          const value = text(single);
          if (value === null) next[key] = next[key].filter((v) => !v.primary).map((v, i) => ({ ...v, primary: i === 0 }));
          else {
            const checked = checkedValue(kind, value, kind, country);
            next[key] = withPrimary(next[key], checked);
            paths.set(`${kind}:${checked}`, kind);
          }
        }
      }
      next.email = primaryOf(next.emails);
      next.phone = primaryOf(next.phones);
      refuseNoValue(next);
      await checkNewValues(context, db, place, row, next, (kind, i) => paths.get(`${kind}:${(kind === 'email' ? next.emails : next.phones)[i]?.value ?? ''}`) ?? kind, [record.id], settings);

      const { defs } = await fieldsFor(context, db, place);
      const shared = stateOf(record);
      if (input.fields !== undefined) {
        shared.fields = applyValues(defs, record.fields, input.fields, hidden);
        checkRequired(defs, shared.fields, 'fields', record.fields);
      }
      const version = await saveContact(context, db, place, current, next, shared, defs);
      const saved = await readContact(db, place, record.id, context.visibility);
      if (context.visitorFieldKeys) await rememberVisitorFields(db, place, saved, context.visitorFieldKeys);
      if (version === null) return kept(context, saved);
      context.activity.event({ type: 'contacts.updated', schemaVersion: 1, recordKind: KIND, recordId: record.id, data: { contactId: record.id } });
      return saved;
    },
  });

  const upsert = recordTool({
    name: 'contacts.upsert',
    title: 'Add or update a Contact by email, phone or Channel handle',
    description:
      "Finds the Contact holding the email or phone, in the Sub-account's matching order, then the Channel handle, and updates it; adds a new Contact when none matches. A handle alone (a Telegram username, a live-chat visitor) is enough for a Contact a message makes. Empty values never blank stored ones, tags are added, not replaced, and a value another Contact holds is left out and named in skipped. A visitor's page changes no Contact it matches, unless it updates what it matches (a form, updatesMatched): then only an email or phone the Contact lacks is added, never one it has. A page that keeps what it matches and passes fillBlankName gives the Contact a first or last name given where it has none, never over one it has, and keeps its source; a page that knows the Contact from a link made for them names it by contactId instead of matching, and fills its blank address and city too: only at once, while another call has the Contact, unless the page holds no rows of its own (holdsNoRows), which waits for it so the name always lands. With blanksOnly a Contact it matches takes a name, city or company only where it has none, and keeps its source.",
    input: z.object({
      ...NewValues,
      firstName: z.string().max(200).optional(),
      tags: z.array(z.string()).optional(),
      handle: Handle.optional().describe("A Channel's own id for the Contact, matched after the email and phone."),
      updatesMatched: z.boolean().optional(),
      attribution: Attribution.partial().optional(),
      unproven: z.boolean().optional(),
      fillBlankName: z.boolean().optional(),
      contactId: platformField(Id).optional(),
      holdsNoRows: z.boolean().optional(),
      blanksOnly: z.boolean().optional(),
    }),
    output: z.object({ result: z.enum(['created', 'updated']), contact: Contact, skipped: z.array(z.object({ field: z.string(), heldBy: Id })) }),
    answerReplay: async (saved, context) => ({ ...saved, contact: await replayedContact(context, saved.contact) }),
    tables: ['records', 'contacts', 'contact_values', 'record_state', 'record_tags', 'tags', 'custom_field_index'],
    actionClass: 'reversible',
    permission: { module: CONTACTS, action: 'create' },
    includes: [PLAN_ROOM_CHECK],
    examples: [{ email: 'cy@example.com', firstName: 'Cy' }, { phone: '+12025550123', tags: ['webinar'] }, { handle: { channel: 'telegram', value: 'cy_tg' } }],
    principals: [...PRINCIPALS, 'provider', 'visitor'],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const visitor = context.tenant.principal.kind === 'visitor';
      if (visitor && (context.via ?? []).length === 0) throw forbidden('A visitor adds a Contact only through a page that books or signs them up.');
      refuseHidden(input, (await fieldsFor(context, db, place)).hidden);
      const given: Partial<Record<ValueKind | 'handle', string>> = {};
      const country = await phoneCountry(db, place);
      for (const kind of ['email', 'phone'] as const) {
        const value = text(input[kind]);
        if (value !== null) given[kind] = checkedValue(kind, value, kind, country);
      }
      const handle = input.handle;
      if (handle !== undefined) given.handle = handleKey(handle);
      const byId = visitor && input.updatesMatched !== true && input.fillBlankName === true ? input.contactId : undefined;
      if (byId !== undefined) {
        const record = (await findRecords(db, place, [byId])).get(byId);
        if (!record || record.kind !== KIND || record.deletedAt !== null) throw notFound();
      }
      if (byId === undefined && given.email === undefined && given.phone === undefined && handle === undefined) {
        const message = 'An upsert matches by email, phone or Channel handle: give one.';
        throw new ToolError({ code: 'invalid_input', message, fields: [{ path: 'email', message }, { path: 'phone', message }, { path: 'handle', message }] });
      }
      const settings = await loadSettings(db, place);
      const order: (ValueKind | 'handle')[] = [...(settings.matchFirst === 'email' ? (['email', 'phone'] as const) : (['phone', 'email'] as const)), 'handle'];
      const values = order.flatMap((kind) => (given[kind] ? [{ kind, value: given[kind] }] : []));
      await lockValues(db, place, values);
      const matching = async () => {
        const held = await holders(db, place, values);
        if (byId !== undefined) return { held, matchId: byId };
        for (const kind of order) {
          const value = given[kind];
          const ids = value === undefined ? [] : (held.get(`${kind}:${value}`) ?? []);
          const records = await findRecords(db, place, ids);
          const seen = ids.find((id) => {
            const r = records.get(id);
            return r !== undefined && (visitor || canSee(context, r));
          });
          if (seen) return { held, matchId: seen };
        }
        return { held, matchId: null };
      };
      const keeps = visitor && input.updatesMatched !== true;
      const fillBlank = keeps && input.fillBlankName === true;
      const fillWaiting = fillBlank && input.holdsNoRows === true;
      const firstName = text(input.firstName);
      const lastName = text(input.lastName);
      const address = byId === undefined ? undefined : input.address;
      const city = byId === undefined ? null : text(input.city);
      const fillsBlank = async (id: string) => {
        const row = (await loadRows(db, place, [id])).get(id);
        return row !== undefined && ((firstName !== null && noFirstName(row)) || (lastName !== null && blankName(row.lastName)) || (address !== undefined && row.address === null) || (city !== null && blankName(row.city)));
      };
      let waited = false;
      const { held, matchId, locked } = await takeAgain(db, UPSERT_MOVING, async () => {
        const before = await matching();
        let locked = !keeps;
        if (before.matchId !== null) {
          if (!keeps) await lockRecords(db, place, [before.matchId]);
          else if (fillBlank && (firstName !== null || lastName !== null || address !== undefined || city !== null) && (await fillsBlank(before.matchId))) {
            if (fillWaiting) {
              await lockRecords(db, place, [before.matchId]);
              locked = true;
            } else locked = await lockAtOnce(db, place, before.matchId);
            if (!locked) {
              await holdRecords(db, place, [before.matchId]);
              if (!waited) {
                waited = true;
                return MOVED_SINCE;
              }
            }
          } else await holdRecords(db, place, [before.matchId]);
        }
        const after = await matching();
        return after.matchId === before.matchId ? { ...after, locked } : MOVED_SINCE;
      });
      const namesOnly = keeps && matchId !== null && locked;

      if (keeps && matchId !== null && !locked) {
        context.activity.event({ type: 'contacts.upserted', schemaVersion: 1, recordKind: KIND, recordId: matchId, data: { contactId: matchId, result: 'matched' } });
        return { result: 'updated' as const, contact: await readContact(db, place, matchId, context.visibility), skipped: [] };
      }
      if (matchId === null) {
        const byHandle = handle !== undefined && !/^\d+$/.test(handle.value) ? handle.value : '';
        const typed = newTyped({ ...input, firstName: text(input.firstName) ?? (given.email === undefined && given.phone === undefined ? byHandle : '') }, '', country);
        await refuseDuplicates(context, db, place, valuesOf(typed, valuePath), [], settings);
        const id = await addContact(context, db, place, typed, { tags: input.tags, fields: input.fields, attribution: input.attribution });
        await linkToCompanies(context, [id]);
        return { result: 'created' as const, contact: await readContact(db, place, id, context.visibility), skipped: [] };
      }

      await requireRight(context, place, CONTACTS, 'edit', 'updating a matching Contact');
      const current = visitor ? await matchedContact(context, place, matchId) : await visibleContact(context, place, matchId, { lock: true });
      const { record, row } = current;
      const next = typedOf(row);
      const unproven = visitor || input.unproven === true || context.tenant.principal.kind === 'live-ai-agent';
      if (namesOnly) {
        if (firstName !== null && noFirstName(next)) next.firstName = firstName;
        if (lastName !== null && blankName(next.lastName)) next.lastName = lastName;
        if (address !== undefined && next.address === null) next.address = checkedAddress(address, 'address');
        if (city !== null && blankName(next.city)) next.city = city;
        const { defs } = await fieldsFor(context, db, place);
        const saved = await saveContact(context, db, place, current, next, stateOf(record), defs);
        context.activity.event({ type: 'contacts.upserted', schemaVersion: 1, recordKind: KIND, recordId: record.id, data: { contactId: record.id, result: saved === null ? 'matched' : 'updated' } });
        return { result: 'updated' as const, contact: await readContact(db, place, record.id, context.visibility), skipped: [] };
      }
      const blanksOnly = input.blanksOnly === true;
      const set = <K extends 'firstName' | 'lastName' | 'city' | 'companyName' | 'source'>(key: K, value: string | undefined) => {
        const t = text(value);
        if (t === null) return;
        if (blanksOnly && !(key === 'firstName' ? noFirstName(next) : blankName(next[key]))) return;
        next[key] = t;
      };
      set('firstName', input.firstName);
      set('lastName', input.lastName);
      set('city', input.city);
      set('companyName', input.companyName);
      if (!blanksOnly && (!unproven || next.source === null || next.source === '')) set('source', input.source);
      if (input.type !== undefined) next.type = input.type;
      const dob = text(input.dateOfBirth);
      if (dob !== null) next.dateOfBirth = checkedDate(dob, 'dateOfBirth');
      const zone = text(input.timeZone);
      if (zone !== null) next.timeZone = checkedTimeZone(zone, 'timeZone');
      if (input.address !== undefined) next.address = checkedAddress(input.address, 'address');
      const skipped: { field: string; heldBy: string }[] = [];
      for (const kind of ['email', 'phone'] as const) {
        const value = given[kind];
        if (value === undefined) continue;
        const key = kind === 'email' ? 'emails' : 'phones';
        if (next[key].some((v) => v.value === value)) continue;
        if (unproven && next[key].length > 0) continue;
        const others = (held.get(`${kind}:${value}`) ?? []).filter((id) => id !== record.id);
        if (others.length > 0) {
          const records = await findRecords(db, place, others);
          const seen = others.find((id) => {
            const r = records.get(id);
            return r !== undefined && canSee(context, r);
          });
          if (seen && !unproven) skipped.push({ field: kind, heldBy: seen });
          continue;
        }
        next[key] = withAdded(next[key], value);
      }
      if (!unproven && handle !== undefined && given.handle !== undefined && !next.handles.some((h) => handleKey(h) === given.handle)) {
        const others = (held.get(`handle:${given.handle}`) ?? []).filter((id) => id !== record.id);
        if (others.length === 0) next.handles = [...next.handles, { channel: handle.channel, value: handle.value }];
        else {
          const records = await findRecords(db, place, others);
          const seen = others.find((id) => {
            const r = records.get(id);
            return r !== undefined && canSee(context, r);
          });
          if (seen) skipped.push({ field: 'handle', heldBy: seen });
        }
      }
      next.email = primaryOf(next.emails);
      next.phone = primaryOf(next.phones);

      const { defs, hidden } = await fieldsFor(context, db, place);
      const shared = stateOf(record);
      const filled = Object.fromEntries(Object.entries(input.fields ?? {}).filter(([, v]) => v !== null && v !== undefined && v !== ''));
      shared.fields = applyValues(defs, record.fields, filled, hidden);
      checkRequired(defs, shared.fields, 'fields', record.fields);
      const names = tagNames(input.tags ?? []);
      if (names.length) {
        const tags = await ensureTags(db, place, names, (tag) => logNewTag(context, tag));
        shared.tagIds = [...new Set([...shared.tagIds, ...tags.map((t) => t.id)])].sort();
      }
      const saved = await saveContact(context, db, place, current, next, shared, defs);
      context.activity.event({ type: 'contacts.upserted', schemaVersion: 1, recordKind: KIND, recordId: record.id, data: { contactId: record.id, result: saved === null ? 'matched' : 'updated' } });
      return { result: 'updated' as const, contact: await readContact(db, place, record.id, context.visibility), skipped };
    },
  });

  const remove = recordTool({
    name: 'contacts.delete',
    title: 'Delete a Contact',
    description: 'Moves a Contact, with its notes, files, links and timeline, to the trash, where it can be restored for 30 days. It leaves lists and search at once. Opt-outs stay with the phone number or email.',
    input: z.object({ id: Id }),
    output: Contact,
    answerReplay: (saved, context) => replayedContact(context, saved),
    tables: ['records'],
    actionClass: 'reversible',
    permission: { module: CONTACTS, action: 'delete' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      await lockOwnerChange(db, place, [input.id]);
      const { record } = await visibleContact(context, place, input.id, { lock: true, trash: true });
      if (record.deletedAt !== null) return kept(context, await readContact(db, place, record.id, context.visibility));
      await limitAgentDeletes(context, db, place);
      const lines = await saveStates(db, place, [{ record, next: { ...stateOf(record), deletedAt: (await databaseNow(db)).toISOString() } }], () => Promise.resolve([]));
      recordLines(context, lines);
      context.activity.event({ type: 'contacts.deleted', schemaVersion: 1, recordKind: KIND, recordId: record.id, data: { contactId: record.id } });
      return readContact(db, place, record.id, context.visibility);
    },
  });

  const restore = recordTool({
    name: 'contacts.restore',
    title: 'Restore a Contact',
    description:
      'Brings a Contact back from the trash with its fields, tags, notes, files, links and timeline. Refused when duplicates are not allowed and a live Contact now holds the same email or phone; merge them instead. It never lifts an opt-out.',
    input: z.object({ id: Id }),
    output: Contact,
    answerReplay: (saved, context) => replayedContact(context, saved),
    tables: ['records'],
    includes: [PLAN_ROOM_CHECK],
    actionClass: 'reversible',
    permission: { module: CONTACTS, action: 'delete' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const settings = await loadSettings(db, place);
      const strict = settings.duplicates === 'not-allowed';
      const { record, row } = await takeAgain(db, RESTORE_MOVING, async () => {
        const unlocked = strict ? (await loadRows(db, place, [input.id])).get(input.id) : undefined;
        const values = unlocked === undefined ? [] : valuesOf(unlocked, valuePath);
        await lockValues(db, place, values);
        await lockRoom(db, place.subAccountId, 'contact');
        await lockOwnerChange(db, place, [input.id]);
        const current = await visibleContact(context, place, input.id, { lock: true, trash: true });
        const locked = new Set(values.map(valueKey));
        return strict && valuesOf(current.row, valuePath).some((v) => !locked.has(valueKey(v))) ? MOVED_SINCE : current;
      });
      if (record.deletedAt === null) return kept(context, await readContact(db, place, record.id, context.visibility));
      if (strict) {
        const held = await holders(db, place, valuesOf(row, valuePath), [record.id]);
        const clash = [...held.entries()][0];
        if (clash) {
          const [key, ids] = clash;
          const holder = ids[0] ?? '';
          const records = await findRecords(db, place, [holder]);
          const seen = records.get(holder);
          const named = seen && canSee(context, seen) ? `${nameOf((await loadRows(db, place, [holder])).get(holder) ?? row)} (${holder})` : 'a live Contact';
          throw invalid('id', `${nameOf(row)} cannot come back while ${named} holds the same ${key.split(':')[0] ?? 'value'} and duplicates are not allowed. Preview a merge of the two with contacts.merge.preview instead.`);
        }
      }
      await requirePlanRoom(context, 'contact', 'id');
      const lines = await saveStates(db, place, [{ record, next: { ...stateOf(record), deletedAt: null } }], () => Promise.resolve([]));
      recordLines(context, lines);
      context.activity.event({ type: 'contacts.restored', schemaVersion: 1, recordKind: KIND, recordId: record.id, data: { contactId: record.id } });
      return readContact(db, place, record.id, context.visibility);
    },
  });

  const match = recordTool({
    name: 'contacts.match',
    title: 'Find the Contact holding an email or phone, adding none',
    description:
      "For a visitor's page that names who the visitor is and must never add or change a Contact (an outside website's identify): the live Contact holding the email, else the phone, in the Sub-account's matching order, or null. It adds no Contact, changes none and answers only an id, so its page can answer the same whether one was found or not. The Contact found is held (records before rows) for what the page then writes. Only nested in such a page's tool.",
    input: z.object({ email: z.string().max(320).optional(), phone: z.string().max(40).optional() }),
    output: z.object({ contactId: Id.nullable() }),
    tables: [],
    actionClass: 'read',
    permission: { module: CONTACTS, action: 'view' },
    principals: ['visitor'],
    examples: [{ email: 'cy@example.com' }],
    handler: async (input, context) => {
      if ((context.via ?? []).length === 0) throw forbidden('A visitor finds a Contact only through a page that names them.');
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const country = await phoneCountry(db, place);
      const given: Partial<Record<ValueKind, string>> = {};
      for (const kind of ['email', 'phone'] as const) {
        const value = text(input[kind]);
        if (value === null) continue;
        try {
          given[kind] = checkedValue(kind, value, kind, country);
        } catch (error) {
          if (!(error instanceof ToolError) || error.body.code !== 'invalid_input') throw error;
        }
      }
      const settings = await loadSettings(db, place);
      const order: ValueKind[] = settings.matchFirst === 'email' ? ['email', 'phone'] : ['phone', 'email'];
      const values = order.flatMap((kind) => (given[kind] ? [{ kind, value: given[kind] }] : []));
      if (values.length === 0) return { contactId: null };
      const matching = async (): Promise<string | null> => {
        const held = await holders(db, place, values);
        for (const { kind, value } of values) {
          const id = (held.get(`${kind}:${value}`) ?? [])[0];
          if (id !== undefined) return id;
        }
        return null;
      };
      const contactId = await takeAgain(db, UPSERT_MOVING, async () => {
        const before = await matching();
        if (before === null) return null;
        await holdRecords(db, place, [before]);
        return (await matching()) === before ? before : MOVED_SINCE;
      });
      return { contactId };
    },
  });

  const batchHolders = recordTool({
    name: 'contacts.upsert.holders',
    title: 'Reserve matching values for a batch of Contact upserts',
    description: "For adding prospects to the CRM. Takes the batch's email and phone locks at once and finds the live Contacts that might match. The calling tool uses the ids only to take Record locks. Each upsert still checks the caller's rights and field visibility.",
    input: z.object({ emails: z.array(z.string().max(320)).max(100), phones: z.array(z.string().max(40)).max(100) }),
    output: z.object({ ids: z.array(Id) }),
    tables: [],
    actionClass: 'read',
    permission: { module: CONTACTS, action: 'create' },
    nestedIn: ['prospects.add-to-crm'],
    includes: [PLAN_ROOM_CHECK],
    examples: [{ emails: ['cy@example.com'], phones: [] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const country = await phoneCountry(db, place);
      const values: { kind: ValueKind; value: string }[] = [];
      for (const [kind, addresses] of [['email', input.emails], ['phone', input.phones]] as const) {
        for (const raw of addresses) {
          const value = normalise(kind, raw, country);
          if (value !== null) values.push({ kind, value });
        }
      }
      await lockValues(db, place, values);
      await planRoom(context, 'contact');
      const found = await holders(db, place, values);
      return { ids: [...new Set([...found.values()].flat())] };
    },
  });

  return [create, get, addresses, addressesMany, holdersOf, update, upsert, batchHolders, match, remove, restore];
}
