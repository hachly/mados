// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ensureProviderConnection, type ConnectionGate } from '@mados/db';
import { ProviderRefusal } from '@mados/payment-providers';
import { EXAMPLE_ID, callReach, dbOf, holdsOwnerRole, invalid, json, kept, lockKey, notFound, one, rows, type Place, type RecordUndoTarget } from '@mados/record-core';
import { format, money } from '@mados/shared/money';
import { ToolError, defineTool, sameValue, uuidv7, type AnyTool, type PrincipalKind, type ToolContext, type ToolDefinition } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { pendingProration, pendingResale, pendingStart, type PendingStart } from './start-charge.ts';
import { activeIn, workOut } from './activity.ts';
import {
  DETAILS_KIND,
  INVOICE_KIND,
  NO_DETAILS,
  PLATFORM_ACCOUNT,
  SUBSCRIPTION_KIND,
  billingOut,
  chargeInvoice,
  chargeOpen,
  currentPeriod,
  findInvoice,
  foundingOf,
  invoiceOut,
  invoiceSeen,
  mailInvoice,
  lockRow,
  onPlan,
  openSubAccounts,
  overLimit,
  periodHolding,
  planOf,
  planOut,
  readRow,
  recordDecline,
  saveRow,
  subscriptionSnapshot,
  keepTaxRate,
  trialDaysOf,
  type Deps,
  type InvoiceRow,
  type Period,
  type Row,
  reverseTaxOfRefund,
} from './core.ts';
import { PLAN_LIMITS, foundingPriceAt, isFree, limitOf, offered, planAbove, priceFor, type BillingInterval, type PlanConfig, type PlanLimit } from './plans.ts';
import { ActiveSubAccount, BankCheck, Billing, BillingDetails, Estimate, Id, Instant, Interval, Invoice, LocalDate, PageInput, Plan, PostalAddress, Proration, type BillingOut, type InvoiceOut } from './shapes.ts';

const MODULE = 'billing';
const PRINCIPALS: readonly PrincipalKind[] = ['user', 'connected-assistant', 'in-app-assistant', 'routine', 'app'];
const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'What an Account pays us is its own, never part of a Snapshot or a Shared item.' } as const;
const SENSITIVE = { kind: 'keys-permissions-payments' } as const;

type Defaults = 'scope' | 'caps' | 'spends' | 'principals' | 'consent' | 'exposure' | 'sensitive' | 'copy' | 'undo' | 'tables' | 'permission';

function billingTool<I extends z.ZodObject, O extends z.ZodObject>(
  definition: Omit<ToolDefinition<I, O>, Defaults> & Partial<Pick<ToolDefinition<I, O>, Defaults>>,
): ToolDefinition<I, O> {
  const read = definition.actionClass === 'read';
  return defineTool({
    scope: 'account',
    caps: {},
    spends: false,
    principals: PRINCIPALS,
    consent: false,
    exposure: 'all',
    sensitive: false,
    copy: NOT_COPIED,
    tables: read ? [] : ['billing.accounts', 'billing.invoices', 'billing.mail', 'accounts'],
    permission: { module: MODULE, action: read ? 'view' : 'edit' },
    undo:
      definition.actionClass === 'reversible'
        ? { tool: 'activity-log.undo' }
        : read
          ? { none: 'Reads change nothing.' }
          : { none: 'Money that moved is not taken back: change the Plan, the card or the details again instead.' },
    ...definition,
  });
}

async function seenBy(context: ToolContext, invoice: InvoiceRow): Promise<InvoiceOut> {
  return invoiceSeen(invoiceOut(invoice), await callReach(dbOf(context)));
}

function requireOn(deps: Deps, path: string): readonly PlanConfig[] {
  if (deps.plans === null) throw invalid(path, 'Billing is off on this install: it has no Plans, and nothing is charged.');
  return deps.plans;
}

async function givePlanCode(db: ClientBase, code: string | undefined): Promise<void> {
  if (code !== undefined) await db.query("SELECT set_config('billing.plan_code', $1, true)", [code]);
}

async function billBy(db: ClientBase, accountId: string, plan: PlanConfig, interval: BillingInterval): Promise<void> {
  if (interval === 'year' && plan.annualMonths === null) throw invalid('interval', `The ${plan.name} Plan is billed by the month only.`);
  await db.query('SELECT billing.set_interval($1, $2, $3)', [accountId, plan.id, interval]);
}

async function holdFoundingPlace(deps: Deps, accountId: string, planId: string): Promise<void> {
  const client = await deps.migrator.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '2s'");
    await client.query('SELECT billing.take_founding_place($1, $2)', [accountId, planId]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    if ((error as { code?: unknown }).code !== '55P03') throw error;
  } finally {
    client.release();
  }
}

function planNamed(deps: Deps, id: string, code?: string): PlanConfig {
  const plans = requireOn(deps, 'planId');
  const plan = plans.find((p) => p.id === id && (offered(p) || (code !== undefined && code.trim() === p.code)));
  if (!plan) throw invalid('planId', `There is no Plan "${id}". The Plans on offer are: ${plans.filter(offered).map((p) => p.id).join(', ')}.`);
  return plan;
}

const copy = (row: Row): Row => ({ ...row, details: { ...row.details } });

function logSubscription(deps: Deps, context: ToolContext, before: Row, after: Row): void {
  after.version = after.cancelAt === before.cancelAt ? before.version : before.version + 1;
  context.activity.change({
    recordKind: SUBSCRIPTION_KIND,
    recordId: after.subscriptionId,
    subAccountId: null,
    before: before.exists ? json(subscriptionSnapshot(deps, before)) : null,
    after: json(subscriptionSnapshot(deps, after)),
    versionBefore: before.exists ? before.version : null,
    versionAfter: after.version,
  });
}

const PLATFORM_CONNECTIONS: ConnectionGate = { add: 'public.wallet_connection_add', change: 'public.wallet_connection_change' };

function connectProvider(deps: Deps, context: ToolContext) {
  return ensureProviderConnection(dbOf(context), { provider: deps.provider.id, ref: `platform:${context.tenant.accountId}`, secrets: [deps.provider.signingSecret(null)] }, PLATFORM_CONNECTIONS);
}

async function saveCard(deps: Deps, context: ToolContext, token: string, path: string): Promise<{ ref: string; card: NonNullable<Row['card']> } | { check: { url: string } }> {
  try {
    const saved = await deps.provider.saveCard({ providerAccountId: 'platform', card: token });
    if (saved.status !== 'saved') return { check: { url: saved.check.url } };
    await connectProvider(deps, context);
    return { ref: saved.token, card: { brand: saved.brand, last4: saved.last4, expMonth: saved.expMonth, expYear: saved.expYear } };
  } catch (error) {
    if (error instanceof ProviderRefusal) throw invalid(path, error.message);
    throw error;
  }
}

const day = (t: number) => new Date(t).toISOString().slice(0, 10);

function periodFor(row: Row, atText: string | undefined, now: number): Period {
  const t = atText === undefined ? now : Date.parse(atText);
  const paused = currentPeriod(row);
  if (atText === undefined && row.suspendedFor === 'unpaid' && paused !== null && t >= paused.end) return paused;
  const found = periodHolding(row, t);
  if (found === 'after') throw invalid('at', `That billing period has not begun yet: ${row.accountName}'s current one ends ${day(currentPeriod(row)?.end ?? now)}.`);
  if (found === 'before') {
    throw invalid('at', row.startedAt === null ? `${row.accountName} has had no billing period: it has not started a Plan.` : `${row.accountName} had no billing period then: its first began ${day(row.startedAt)}.`);
  }
  return found;
}

export function billingTools(deps: Deps): AnyTool[] {
  const now = () => deps.now();

  async function paidSignupReservations(db: ClientBase): Promise<number> {
    return (await one<{ reserved: number }>(db, 'SELECT billing.reserved_workspaces_here() AS reserved'))?.reserved ?? 0;
  }

  async function keepOnly(context: ToolContext, db: ClientBase, plan: PlanConfig, keep: readonly string[] | undefined): Promise<void> {
    await lockKey(db, 'billing.room', context.tenant.accountId);
    const reserved = await paidSignupReservations(db);
    const limit = plan.subAccountLimit === null ? null : plan.subAccountLimit - reserved;
    if (reserved > 0 && ((limit !== null && limit < 0) || (plan.id === 'free' && plan.priceMicros === 0 && plan.subAccountLimit === 1))) {
      throw invalid('planId', 'This Plan cannot hold the workspaces reserved for paid sign-ups.');
    }
    const openCount = await openSubAccounts(db);
    const over = overLimit(deps, plan, openCount + reserved, false);
    if (limit === null || over === null) return;
    if (reserved > 0 && (keep === undefined || new Set(keep).size > limit)) {
      throw invalid(keep === undefined ? 'planId' : 'keepActive', `${reserved} ${reserved === 1 ? 'workspace is' : 'workspaces are'} reserved for paid sign-ups. Choose at most ${limit} existing workspaces to keep active on the ${plan.name} Plan.`);
    }
    if (keep === undefined) throw invalid('planId', `${over} Or name the ${limit} to keep active (keepActive), and the others are paused.`);
    const kept = new Set(keep);
    if (kept.size > limit) throw invalid('keepActive', `The ${plan.name} Plan allows ${limit} Sub-account${limit === 1 ? '' : 's'} open and not paused: name at most ${limit} to keep active.`);
    const open = await rows<{ id: string }>(db, 'SELECT id::text AS id FROM sub_accounts WHERE account_id = tenancy.account_id() AND deleted_at IS NULL AND paused_at IS NULL ORDER BY created_at');
    const unknown = [...kept].filter((id) => !open.some((s) => s.id === id));
    if (unknown.length > 0) throw invalid('keepActive', `Not an open Sub-account of this Account: ${unknown.join(', ')}.`);
    for (const { id } of open) {
      if (kept.has(id)) continue;
      const paused = await context.tools.call('clients.pause', { id });
      if (!paused.ok) throw new ToolError(paused.error);
    }
    const still = overLimit(deps, plan, (await openSubAccounts(db)) + reserved, false);
    if (still) throw invalid('keepActive', still);
  }

  async function startPaid(context: ToolContext, db: ClientBase, row: Row, plan: PlanConfig, t: number, field: string, pending: PendingStart | undefined): Promise<InvoiceRow> {
    await holdFoundingPlace(deps, row.accountId, plan.id);
    context.keep(async () => {
      await deps.migrator.query('SELECT billing.settle_founding_places($1)', [row.accountId]);
    });
    if (!pending) await keepTaxRate(deps, row);
    const issued = await one<InvoiceRow & { quote: string }>(db, 'SELECT i.*, to_jsonb(i)::text AS quote FROM billing.issue_start($1, $2) i', [row.accountId, plan.id]);
    if (!issued) throw new Error('billing: the start invoice was not issued');
    await mailInvoice(deps, db, row, issued);
    const outcome = await chargeInvoice(deps, db, row, issued, t, `billing:${context.operationId ?? issued.id}`, false, context.costs.bind(context), { kind: 'start', quote: issued.quote, pending });
    if (!outcome.paid) throw invalid(field, outcome.reason);
    await db.query('SELECT billing.start_paid($1, $2)', [row.accountId, outcome.invoice.id]);
    return outcome.invoice;
  }

  async function refuseUnvoidable(db: ClientBase, row: Row): Promise<void> {
    const owed = await one<{ number: string }>(db, "SELECT number FROM billing.invoices WHERE account_id = $1 AND status = 'open' AND kind NOT IN ('renewal', 'start', 'last') ORDER BY issued_at, id LIMIT 1", [row.accountId]);
    if (owed) throw invalid('planId', `Invoice ${owed.number} is still owed, and a change of Plan never voids it: pay it first (billing.invoices.pay), then change the Plan.`);
    const { rows: awaited } = await deps.migrator.query<{ number: string }>(
      `SELECT i.number FROM billing.invoices i
        WHERE i.account_id = $1 AND i.status = 'open'
          AND (EXISTS (SELECT 1 FROM billing.open_charge_attempts a WHERE a.account_id = i.account_id AND a.invoice_id = i.id)
               OR EXISTS (SELECT 1 FROM billing.payments p WHERE p.account_id = i.account_id AND p.invoice_id = i.id))
        ORDER BY i.issued_at, i.id LIMIT 1`,
      [row.accountId],
    );
    const first = awaited[0];
    if (first) {
      throw new ToolError({
        code: 'operation_in_progress',
        message: `A payment of invoice ${first.number} awaits our payment provider's answer, so it is not voided yet: pay it again (billing.invoices.pay), which asks about the same payment, then change the Plan.`,
        retryAfterSeconds: 60,
      });
    }
  }

  const keepActiveList = billingTool({
    name: 'billing.keep-active.list',
    title: 'List the Sub-accounts open',
    description:
      "The Account's Sub-accounts open and not paused, by name: the ones a move to a Plan that holds fewer chooses among (billing.subscription.start's and billing.plan.change's keepActive). Readable while the Account is suspended, like the rest of billing.",
    input: z.object({}),
    output: z.object({ subAccounts: z.array(z.object({ id: Id, name: z.string() })) }),
    actionClass: 'read',
    examples: [{}],
    handler: async (_input, context) => ({
      subAccounts: await rows<{ id: string; name: string }>(
        dbOf(context),
        'SELECT id::text AS id, name FROM sub_accounts WHERE account_id = tenancy.account_id() AND deleted_at IS NULL AND paused_at IS NULL ORDER BY name, id',
      ),
    }),
  });

  const plansList = billingTool({
    name: 'billing.plans.list',
    title: 'List the Plans',
    description:
      "Lists the Plans on offer (but those that cost nothing, to an Account our Operator made paid): each one's monthly price and the founding price this Account pays instead (launchPrice: the price on the founding place it holds on that Plan, which applies whenever it is on that Plan, or, when it holds none there, the price of the place that Plan gives next, which it would take starting or moving to it; each Plan counts its own founding places, a place whose trial ended unpaid is given again first, and places paid for are given up once the Plan ends or the Account moves to Free), the active Sub-accounts it includes, its Sub-account limit, what each Sub-account may hold on it (Contacts, active workflows, Sites, Calendars), whether its Brands take their own domains or everything, whether it rebills usage, the minimum each extra active Sub-account pays (its usage through us counts toward it) and its trial (for an Account our Operator made paid, the days it gave). With a code, also the Plan not on offer that the code opens (the early Accounts' free Plan), to start or change to with that code. An install with no billing set up has none.",
    input: z.object({
      code: z.string().trim().min(1).max(100).optional(),
    }),
    output: z.object({ plans: z.array(Plan) }),
    actionClass: 'read',
    examples: [{}],
    handler: async (input, context) => {
      const db = dbOf(context);
      const row = await readRow(db, context.tenant.accountId);
      const listed = (deps.plans ?? []).filter((p) => (offered(p) || (input.code !== undefined && input.code === p.code)) && (row.operatorTrialDays === null || !isFree(p)));
      if (listed.length === 0) return { plans: [] };
      const held = await rows<{ plan_id: string; price: string; left: boolean }>(
        db,
        'SELECT plan_id, price_micros::text AS price, left_at IS NOT NULL AS left FROM billing.founding_places WHERE account_id = tenancy.account_id()',
      );
      const next = new Map(
        (await deps.migrator.query<{ plan_id: string; place: number | null }>('SELECT p.id AS plan_id, billing.founding_next_place(p.id) AS place FROM unnest($1::text[]) AS p (id)', [listed.map((p) => p.id)])).rows.map((r) => [r.plan_id, r.place]),
      );
      const foundingFor = (plan: PlanConfig): number | null => {
        const place = held.find((h) => h.plan_id === plan.id);
        if (place) return place.left ? null : Number(place.price);
        if (onPlan(row) && row.planId === plan.id) return null;
        const n = next.get(plan.id) ?? null;
        return n === null ? null : foundingPriceAt(plan, n);
      };
      return { plans: listed.map((p) => planOut(p, foundingFor(p), trialDaysOf(p, row))) };
    },
  });

  const cardFields = billingTool({
    name: 'billing.card-fields.get',
    title: 'Open the card fields',
    description:
      "Where our payment provider's own card fields are, to show in a frame on the billing screen: the page asks the frame for a token (the CARD_FIELDS_* messages of @mados/shared) and gives it to billing.payment-methods.set or billing.subscription.start. The card number never reaches us. Null on an install with no billing set up.",
    input: z.object({}),
    output: z.object({ url: z.string().nullable() }),
    actionClass: 'read',
    examples: [{}],
    handler: () => {
      if (deps.plans === null) return Promise.resolve({ url: null });
      return Promise.resolve({ url: deps.provider.cardFields({ providerAccountId: 'platform', setupId: '' }).url });
    },
  });

  const get = billingTool({
    name: 'billing.get',
    title: 'Get the Plan and billing',
    description: "The Account's Plan with us: its price, what it includes, the trial, the current period, the card on file (brand and last four digits), billing details, credit, an open invoice, and whether the Account is past due or suspended. mustStartPlan says a Plan must start before anything else (a self-serve sign-up, or an Account our Operator made paid, that has not started one; or a Plan that ended), so the app opens billing's Plans first. Enabled is false on an install with no billing set up.",
    input: z.object({}),
    output: Billing.extend({
      mustStartPlan: z.boolean(),
    }),
    actionClass: 'read',
    examples: [{}],
    handler: async (_input, context) => {
      const db = dbOf(context);
      const row = await readRow(db, context.tenant.accountId);
      const noPlan = deps.plans !== null && ((await one<{ refusal: string | null }>(db, 'SELECT billing.no_plan_refusal_here() AS refusal'))?.refusal ?? null) !== null;
      return { ...billingOut(deps, row), mustStartPlan: noPlan || row.suspendedFor === 'ended' };
    },
  });

  const estimate = billingTool({
    name: 'billing.estimate.get',
    title: 'Estimate the next invoice',
    description:
      "What the invoice at the end of the period holding `at` (absent: the current one) charges so far, and how it was worked out: the Plan's price for the next period, the active Sub-accounts, the extra ones each owing the Plan's minimum less its usage (the included ones are those with the least usage), credit and tax. The totals are the whole Account's; extras lists only the Sub-accounts in your reach.",
    input: z.object({ at: Instant.optional() }),
    output: Estimate,
    actionClass: 'read',
    examples: [{}],
    handler: async (input, context) => {
      requireOn(deps, 'at');
      const db = dbOf(context);
      const row = await readRow(db, context.tenant.accountId);
      const period = periodFor(row, input.at, now());
      const current = currentPeriod(row);
      const w = await workOut(deps, row, period, { ending: row.cancelAt !== null && current?.start === period.start });
      const m = (x: { amountMicros: number; currency: string }) => money(x.amountMicros, x.currency);
      const reach = await callReach(db);
      return {
        periodStart: new Date(period.start).toISOString(),
        periodEnd: new Date(period.end).toISOString(),
        plan: planOut(w.plan, foundingOf(row)),
        planPrice: m(w.planPrice),
        active: w.active.length,
        included: w.included,
        extras: w.extras.filter((e) => reach.has(e.subAccountId)).map((e) => ({ subAccountId: e.subAccountId, usage: m(e.usage), owed: m(e.owed) })),
        extrasTotal: m(w.extrasTotal),
        credit: m(w.credit),
        subtotal: m(w.subtotal),
        tax: m(w.tax),
        total: m(w.total),
        workings: w.workings,
      };
    },
  });

  const activeList = billingTool({
    name: 'billing.active.list',
    title: 'List active Sub-accounts',
    description:
      'The Sub-accounts active in the billing period holding `at` (absent: the current one): something was written in each during the period, by staff, agents, Apps or workflows, a message in or out, an appointment, a payment or paid usage. Each names when and what first made it active, and its usage through us. count is every active one, as the invoice bills them; the list names only those in your reach.',
    input: z.object({ at: Instant.optional() }),
    output: z.object({ periodStart: Instant, periodEnd: Instant, count: z.number().int(), subAccounts: z.array(ActiveSubAccount) }),
    actionClass: 'read',
    examples: [{}],
    handler: async (input, context) => {
      requireOn(deps, 'at');
      const db = dbOf(context);
      const row = await readRow(db, context.tenant.accountId);
      const period = periodFor(row, input.at, now());
      const active = await activeIn(deps, row.accountId, period);
      const reach = await callReach(db);
      return {
        periodStart: new Date(period.start).toISOString(),
        periodEnd: new Date(period.end).toISOString(),
        count: active.length,
        subAccounts: active.filter((a) => reach.has(a.subAccountId)).map((a) => ({ subAccountId: a.subAccountId, name: a.name, firstActiveAt: new Date(a.firstActiveAt).toISOString(), firstActivity: a.firstActivity, usage: money(a.usageMicros, row.currency) })),
      };
    },
  });

  const invoicesList = billingTool({
    name: 'billing.invoices.list',
    title: 'List invoices',
    description: "The Account's invoices from us, issued from `from` to `to` (dates, UTC), newest first.",
    input: PageInput.extend({ from: LocalDate.optional(), to: LocalDate.optional() }),
    output: z.object({ invoices: z.array(Invoice), cursor: z.string().nullable() }),
    actionClass: 'read',
    examples: [{}],
    handler: async (input, context) => {
      if (input.from !== undefined && input.to !== undefined && input.to < input.from) {
        throw invalid('to', `The range ends before it starts: ${input.to} is before ${input.from}.`);
      }
      const limit = input.limit ?? 50;
      const offset = input.cursor === undefined ? 0 : Number.parseInt(Buffer.from(input.cursor, 'base64url').toString(), 10);
      if (!Number.isSafeInteger(offset) || offset < 0) throw invalid('cursor', 'That cursor is not one this list gave.');
      const found = await rows<InvoiceRow>(
        dbOf(context),
        `SELECT * FROM billing.invoices WHERE account_id = $1
            AND ($2::date IS NULL OR issued_at >= $2::date) AND ($3::date IS NULL OR issued_at < $3::date + 1)
          ORDER BY issued_at DESC, id DESC OFFSET $4 LIMIT $5`,
        [context.tenant.accountId, input.from ?? null, input.to ?? null, offset, limit + 1],
      );
      const more = found.length > limit;
      const reach = await callReach(dbOf(context));
      return { invoices: found.slice(0, limit).map((i) => invoiceSeen(invoiceOut(i), reach)), cursor: more ? Buffer.from(String(offset + limit)).toString('base64url') : null };
    },
  });

  const invoicesGet = billingTool({
    name: 'billing.invoices.get',
    title: 'Get an invoice',
    description: 'One invoice from us: its number, period, lines, tax, total, who it is addressed to, every attempt to charge it, and its payment and receipt.',
    input: z.object({ id: Id }),
    output: Invoice,
    actionClass: 'read',
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const found = await findInvoice(dbOf(context), context.tenant.accountId, input.id);
      if (!found) throw notFound();
      return seenBy(context, found);
    },
  });

  const invoicesPay = billingTool({
    name: 'billing.invoices.pay',
    title: 'Pay an invoice',
    description:
      "Charges an open invoice to the card on file. Paid, the Account is in good standing again at once, and a suspension for it is lifted; a Plan whose period ran out while it was suspended (when nothing is renewed) starts a new period then, billed at once. A declined card leaves it open, with the attempt recorded.",
    input: z.object({ id: Id }),
    output: z.object({ invoice: Invoice, billing: Billing }),
    actionClass: 'irreversible',
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const accountId = context.tenant.accountId;
      const row = await lockRow(db, accountId, now());
      const before = copy(row);
      const invoice = await findInvoice(db, accountId, input.id, true);
      if (!invoice) throw notFound();
      if (invoice.status !== 'open') throw invalid('id', `Invoice ${invoice.number} is not open: it was ${invoice.status === 'paid' ? `paid on ${day(invoice.paid_at?.getTime() ?? 0)}` : 'voided'}.`);
      const t = now();
      const outcome = await chargeInvoice(deps, db, row, invoice, t, `billing:${context.operationId ?? invoice.id}`, false, context.costs.bind(context));
      if (!outcome.paid) {
        context.keep((kept) => recordDecline(kept, accountId, invoice.id, t, outcome.reason, false).then(() => undefined));
        throw invalid('id', outcome.reason);
      }
      await db.query('SELECT billing.settle_up($1)', [accountId]);
      const after = await readRow(db, accountId);
      context.activity.change({
        recordKind: INVOICE_KIND,
        recordId: invoice.id,
        subAccountId: null,
        before: json(invoiceOut(invoice)),
        after: json(invoiceOut(outcome.invoice)),
        versionBefore: invoice.attempts.length,
        versionAfter: outcome.invoice.attempts.length,
      });
      logSubscription(deps, context, before, after);
      await saveRow(db, after);
      return { invoice: await seenBy(context, outcome.invoice), billing: billingOut(deps, await readRow(db, accountId)) };
    },
  });

  const runsFree = (row: Row): boolean => {
    const current = planOf(deps, row.planId);
    return (row.status === 'active' || row.status === 'past_due') && current !== undefined && isFree(current);
  };

  async function startPlan(
    context: ToolContext,
    db: ClientBase,
    row: Row,
    plan: PlanConfig,
    input: { paymentMethodToken?: string | undefined; code?: string | undefined; keepActive?: readonly string[] | undefined; interval?: BillingInterval | undefined },
    t: number,
    pending: PendingStart | undefined,
  ): Promise<{ billing: BillingOut; invoice: InvoiceOut | null; check?: { url: string } }> {
    const before = copy(row);
    if (input.interval === 'year' && plan.annualMonths === null) throw invalid('interval', `The ${plan.name} Plan is billed by the month only.`);
    const free = !pending && isFree(plan);
    const trialDays = trialDaysOf(plan, row);
    const trial = !pending && !free && !row.trialUsed && trialDays > 0;
    if (row.status === 'past_due') {
      const owed = row.openInvoiceId === null ? undefined : await findInvoice(db, row.accountId, row.openInvoiceId);
      throw invalid(
        'planId',
        `${row.accountName} still owes ${owed ? `invoice ${owed.number}` : 'an unpaid invoice'} from its Plan before: pay it first (billing.invoices.pay, or a new card through billing.payment-methods.set, which tries it), then start the ${plan.name} Plan.`,
      );
    }
    if (input.paymentMethodToken !== undefined) {
      const saved = await saveCard(deps, context, input.paymentMethodToken, 'paymentMethodToken');
      if ('check' in saved) return kept(context, { billing: billingOut(deps, row), invoice: null, check: saved.check });
      row.card = saved.card;
      row.cardRef = saved.ref;
      row.cardChangedAt = t;
    } else if (pending && row.cardRef === null) {
      await connectProvider(deps, context);
      row.card = pending.card;
      row.cardRef = pending.card_ref;
      row.cardChangedAt = pending.asked_at.getTime();
    } else if (!free && row.cardRef === null) {
      throw invalid(
        'paymentMethodToken',
        `A card is needed to start the ${plan.name} Plan${trial ? `, its ${trialDays}-day trial too (nothing is charged until the trial ends)` : ''}: add one through the payment form.`,
      );
    }
    await keepOnly(context, db, plan, input.keepActive);
    const owed = await chargeOpen(deps, db, row, t, `billing:${context.operationId ?? uuidv7()}`, context);
    if (owed.declined !== null && owed.last !== null) {
      const unpaid = owed.last;
      context.keep((kept) => recordDecline(kept, row.accountId, unpaid.id, t, owed.declined ?? '', false).then(() => undefined));
      throw invalid('paymentMethodToken', `Invoice ${unpaid.number} is still open and the card was declined for it: ${owed.declined} Pay it, or use another card, to start a Plan again.`);
    }
    let invoice: InvoiceRow | null = null;
    await givePlanCode(db, input.code);
    if (!pending) await billBy(db, row.accountId, plan, input.interval ?? 'month');
    if (free) await db.query('SELECT billing.start_free($1, $2)', [row.accountId, plan.id]);
    else if (trial) await db.query('SELECT billing.start_trial($1, $2)', [row.accountId, plan.id]);
    else invoice = await startPaid(context, db, row, plan, t, 'paymentMethodToken', pending);
    const after: Row = { ...(await readRow(db, row.accountId)), card: row.card, cardRef: row.cardRef, cardChangedAt: row.cardChangedAt, version: row.version };
    if (after.suspendedFor === 'ended') after.suspendedFor = null;
    logSubscription(deps, context, before, after);
    await saveRow(db, after);
    return { billing: billingOut(deps, await readRow(db, row.accountId)), invoice: invoice ? await seenBy(context, invoice) : null };
  }

  const start = billingTool({
    name: 'billing.subscription.start',
    title: 'Start a Plan',
    description:
      "Starts a Plan on an Account with no Plan, an ended one, or one that costs nothing (Free, which a paid Plan replaces; past due on Free, refused until what it owes is paid with billing.invoices.pay). A Plan that costs nothing starts at once with no card and no trial. A paid Plan needs a card from our payment provider's hosted fields (paymentMethodToken; absent, the card on file): an Account's first paid Plan starts with the Plan's free trial (on an Account our Operator made paid, the days it gave, and with 0 none), once per Account, and nothing is charged until it ends; a later start is charged at once, and lifts a suspension for an ended Plan. Each Plan with founding cohorts counts its own founding places: an Account starting it takes the next place there (one an unpaid trial gave back first), while one is left, and pays that place's founding price whenever it is on that Plan, until the Plan ends or it moves to Free; a trial that ends without paying gives its place back. It is billed by the month, or by the year with interval year (a year costs the Plan's annualMonths months of its price, founding or not: two months free), on a paid Plan that has a yearly price. Refused on an install with no billing set up. When the card's bank asks for its own check (3D Secure), nothing starts yet: `check` is its page, to show in a frame (it answers the CARD_FIELDS_CHECKED message), and starting again with the same token once it passed starts the Plan.",
    input: z.object({
      planId: z.string().min(1),
      paymentMethodToken: z.string().min(1).optional(),
      code: z.string().trim().min(1).max(100).optional(),
      keepActive: z.array(Id).max(1000).optional(),
      interval: Interval.optional(),
    }),
    output: z.object({ billing: Billing, invoice: Invoice.nullable(), check: BankCheck.optional() }),
    actionClass: 'irreversible',
    sensitive: SENSITIVE,
    includes: ['clients.pause'],
    examples: [{ planId: 'agency', paymentMethodToken: 'fake_pm_visa_4242' }, { planId: 'free' }],
    handler: async (input, context) => {
      const plan = planNamed(deps, input.planId, input.code);
      await deps.ready;
      const db = dbOf(context);
      const t = now();
      const row = await lockRow(db, context.tenant.accountId, t);
      if (onPlan(row) && row.planId === plan.id && row.cancelAt === null) return kept(context, { billing: billingOut(deps, row), invoice: null });
      const current = planOf(deps, row.planId)?.name ?? row.planId ?? '';
      if (onPlan(row) && !(runsFree(row) && !isFree(plan))) throw invalid('planId', `${row.accountName} is already on the ${current} Plan: change it with billing.plan.change instead.`);
      return startPlan(context, db, row, plan, input, t, await pendingStart(deps, row.accountId, plan.id, PLATFORM_ACCOUNT));
    },
  });

  const change = billingTool({
    name: 'billing.plan.change',
    title: 'Change the Plan',
    description:
      "Moves the Account to another Plan at once, each at what the Account pays for it: the new Plan at the founding price of the place the Account holds on it, else of the next founding place left on it (its cohort open now, never a price it holds on another Plan), else its price. Founding places paid for on other Plans are kept for a move back, and one never paid for (a trial's) goes back to its Plan; moving to a Plan that costs nothing (Free) gives them all up. With interval (month or year; a year costs the Plan's annualMonths months of what the Account pays by the month), the same Plan or another is billed that way from the next period (at once during a trial or for a start); a move keeps the interval running, prorated by it, and a Plan billed by the month only is billed by the month from the next period. From a Plan that costs nothing (Free) to a paid one it is a start, as billing.subscription.start: a card is needed, and the paid Plan's free trial runs first, once per Account. A dearer Plan charges the difference for the rest of the period now, prorated to the second, with tax, as its own paid invoice; a declined card leaves the old Plan. A cheaper Plan credits the difference for the rest of the period to the next invoice; nothing is refunded to the card. A trial moved to a Plan that costs nothing ends there. A Plan that holds fewer Sub-accounts than are open keeps those named in keepActive and pauses the others in the same call (each keeps everything and resumes once the Plan has room); with none named, or more named than it allows, it is refused. Past due (a payment failed, suspended or not) on a paid Plan, to another paid Plan: the unpaid invoices of the Plan it leaves, on which nothing was taken, are voided and never charged (the credit they took off given back), and the new Plan starts at once from today, charged to the card on file: only the new Plan is billed, and paying it lifts a suspension. A resale invoice is never voided, nor one whose payment awaits our provider's answer: either refuses the move until it is paid. Past due, to a Plan that costs nothing (Free): nothing is voided or credited; the unpaid invoices stay owed and are tried again as before, the Account stays past due (suspended, or suspended on the same date) until they are paid, and a move from Free to a paid Plan is refused until they are paid (billing.invoices.pay).",
    input: z.object({
      planId: z.string().min(1),
      code: z.string().trim().min(1).max(100).optional(),
      keepActive: z.array(Id).max(1000).optional(),
      paymentMethodToken: z.string().min(1).optional(),
      interval: Interval.optional(),
    }),
    output: z.object({ billing: Billing, proration: Proration, invoice: Invoice.nullable(), check: BankCheck.optional() }),
    actionClass: 'compensatable',
    sensitive: SENSITIVE,
    includes: ['clients.pause'],
    examples: [{ planId: 'agency' }, { planId: 'studio', keepActive: [EXAMPLE_ID] }, { planId: 'agency', interval: 'year' }],
    handler: async (input, context) => {
      const plan = planNamed(deps, input.planId, input.code);
      await deps.ready;
      const db = dbOf(context);
      const t = now();
      const row = await lockRow(db, context.tenant.accountId, t);
      const before = copy(row);
      const old = planOf(deps, row.planId);
      if (!onPlan(row) || !old) throw invalid('planId', `${row.accountName} is not on a Plan yet: start one with billing.subscription.start.`);
      if (old.id === plan.id) {
        const now = row.status === 'trialing' ? row.interval : (row.nextInterval ?? row.interval);
        if (input.interval === undefined || input.interval === now) return kept(context, { billing: billingOut(deps, row), proration: { charged: null, credited: null }, invoice: null });
        await billBy(db, row.accountId, plan, input.interval);
        const after: Row = { ...(await readRow(db, row.accountId)), version: row.version };
        logSubscription(deps, context, before, after);
        await saveRow(db, after);
        return { billing: billingOut(deps, await readRow(db, row.accountId)), proration: { charged: null, credited: null }, invoice: null };
      }
      if (input.interval === 'year' && plan.annualMonths === null) throw invalid('interval', `The ${plan.name} Plan is billed by the month only.`);
      const pending = await pendingStart(deps, row.accountId, plan.id, PLATFORM_ACCOUNT);
      if (runsFree(row) && !isFree(plan)) {
        const started = await startPlan(context, db, row, plan, input, t, pending);
        return { billing: started.billing, proration: { charged: null, credited: null }, invoice: started.invoice, ...(started.check === undefined ? {} : { check: started.check }) };
      }
      if (pending && row.status !== 'past_due') {
        throw new ToolError({ code: 'operation_in_progress', message: 'The previous Plan start is awaiting a payment and the Account’s Plan has changed. Its original payment must be reconciled first.' });
      }
      if (input.paymentMethodToken !== undefined) {
        const saved = await saveCard(deps, context, input.paymentMethodToken, 'paymentMethodToken');
        if ('check' in saved) return kept(context, { billing: billingOut(deps, row), proration: { charged: null, credited: null }, invoice: null, check: saved.check });
        row.card = saved.card;
        row.cardRef = saved.ref;
        row.cardChangedAt = t;
        await saveRow(db, row);
      }
      await keepOnly(context, db, plan, input.keepActive);
      if (row.status === 'past_due' && (pending || !isFree(plan)) && !isFree(old)) {
        await refuseUnvoidable(db, row);
        await givePlanCode(db, input.code);
        await db.query('SELECT billing.void_unpaid($1)', [row.accountId]);
        if (!pending) await billBy(db, row.accountId, plan, input.interval ?? (plan.annualMonths === null ? 'month' : row.interval));
        const started = await startPaid(context, db, { ...row, status: 'ended' }, plan, t, input.paymentMethodToken === undefined ? 'planId' : 'paymentMethodToken', pending);
        const restarted: Row = { ...(await readRow(db, row.accountId)), version: row.version };
        restarted.suspendedFor = null;
        logSubscription(deps, context, before, restarted);
        await saveRow(db, restarted);
        return { billing: billingOut(deps, await readRow(db, row.accountId)), proration: { charged: null, credited: null }, invoice: await seenBy(context, started) };
      }
      let invoice: InvoiceRow | null = null;
      const pendingMove = await pendingProration(deps, row.accountId, plan.id, PLATFORM_ACCOUNT);
      await givePlanCode(db, input.code);
      if (!pendingMove) await keepTaxRate(deps, row);
      const issued = await one<InvoiceRow & { quote: string }>(db, 'SELECT i.*, to_jsonb(i)::text AS quote FROM billing.issue_proration($1, $2) i', [row.accountId, plan.id]);
      if (issued) {
        await mailInvoice(deps, db, row, issued);
        const outcome = await chargeInvoice(deps, db, row, issued, t, `billing:${issued.id}`, false, context.costs.bind(context), { kind: 'proration', quote: issued.quote, pending: pendingMove });
        if (!outcome.paid) throw invalid('planId', outcome.reason);
        invoice = outcome.invoice;
      }
      const changed = await one<{ credited: string }>(db, 'SELECT billing.change_plan($1, $2, $3)::text AS credited', [row.accountId, plan.id, invoice?.id ?? null]);
      if (input.interval !== undefined) await billBy(db, row.accountId, plan, input.interval);
      const credit = Number(changed?.credited ?? 0);
      const charged = invoice ? Number(invoice.subtotal_micros) : null;
      const credited = credit > 0 ? credit : null;
      const after: Row = { ...(await readRow(db, row.accountId)), version: row.version };
      logSubscription(deps, context, before, after);
      await saveRow(db, after);
      return {
        billing: billingOut(deps, await readRow(db, row.accountId)),
        proration: { charged: charged === null ? null : money(charged, row.currency), credited: credited === null ? null : money(credited, row.currency) },
        invoice: invoice ? await seenBy(context, invoice) : null,
      };
    },
  });

  const cancel = billingTool({
    name: 'billing.subscription.cancel',
    title: 'Cancel the Plan',
    description:
      "Cancels the Plan at the end of the period (a trial's end during a trial); nothing is refunded and the Account works until then. At the end a last invoice bills the period's extra Sub-accounts, and the Account reaches only billing until a Plan is started again. Its Owner only; undo it through the Activity log before the end.",
    input: z.object({}),
    output: Billing,
    actionClass: 'reversible',
    sensitive: SENSITIVE,
    examples: [{}],
    handler: async (_input, context) => {
      requireOn(deps, 'planId');
      const db = dbOf(context);
      if (!(await holdsOwnerRole(db, context.tenant))) throw new ToolError({ code: 'forbidden', message: "Only an Owner of the Account can cancel its Plan, whatever their Role allows." });
      const row = await lockRow(db, context.tenant.accountId, now());
      const before = copy(row);
      if (!onPlan(row)) throw new ToolError({ code: 'invalid_input', message: `${row.accountName} has no Plan to cancel.` });
      const running = planOf(deps, row.planId);
      if (runsFree(row) && running !== undefined) {
        throw new ToolError({ code: 'invalid_input', message: `${row.accountName} is on the ${running.name} Plan, which costs nothing, so there is nothing to cancel.` });
      }
      if (row.cancelAt !== null) return kept(context, billingOut(deps, row));
      row.cancelAt = row.status === 'trialing' ? row.trialEndsAt : row.periodEnd;
      logSubscription(deps, context, before, row);
      await saveRow(db, row);
      return billingOut(deps, await readRow(db, row.accountId));
    },
  });

  const paymentMethods = billingTool({
    name: 'billing.payment-methods.set',
    title: 'Replace the card',
    description:
      "Replaces the card on file with one from our payment provider's hosted fields (a token; the card number never reaches us). We keep only the provider's reference, the brand, last four digits and expiry. An open invoice is tried on the new card at once. A card the provider refuses changes nothing. When the card's bank asks for its own check (3D Secure), nothing changes yet: `check` is its page, to show in a frame (it answers the CARD_FIELDS_CHECKED message), and setting the same token again once it passed saves the card.",
    input: z.object({ token: z.string().min(1) }),
    output: z.object({ billing: Billing, invoice: Invoice.nullable(), check: BankCheck.optional() }),
    actionClass: 'compensatable',
    sensitive: SENSITIVE,
    examples: [{ token: 'fake_pm_mastercard_1881' }],
    handler: async (input, context) => {
      requireOn(deps, 'token');
      const db = dbOf(context);
      const t = now();
      const saved = await saveCard(deps, context, input.token, 'token');
      const row = await lockRow(db, context.tenant.accountId, t);
      if ('check' in saved) return kept(context, { billing: billingOut(deps, row), invoice: null, check: saved.check });
      const before = copy(row);
      row.card = saved.card;
      row.cardRef = saved.ref;
      row.cardChangedAt = t;
      const { last: invoice } = await chargeOpen(deps, db, row, t, `billing:${context.operationId ?? uuidv7()}`, context);
      Object.assign(row, { ...(await readRow(db, row.accountId)), card: row.card, cardRef: row.cardRef, cardChangedAt: t, nextNumber: row.nextNumber, version: row.version, details: row.details });
      logSubscription(deps, context, before, row);
      await saveRow(db, row);
      return { billing: billingOut(deps, await readRow(db, row.accountId)), invoice: invoice ? await seenBy(context, invoice) : null };
    },
  });

  const details = billingTool({
    name: 'billing.details.update',
    title: 'Set billing details',
    description:
      "Sets the name, email, address and tax id invoices are addressed to (null clears one). Our payment provider works out tax from the address and checks the tax id for its country. Changes apply from the next invoice; an issued invoice never changes.",
    input: z.object({
      name: z.string().trim().min(1).nullable().optional(),
      email: z.email().nullable().optional(),
      address: PostalAddress.nullable().optional(),
      taxId: z.string().trim().min(1).nullable().optional(),
    }),
    output: Billing,
    actionClass: 'reversible',
    tables: ['billing.accounts'],
    examples: [{ name: 'Harbor Digital LLC', email: 'billing@harbor.example', address: { lines: ['1 Harbor Way'], city: 'Boston', region: 'MA', postalCode: '02110', country: 'US' }, taxId: '12-3456789' }],
    handler: async (input, context) => {
      requireOn(deps, 'name');
      const db = dbOf(context);
      const nextFrom = (row: Row) => ({
        name: input.name === undefined ? row.details.name : input.name,
        email: input.email === undefined ? row.details.email : input.email === null ? null : input.email.toLowerCase(),
        address: input.address === undefined ? row.details.address : input.address,
        taxId: input.taxId === undefined ? row.details.taxId : input.taxId,
      });
      const unchanged = (row: Row) => sameValue(nextFrom(row), row.details);
      const seen = await readRow(db, context.tenant.accountId);
      if (unchanged(seen)) return kept(context, billingOut(deps, seen));
      const row = await lockRow(db, context.tenant.accountId, now());
      const next = nextFrom(row);
      const country = next.address?.country;
      if (input.taxId !== undefined || input.address !== undefined) {
        if (next.taxId !== null && country !== undefined && deps.provider.checkTaxId) {
          const problem = await deps.provider.checkTaxId({ country, taxId: next.taxId });
          if (problem !== null) throw invalid('taxId', problem);
        }
      }
      if (unchanged(row)) return kept(context, billingOut(deps, row));
      context.activity.change({
        recordKind: DETAILS_KIND,
        recordId: row.subscriptionId,
        subAccountId: null,
        before: json(row.details),
        after: json(next),
        versionBefore: row.detailsVersion,
        versionAfter: row.detailsVersion + 1,
      });
      row.details = next;
      row.detailsVersion += 1;
      await saveRow(db, row);
      return billingOut(deps, await readRow(db, row.accountId));
    },
  });

  const signupStart = billingTool({
    name: 'billing.signup.start',
    title: "Start a sign-up's Plan",
    description:
      "Part of the one-page sign-up (accounts.signup.create): the Account it just made starts the Plan it chose (planId, one on offer) with the card billing.signup.card saved on file, billed by `interval`: Free at once with nothing charged and no card needed (the card, if given, is kept on file), a paid Plan's trial (taking its founding place); a paid Plan with no trial, or one not on offer, is refused, and so is a paid Plan's trial with no card. When the Account would pay more per period than acceptedPriceMicros (the price the page showed, by the month or the year), it is refused on acceptedPriceMicros with the price now, and nothing starts. Nothing starts on an install with no billing set up.",
    input: z.object({
      planId: z.string().min(1).max(100).optional(),
      interval: Interval.optional(),
      card: z.object({ ref: z.string().min(1).max(500), brand: z.string().max(50), last4: z.string().max(4), expMonth: z.number().int(), expYear: z.number().int() }).optional(),
      acceptedPriceMicros: z.number().int().nonnegative().optional(),
    }),
    output: z.object({ started: z.boolean(), planId: z.string().nullable(), trialEndsAt: Instant.nullable() }),
    actionClass: 'irreversible',
    undo: { none: 'A trial is once per Account; change or cancel the Plan instead.' },
    principals: ['visitor'],
    nestedIn: ['accounts.signup.create'],
    examples: [{ planId: 'free', card: { ref: 'cus_1:pm_1', brand: 'visa', last4: '4242', expMonth: 12, expYear: 2030 } }],
    handler: async (input, context) => {
      if (deps.plans === null) return kept(context, { started: false, planId: null, trialEndsAt: null });
      await deps.ready;
      const db = dbOf(context);
      const t = now();
      const row = await lockRow(db, context.tenant.accountId, t);
      return startWithCard(context, db, row, input.card, input, t);
    },
  });

  async function startWithCard(
    context: ToolContext,
    db: ClientBase,
    row: Row,
    card: (NonNullable<Row['card']> & { ref: string }) | undefined,
    input: { planId?: string | undefined; interval?: BillingInterval | undefined; acceptedPriceMicros?: number | undefined },
    t: number,
  ): Promise<{ started: boolean; planId: string | null; trialEndsAt: string | null }> {
    const plans = requireOn(deps, 'planId');
    const plan = plans.find((p) => p.id === input.planId && offered(p));
    if (!plan) throw invalid('planId', `There is no Plan "${input.planId ?? ''}". The Plans on offer are: ${plans.filter(offered).map((p) => p.id).join(', ')}.`);
    const free = isFree(plan);
    const interval = free ? 'month' : (input.interval ?? 'month');
    if (interval === 'year' && plan.annualMonths === null) throw invalid('interval', `The ${plan.name} Plan is billed by the month only.`);
    if (!free && card === undefined) throw invalid('paymentMethodToken', `Add a card to start the ${plan.name} Plan's trial: nothing is charged today.`);
    if (!free && plan.trialDays === 0) throw invalid('planId', `The ${plan.name} Plan has no free trial: start it from billing once you are in.`);
    if (row.status !== 'none' || row.trialUsed) throw invalid('planId', `${row.accountName} has started a Plan already.`);
    const before = copy(row);
    await connectProvider(deps, context);
    if (free) {
      await db.query('SELECT billing.signup_free($1)', [plan.id]);
    } else {
      await billBy(db, row.accountId, plan, interval);
      await db.query('SELECT billing.start_trial($1, $2)', [row.accountId, plan.id]);
    }
    const place = await one<{ price: string }>(db, 'SELECT price_micros::text AS price FROM billing.founding_places WHERE account_id = tenancy.account_id() AND plan_id = $1 AND left_at IS NULL', [plan.id]);
    const monthly = priceFor(plan, place ? Number(place.price) : null);
    const perPeriod = interval === 'year' && plan.annualMonths !== null ? monthly * plan.annualMonths : monthly;
    if (input.acceptedPriceMicros !== undefined && perPeriod > input.acceptedPriceMicros) {
      throw invalid('acceptedPriceMicros', `The ${plan.name} Plan now costs ${format(perPeriod, plan.currency)} a ${interval}, as the founding places at the price shown were taken. Confirm the new price to start your trial.`);
    }
    const read = await readRow(db, row.accountId);
    const after: Row = card === undefined ? { ...read, version: row.version } : { ...read, card: { brand: card.brand, last4: card.last4, expMonth: card.expMonth, expYear: card.expYear }, cardRef: card.ref, cardChangedAt: t, version: row.version };
    logSubscription(deps, context, before, after);
    await saveRow(db, after);
    return { started: true, planId: plan.id, trialEndsAt: after.status === 'trialing' && after.trialEndsAt !== null ? new Date(after.trialEndsAt).toISOString() : null };
  }

  const signupCard = billingTool({
    name: 'billing.signup.card',
    title: "Save a sign-up's card",
    description:
      "Part of the one-page sign-up (accounts.signup.create), before any Account is made: saves the card our payment provider's fields gave (paymentMethodToken) on our own payment account for later charges, and answers it (card), or the bank's own check to pass first (check), with nothing saved. A declined card is refused at paymentMethodToken. Null card on an install with no billing set up.",
    input: z.object({ paymentMethodToken: z.string().min(1).max(200) }),
    output: z.object({ card: z.object({ ref: z.string(), brand: z.string(), last4: z.string(), expMonth: z.number().int(), expYear: z.number().int() }).nullable(), check: BankCheck.optional() }),
    tables: ['activity_log'],
    actionClass: 'irreversible',
    undo: { none: 'A card set up at our payment provider stays there; no Account holds it until the sign-up makes one.' },
    principals: ['visitor'],
    nestedIn: ['accounts.signup.create'],
    examples: [{ paymentMethodToken: 'fake_pm_visa_4242' }],
    handler: async (input, context) => {
      context.activity.keep();
      if (deps.plans === null) return { card: null };
      await deps.ready;
      try {
        const saved = await deps.provider.saveCard({ providerAccountId: 'platform', card: input.paymentMethodToken });
        if (saved.status !== 'saved') return { card: null, check: { url: saved.check.url } };
        return { card: { ref: saved.token, brand: saved.brand, last4: saved.last4, expMonth: saved.expMonth, expYear: saved.expYear } };
      } catch (error) {
        if (error instanceof ProviderRefusal) throw invalid('paymentMethodToken', error.message);
        throw error;
      }
    },
  });

  const signupPlans = billingTool({
    name: 'billing.signup.plans',
    title: 'List the Plans a sign-up chooses from',
    description:
      "Part of the sign-up page's first read (accounts.signup.check): the Plans on offer, each as billing.plans.list answers it for an Account starting it now (launchPrice: the founding price its next place pays), with founding: how many places its open founding cohort has left of how many it has (null when it has none left, or none at all); cardFields, where our payment provider's card fields are; and wallets, the script and public key that show the browser's wallets (Apple Pay, Google Pay) on the page itself, or null. Empty on an install with no billing set up.",
    input: z.object({}),
    output: z.object({
      plans: z.array(Plan.extend({ founding: z.object({ left: z.number().int().nonnegative(), of: z.number().int().positive() }).nullable() })),
      cardFields: z.string().nullable(),
      wallets: z.object({ script: z.string(), key: z.string() }).nullable(),
    }),
    actionClass: 'read',
    principals: ['visitor'],
    nestedIn: ['accounts.signup.check'],
    examples: [{}],
    handler: async () => {
      const listed = (deps.plans ?? []).filter(offered);
      if (listed.length === 0) return { plans: [], cardFields: null, wallets: null };
      const cardFields = deps.provider.cardFields({ providerAccountId: 'platform', setupId: '' }).url;
      const next = new Map(
        (await deps.migrator.query<{ plan_id: string; place: number | null }>('SELECT p.id AS plan_id, billing.founding_next_place(p.id) AS place FROM unnest($1::text[]) AS p (id)', [listed.map((p) => p.id)])).rows.map((r) => [r.plan_id, r.place]),
      );
      const out = [];
      for (const plan of listed) {
        const place = next.get(plan.id) ?? null;
        const index = place === null ? -1 : plan.founding.findIndex((c) => c.throughPlace >= place);
        const cohort = index < 0 ? undefined : plan.founding[index];
        let founding: { left: number; of: number } | null = null;
        if (cohort !== undefined) {
          const first = index === 0 ? 1 : (plan.founding[index - 1]?.throughPlace ?? 0) + 1;
          const taken = (await deps.migrator.query<{ n: number }>('SELECT count(*)::int AS n FROM billing.founding_places WHERE plan_id = $1 AND place BETWEEN $2 AND $3', [plan.id, first, cohort.throughPlace])).rows[0]?.n ?? 0;
          const of = cohort.throughPlace - first + 1;
          founding = of - taken > 0 ? { left: of - taken, of } : null;
        }
        out.push({ ...planOut(plan, place === null ? null : foundingPriceAt(plan, place)), founding });
      }
      return { plans: out, cardFields, wallets: deps.provider.wallets?.() ?? null };
    },
  });

  const room = billingTool({
    name: 'billing.room.check',
    title: 'Check the Plan has room for a Sub-account',
    description: "Whether the Account's Plan allows one more Sub-account open and not paused, and if not, how many it allows and which Plan allows more. Creating, resuming, accepting a handover and undoing a change that reopens a Sub-account ask it.",
    input: z.object({}),
    output: z.object({ ok: z.boolean(), message: z.string().nullable() }),
    actionClass: 'read',
    nestedIn: ['clients.create', 'clients.resume', 'handovers.accept', 'activity-log.undo'],
    examples: [{}],
    handler: async (_input, context) => {
      if (deps.plans === null) return { ok: true, message: null };
      const db = dbOf(context);
      await lockKey(db, 'billing.room', context.tenant.accountId);
      const row = await readRow(db, context.tenant.accountId);
      const plan = planOf(deps, row.planId);
      if (!onPlan(row) || !plan) {
        const refused = (await one<{ m: string | null }>(db, 'SELECT billing.no_plan_refusal_here() AS m'))?.m ?? null;
        return { ok: refused === null, message: refused };
      }
      const open = await openSubAccounts(db);
      const reserved = await paidSignupReservations(db);
      if (reserved > 0 && plan.subAccountLimit !== null && open + reserved >= plan.subAccountLimit) {
        return { ok: false, message: `The ${plan.name} Plan has no available workspace. ${reserved} ${reserved === 1 ? 'space is' : 'spaces are'} reserved for paid sign-ups awaiting setup.` };
      }
      const message = overLimit(deps, plan, open + 1, true);
      return { ok: message === null, message };
    },
  });

  const resale = billingTool({
    name: 'billing.resale.charge',
    title: 'Charge the Account our price for a resold product',
    description:
      "For the payment provider's signed events only, handed on when a client pays the Account for a product it resells (client-plans.provider-events.apply): charges the Account our price for it on its card, as an invoice of its own, once per provider event. Nothing is charged on an install with billing off.",
    input: z.object({
      provider: z.string().min(1),
      eventId: z.string().min(1),
      subAccountId: Id,
      product: z.string().min(1),
      price: z.object({ amountMicros: z.number().int().positive(), currency: z.string().regex(/^[A-Z]{3}$/) }),
      interval: z.enum(['month', 'year']),
    }),
    output: z.object({ invoice: Invoice.nullable() }),
    actionClass: 'irreversible',
    principals: ['provider'],
    examples: [{ provider: 'fake', eventId: 'evt_1', subAccountId: EXAMPLE_ID, product: 'Branded mobile app', price: { amountMicros: 49_000_000, currency: 'USD' }, interval: 'month' }],
    handler: async (input, context) => {
      if (deps.plans === null) return kept(context, { invoice: null });
      const db = dbOf(context);
      const t = now();
      const row = await lockRow(db, context.tenant.accountId, t);
      const key = `billing:resale:${input.provider}:${input.eventId}`;
      const pending = await pendingResale(deps, row.accountId, key);
      if (!pending) await keepTaxRate(deps, row);
      const issued = await one<InvoiceRow & { quote: string }>(db, 'SELECT i.*, to_jsonb(i)::text AS quote FROM billing.issue_resale($1, $2, $3, $4, $5, $6, $7, $8, true) i', [
        row.accountId,
        input.provider,
        input.eventId,
        input.subAccountId,
        `${input.product}, resold`,
        input.price.amountMicros,
        input.price.currency,
        input.interval === 'year' ? 12 : 1,
      ]);
      if (!issued) return kept(context, { invoice: null });
      await mailInvoice(deps, db, row, issued);
      const outcome = await chargeInvoice(deps, db, row, issued, t, key, true, undefined, { kind: 'resale', quote: issued.quote, pending });
      context.activity.event({ type: 'billing.resale.charged', schemaVersion: 1, data: { invoiceId: issued.id, subAccountId: input.subAccountId, paid: outcome.paid } });
      return { invoice: invoiceOut(outcome.invoice) };
    },
  });

  const providerEvents = billingTool({
    name: 'billing.provider-events.apply',
    title: "Apply our payment provider's event to billing",
    description:
      "For our own payment provider's signed events only, handed on by payments.events.receive: a refund of an invoice's payment reverses the tax recorded for that invoice at the provider (Stripe Tax), once per refund, as much as was refunded. Any other event changes nothing.",
    input: z.object({ provider: z.string().min(1), eventId: z.string().min(1), type: z.string().min(1), data: z.record(z.string(), z.unknown()) }),
    output: z.object({ applied: z.boolean() }),
    actionClass: 'irreversible',
    principals: ['provider'],
    nestedIn: ['payments.events.receive'],
    examples: [{ provider: 'fake', eventId: 'evt_1', type: 'refund.succeeded', data: { paymentId: 'pay_1', refundId: 're_1', amountMicros: 49_000_000, currency: 'USD' } }],
    handler: async (input, context) => {
      const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
      const paymentId = text(input.data['paymentId']);
      const refundId = text(input.data['refundId']) ?? text(input.data['reference']);
      const amountMicros = input.data['amountMicros'];
      const currency = text(input.data['currency']);
      if (input.type !== 'refund.succeeded' || paymentId === null || refundId === null || currency === null || typeof amountMicros !== 'number' || !Number.isSafeInteger(amountMicros)) return kept(context, { applied: false });
      const reversed = await reverseTaxOfRefund(deps, context.tenant.accountId, { paymentId, refundId, amountMicros, currency });
      return kept(context, { applied: reversed });
    },
  });

  const limits = billingTool({
    name: 'billing.limits.check',
    title: "Read a limit of the Account's Plan",
    description:
      "A limit of the Account's Plan, for a tool adding what it limits: how many Contacts, active workflows (published or paused), Sites (websites, funnels, stores) or Calendars a Sub-account may hold, or whether a Brand may take its own domains, the rest of a Brand (another Brand, its CSS, wording and system emails), rebilling, or a Sub-account's own carrier (its Twilio or Telnyx account) (0 when the Plan has none of it); null for no limit. With it, the refusal once the limit is reached, naming the limit and the Plan on offer that allows more. Nothing is limited on no Plan or on an install with no billing set up. Only the tools that add these ask it.",
    input: z.object({ limit: z.enum(PLAN_LIMITS) }),
    output: z.object({ limit: z.number().int().nullable(), message: z.string().nullable() }),
    actionClass: 'read',
    scope: 'either',
    principals: [...PRINCIPALS, 'workflow', 'live-ai-agent'],
    nestedIn: LIMITED_BY_PLAN,
    examples: [{ limit: 'contacts' }],
    handler: async (input, context) => {
      if (deps.plans === null) return { limit: null, message: null };
      const found = await deps.migrator.query<{ id: string | null }>("SELECT plan_id AS id FROM billing.accounts WHERE account_id = $1 AND status IN ('trialing', 'active', 'past_due')", [context.tenant.accountId]);
      const id = found.rows[0]?.id ?? null;
      const plan = planOf(deps, id);
      if (!plan) return { limit: null, message: null };
      const limit = limitOf(plan, input.limit);
      return { limit, message: limit === null ? null : limitWords(deps.plans, plan, input.limit, limit) };
    },
  });

  return [plansList, keepActiveList, cardFields, get, estimate, activeList, invoicesList, invoicesGet, invoicesPay, start, change, cancel, paymentMethods, details, room, signupStart, signupCard, signupPlans, resale, providerEvents, limits];
}

const LIMITED_BY_PLAN = [
  'client-plans.room.check',
  'workflows.publish',
  'workflows.rollback',
  'workflows.ab-tests.end',
  'sites.projects.create',
  'sites.projects.copy',
  'sites.projects.generate',
  'sites.generations.step',
  'sites.projects.restore',
  'calendars.create',
  'calendars.duplicate',
  'calendars.restore',
  'brands.domains.add',
  'brands.email-domain.set',
  'brands.create',
  'brands.css.set',
  'brands.wording.set',
  'brands.system-emails.set',
  'rebilling.set',
  'clients.bulk.start',
  'clients.bulk.step',
  'own-providers.connect',
  'own-providers.list',
  'activity-log.undo',
];

const thousands = (n: number) => n.toLocaleString('en');
const counted = (n: number, word: string) => `${thousands(n)} ${word}${n === 1 ? '' : 's'}`;

export function limitWords(plans: readonly PlanConfig[], plan: PlanConfig, limit: PlanLimit, n: number): string {
  const above = planAbove(plans, limit, n);
  const next = above !== undefined && above.id !== plan.id ? above : undefined;
  const allows = (p: PlanConfig) => {
    const m = limitOf(p, limit);
    return m === null ? 'which has no limit' : `which allows ${thousands(m)}`;
  };
  const upgrade = (to: string) => (next === undefined ? 'No Plan on offer allows more.' : `Upgrade to the ${next.name} Plan, ${allows(next)}, ${to}.`);
  const has = (to: string) => (next === undefined ? 'No Plan on offer has it.' : `Upgrade to the ${next.name} Plan ${to}.`);
  switch (limit) {
    case 'contacts':
      return `The ${plan.name} Plan allows ${counted(n, 'Contact')} in a Sub-account, and the limit is reached. ${upgrade('to add more')}`;
    case 'active-workflows':
      return `The ${plan.name} Plan allows ${counted(n, 'active workflow')} (published or paused), and the limit is reached. ${upgrade('to publish more')} Or unpublish one first.`;
    case 'sites':
      return `The ${plan.name} Plan allows ${counted(n, 'Site')} (a website, funnel or store) in a Sub-account, and the limit is reached. ${upgrade('to add more')}`;
    case 'calendars':
      return `The ${plan.name} Plan allows ${counted(n, 'Calendar')} in a Sub-account, and the limit is reached. ${upgrade('to add more')}`;
    case 'brand-domains':
      return `Your own domains for a Brand are not on the ${plan.name} Plan. ${has('to add them')}`;
    case 'branding':
      return `Another Brand, and a Brand's own CSS, wording and system emails, are not on the ${plan.name} Plan. ${has('to use them')}`;
    case 'rebilling':
      return `Rebilling usage to clients is not on the ${plan.name} Plan. ${has('to rebill with your markup')}`;
    case 'own-carrier':
      return `Your own Twilio or Telnyx account is not on the ${plan.name} Plan: texts and calls go through ours, paid from the Wallet. ${has('to connect your own carrier')}`;
  }
}

export function billingUndoTargets(deps: Deps): Record<string, RecordUndoTarget> {
  const versionOf = (column: 'version' | 'details_version') => async (db: ClientBase, place: Place, recordId: string) => {
    const found = await one<{ v: string }>(db, `SELECT ${column}::text AS v FROM billing.accounts WHERE account_id = $1 AND subscription_id = $2 FOR UPDATE`, [place.accountId, recordId]);
    return found ? Number(found.v) : null;
  };
  return {
    [SUBSCRIPTION_KIND]: {
      account: { module: MODULE, action: 'edit' },
      owner: true,
      lockVersion: versionOf('version'),
      async restore(db, place, _recordId, state) {
        const row = await lockRow(db, place.accountId, deps.now());
        const cancelAt = (state as { cancelAt?: string | null } | null)?.cancelAt ?? null;
        row.cancelAt = cancelAt === null ? null : Date.parse(cancelAt);
        row.version += 1;
        await saveRow(db, row);
        return { version: row.version };
      },
    },
    [DETAILS_KIND]: {
      account: { module: MODULE, action: 'edit' },
      lockVersion: versionOf('details_version'),
      async restore(db, place, _recordId, state) {
        const row = await lockRow(db, place.accountId, deps.now());
        const parsed = BillingDetails.safeParse(state);
        row.details = parsed.success ? parsed.data : NO_DETAILS;
        row.detailsVersion += 1;
        await saveRow(db, row);
        return { version: row.detailsVersion };
      },
    },
  };
}

export { format };
