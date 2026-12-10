// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { proveVisitor } from '@mados/shared/turnstile-widget';
import { BrandMark, Button, Icon, Input, Label, Notice, Skeleton, cn } from '@mados/ui';
import { Link } from '@tanstack/react-router';
import { Lock } from 'lucide-react';
import { type FormEvent, type ReactNode, type RefObject, useEffect, useMemo, useRef, useState } from 'react';
import { track } from '../api/analytics.ts';
import type { ToolOutput } from '../api/tools.generated.ts';
import { keepConnect, withConnect } from '../api/oidc.ts';
import { newOperationId, ToolCallError } from '../api/tools.ts';
import { visitorClient } from '../api/visitor.ts';
import { useApp } from '../app-context.tsx';
import { deviceTimeZone } from '../i18n/format.ts';
import { pageTitle } from '../index.ts';
import { BankCheckFrame, bankCheckOver } from '../money/payments/bank-check.tsx';
import { tokenizeCard, useFieldsHeight } from '../shared/card-fields.ts';
import { useHostLegalLinks } from '../shell/brand-look.tsx';
import { browserRegion, withCountry } from './billing-card.tsx';
import { CurrencyPicker } from './currency-picker.tsx';
import { deviceCountry, deviceCurrency } from './device-place.ts';
import { ProblemNotice, problemOf, useSecondsLeft, type Problem } from './sign-in/frame.tsx';
import { WalletRow } from './wallet-row.tsx';
import { isNamedTimeZone } from '@mados/shared/local-time';

interface SignupPlan {
  id: string;
  name: string;
  price: { amountMicros: number; currency: string };
  launchPrice: { amountMicros: number; currency: string } | null;
  extraMinimum: { amountMicros: number; currency: string } | null;
  subAccountLimit: number | null;
  trialDays: number;
  branding: 'none' | 'domains' | 'full';
  annualMonths: number | null;
  founding: { left: number; of: number } | null;
}

type Social = 'google' | 'microsoft' | 'apple';
type Cycle = 'monthly' | 'yearly';

interface Draft {
  planId: string | null;
  cycle: Cycle;
  business: string;
  currency: string;
}
const DRAFT_KEY = 'sign-up.draft';

function readDraft(): Draft | null {
  try {
    const raw = window.sessionStorage.getItem(DRAFT_KEY);
    return raw === null ? null : (JSON.parse(raw) as Draft);
  } catch {
    return null;
  }
}

function keepDraft(draft: Draft): void {
  try {
    window.sessionStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
  } catch {
  }
}

export interface SignUpSearch {
  plan?: string;
  cycle?: string;
  identity?: string;
  id?: string;
  token?: string;
  failed?: string;
}

function periodPrice(plan: SignupPlan, cycle: Cycle): number {
  const monthly = plan.launchPrice?.amountMicros ?? plan.price.amountMicros;
  return cycle === 'yearly' && plan.annualMonths !== null ? monthly * plan.annualMonths : monthly;
}

const isFree = (plan: SignupPlan) => plan.price.amountMicros === 0 && plan.extraMinimum === null;

export function OnePageSignUp({ search }: { search: SignUpSearch }) {
  const { t, format, brand } = useApp();
  const client = useMemo(() => visitorClient(null), []);
  const legal = useHostLegalLinks();
  const draft = useMemo(() => (search.identity !== undefined ? readDraft() : null), [search.identity]);
  const [open, setOpen] = useState<'checking' | 'open' | 'closed'>('checking');
  const [plans, setPlans] = useState<SignupPlan[]>([]);
  const [fieldsUrl, setFieldsUrl] = useState<string | null | undefined>(undefined);
  const [wallets, setWallets] = useState<{ script: string; key: string } | null>(null);
  const [prompt, setPrompt] = useState<ToolOutput<'accounts.signup.check'>['turnstile'] | null>(null);
  const [providers, setProviders] = useState<Social[]>([]);
  const [planId, setPlanId] = useState<string | null>(draft?.planId ?? search.plan ?? null);
  const [cycle, setCycle] = useState<Cycle>(draft?.cycle ?? (search.cycle === 'yearly' ? 'yearly' : 'monthly'));
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [business, setBusiness] = useState(draft?.business ?? '');
  const [currency, setCurrency] = useState(draft?.currency ?? deviceCurrency());
  const [choosingCurrency, setChoosingCurrency] = useState(false);
  const [identity, setIdentity] = useState<{ provider: Social; email: string; proof: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [cardProblem, setCardProblem] = useState<string | null>(null);
  const [priceChanged, setPriceChanged] = useState(false);
  const [check, setCheck] = useState<string | null>(null);
  const [checkEmail, setCheckEmail] = useState<{ email: string; made: boolean } | null>(null);
  const seconds = useSecondsLeft(problem?.until ?? null);
  const frame = useRef<HTMLIFrameElement>(null);
  const checkFrame = useRef<HTMLIFrameElement>(null);
  const widget = useRef<HTMLDivElement>(null);
  const attempt = useRef<{ input: string; id: string } | null>(null);
  const zone = deviceTimeZone();

  const readPlans = async () => {
    const answer = await client.call('accounts.signup.check', { token: 'host' });
    const listed = ((answer.plans ?? []) as unknown as SignupPlan[]).filter((p) => isFree(p) || p.trialDays > 0);
    setPlans(listed);
    setPrompt(answer.turnstile ?? null);
    const country = deviceCountry() ?? browserRegion(navigator.language);
    setFieldsUrl(answer.cardFields ? withCountry(answer.cardFields, country) : null);
    setWallets(answer.wallets ?? null);
    return listed;
  };
  const first = useRef<Promise<SignupPlan[]> | null>(null);
  useEffect(() => {
    let live = true;
    keepConnect(search.identity === undefined);
    first.current ??= readPlans();
    first.current.then(
      (listed) => {
        if (!live) return;
        setOpen('open');
        setPlanId((asked) => (listed.some((p) => p.id === asked) ? asked : (listed.find((p) => p.id === 'agency') ?? listed.at(-1))?.id ?? null));
      },
      (error: unknown) => live && setOpen(error instanceof ToolCallError && error.code === 'unauthenticated' ? 'closed' : 'open'),
    );
    first.current
      .catch(() => [])
      .then(() => client.call('auth.signup-identity.providers', {}))
      .then(
        (answer) => live && setProviders(answer.providers),
        () => undefined,
      );
    return () => {
      live = false;
    };
  }, [client]);

  const plan = plans.find((p) => p.id === planId) ?? null;
  const billingOff = open === 'open' && plans.length === 0;
  const yearly = plan !== null && plan.annualMonths !== null && !isFree(plan) && cycle === 'yearly';
  const shownCycle: Cycle = yearly ? 'yearly' : 'monthly';
  useEffect(() => {
    if (open === 'open' && plan) track('sign-up.viewed', { plan: plan.id, cycle: shownCycle });
  }, [open]);

  useEffect(() => {
    if (search.identity === undefined) return;
    const provider = (['google', 'microsoft', 'apple'] as const).find((p) => p === search.identity);
    const raw = new URLSearchParams(window.location.search);
    const id = raw.get('id');
    const token = raw.get('token');
    window.history.replaceState(null, '', window.location.pathname);
    if (provider === undefined || search.failed !== undefined || id === null || token === null) {
      setProblem({ message: t('signUpPage.socialFailed'), fields: {}, until: null });
      return;
    }
    void (first.current ?? Promise.resolve([]))
      .catch(() => [])
      .then(() => client.call('auth.signup-identity.read', { provider, code: `${id}:${token}` }))
      .then(
        (found) => {
          if (found.name) setName(found.name);
          setEmail(found.email);
          if (found.proof !== null) setIdentity({ provider, email: found.email, proof: found.proof });
        },
        () => setProblem({ message: t('signUpPage.socialFailed'), fields: {}, until: null }),
      );
  }, [client]);

  const continueWith = async (provider: Social) => {
    track('sign-up.social-chosen', { provider });
    keepDraft({ planId, cycle, business, currency });
    try {
      const started = await client.call('auth.signup-identity.start', { provider });
      window.location.assign(started.url);
    } catch (error) {
      setProblem(problemOf(error, t('signUpPage.socialFailed')));
    }
  };

  const failed = (step: 'card' | 'price' | 'check' | 'form' | 'in-use') => track('sign-up.failed', { plan: plan?.id ?? 'none', step });

  const create = async (token: string | null, fresh: boolean) => {
    const country = deviceCountry();
    const input = {
      name: name.trim(),
      accountName: business.trim(),
      email: (identity?.email ?? email).trim(),
      acceptTerms: true,
      ...(plan === null ? {} : { planId: plan.id, interval: shownCycle === 'yearly' ? ('year' as const) : ('month' as const), acceptedPriceMicros: periodPrice(plan, shownCycle) }),
      ...(token === null ? {} : { paymentMethodToken: token }),
      currency,
      ...(isNamedTimeZone(zone) ? { timeZone: zone } : {}),
      ...(country ? { country } : {}),
      ...(identity ? { identity: identity.proof } : {}),
    };
    let response: string | undefined;
    if (prompt && widget.current) response = await proveVisitor(widget.current, prompt);
    const snapshot = JSON.stringify(input);
    if (fresh || attempt.current?.input !== snapshot) attempt.current = { input: snapshot, id: newOperationId() };
    return client.call('accounts.signup.create', input, attempt.current.id, response);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || (!plan && !billingOff)) return;
    setBusy(true);
    setProblem(null);
    setCardProblem(null);
    let token: string | null = null;
    if (plan && !isFree(plan)) {
      try {
        token = await tokenizeCard(frame.current, t('account.billing.card.silent'));
      } catch (caught) {
        setCardProblem(caught instanceof Error ? caught.message : String(caught));
        failed('card');
        setBusy(false);
        return;
      }
      track('sign-up.card-entered', { plan: plan.id });
    }
    await finish(token);
  };

  const withWallet = async (token: string) => {
    setBusy(true);
    setProblem(null);
    setCardProblem(null);
    if (plan) track('sign-up.card-entered', { plan: plan.id });
    await finish(token);
  };

  const finish = async (token: string | null) => {
    try {
      let made = await create(token, false);
      if (made.status === 'check' && made.check) {
        const over = bankCheckOver(checkFrame);
        setCheck(made.check.url);
        const result = await over;
        setCheck(null);
        if (!result.ok) {
          setCardProblem(result.message ?? t('account.billing.card.checkFailed'));
          failed('check');
          return;
        }
        made = await create(token, true);
      }
      attempt.current = null;
      if ((made.status === 'created' && made.next) || made.status === 'confirm-email') {
        track('sign-up.account-created', { plan: plan?.id ?? 'none', cycle: shownCycle, trial: plan !== null && !isFree(plan) });
        try {
          window.sessionStorage.removeItem(DRAFT_KEY);
        } catch {
        }
        if (made.next) window.location.assign(withConnect(made.next));
        else setCheckEmail({ email: made.email, made: true });
        return;
      }
      failed('in-use');
      setCheckEmail({ email: made.email, made: false });
    } catch (error) {
      if (error instanceof ToolCallError && error.code !== 'network') attempt.current = null;
      if (error instanceof ToolCallError && error.fieldMessage('acceptedPriceMicros') !== null) {
        await readPlans().catch(() => undefined);
        setPriceChanged(true);
        failed('price');
      } else if (error instanceof ToolCallError && error.fieldMessage('paymentMethodToken') !== null) {
        setCardProblem(error.fieldMessage('paymentMethodToken'));
        failed('card');
      } else {
        if (error instanceof ToolCallError && (error.code === 'unauthenticated' || error.code === 'forbidden')) setProblem({ message: t('signUp.notHere'), fields: {}, until: null });
        else setProblem(problemOf(error, t('signIn.failedDescription')));
        failed('form');
      }
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    document.title = pageTitle(t('signUpPage.title'), brand.name);
  }, [t, brand.name]);

  if (open === 'closed') {
    return (
      <Shell>
        <div className="mx-auto flex max-w-120 flex-col gap-3 py-16" data-testid="sign-up-closed">
          <h1 className="text-title-lg text-text">{t('signUp.closed')}</h1>
          <p className="text-body text-text-secondary">{t('signUp.notHere')}</p>
          <Link to="/sign-in" className="self-start text-body-medium text-text-accent underline">
            {t('signUp.signIn')}
          </Link>
        </div>
      </Shell>
    );
  }
  if (checkEmail !== null) {
    return (
      <Shell>
        <div className="mx-auto flex max-w-120 flex-col gap-3 py-16" data-testid="sign-up-check-email">
          <h1 className="text-title-lg text-text">{t('signUpPage.checkEmail')}</h1>
          <p className="text-body text-text-secondary">{t(checkEmail.made ? 'signUpPage.confirmEmailBody' : 'signUpPage.checkEmailBody', { email: checkEmail.email })}</p>
        </div>
      </Shell>
    );
  }

  const field = (key: string) => problem?.fields[key];
  const shownFields = ['name', 'email', 'accountName', 'workspaceAddress'];
  const general = problem !== null && (problem.until !== null || !Object.keys(problem.fields).some((key) => shownFields.includes(key))) ? problem : null;
  const free = (plan !== null && isFree(plan)) || billingOff;
  const due = plan === null ? 0 : periodPrice(plan, shownCycle);
  const chargeDate = plan === null ? null : new Date(Date.now() + plan.trialDays * 86_400_000);
  const providerNames: Record<Social, string> = { google: t('signIn.google'), microsoft: t('signIn.microsoft'), apple: t('signIn.apple') };
  const legalLink = (href: string | null | undefined, words: string, testId: string): ReactNode =>
    href ? (
      <a key={testId} href={href} target="_blank" rel="noreferrer noopener" className="text-text underline decoration-border-strong underline-offset-2 hover:decoration-text" data-testid={testId}>
        {words}
      </a>
    ) : (
      <span key={testId}>{words}</span>
    );
  const consent = (free ? t('signUpPage.consentNoCard') : t('signUpPage.consentTrial', { brand: brand.name, amount: plan ? format.micros(due, plan.price.currency) : '', period: shownCycle === 'yearly' ? t('signUpPage.year') : t('signUpPage.month'), date: chargeDate ? format.date(chargeDate) : '' }))
    .split(/(\{terms\}|\{privacy\})/)
    .map((part) => (part === '{terms}' ? legalLink(legal?.termsUrl, t('signUpPage.terms'), 'sign-up-terms') : part === '{privacy}' ? legalLink(legal?.privacyUrl, t('signUpPage.privacy'), 'sign-up-privacy') : part));
  const ready = name.trim() !== '' && (identity !== null || email.trim() !== '') && business.trim() !== '' && ((plan !== null && (isFree(plan) || fieldsUrl !== undefined)) || billingOff);

  return (
    <Shell>
      <div className="mx-auto grid w-full max-w-260 gap-6 px-4 pt-4 pb-12 sm:px-6 lg:grid-cols-11 lg:gap-12 lg:pt-12" data-testid="sign-up">
        <section className="flex flex-col gap-5 lg:sticky lg:top-12 lg:col-span-5 lg:self-start" aria-labelledby="sign-up-title">
          <div className="flex flex-col gap-1.5">
            <h1 id="sign-up-title" className="text-title-xl text-text">
              {t('signUpPage.title')}
            </h1>
            <p className="text-body text-text-secondary">{t('signUpPage.lead')}</p>
          </div>
          {billingOff ? null : plan === null ? (
            <Skeleton className="h-80 w-full rounded-xl" />
          ) : (
            <PlanSummary
              plans={plans}
              plan={plan}
              cycle={shownCycle}
              onPlan={(id) => {
                setPlanId(id);
                setPriceChanged(false);
              }}
              onCycle={setCycle}
              chargeDate={chargeDate}
            />
          )}
        </section>

        <form className="flex flex-col gap-6 rounded-xl border border-border bg-surface p-5 shadow-xs sm:p-6 lg:col-span-6" onSubmit={(e) => void submit(e)} noValidate data-testid="sign-up-form">
          <fieldset className="flex flex-col gap-4">
            <legend className="sr-only">{t('signUpPage.you')}</legend>
            {identity === null && providers.length > 0 ? (
              <>
                <div className={cn('grid gap-2', providers.length === 2 && 'sm:grid-cols-2', providers.length === 3 && 'grid-cols-3')}>
                  {providers.map((p) => (
                    <Button key={p} type="button" size="lg" className="w-full" disabled={busy} onClick={() => void continueWith(p)} aria-label={t('signUpPage.continueWith', { provider: providerNames[p] })} data-testid={`sign-up-social-${p}`}>
                      <ProviderMark provider={p} />
                      {providers.length === 3 ? providerNames[p] : t('signUpPage.continueWith', { provider: providerNames[p] })}
                    </Button>
                  ))}
                </div>
                <div className="flex items-center gap-3 text-small text-text-muted" aria-hidden="true">
                  <span className="h-px flex-1 bg-border" />
                  {t('signUpPage.or')}
                  <span className="h-px flex-1 bg-border" />
                </div>
              </>
            ) : null}
            {identity !== null ? (
              <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-surface-subtle px-3 py-2.5" data-testid="sign-up-identity">
                <span className="flex min-w-0 items-center gap-2 text-body text-text">
                  <ProviderMark provider={identity.provider} />
                  <span className="truncate">{t('signUpPage.signedInAs', { provider: providerNames[identity.provider], email: identity.email })}</span>
                </span>
                <button
                  type="button"
                  className="shrink-0 text-small text-text-accent hover:underline"
                  onClick={() => {
                    setIdentity(null);
                    setEmail('');
                  }}
                >
                  {t('signUpPage.useOther')}
                </button>
              </div>
            ) : null}
            <div className={cn('grid gap-4', identity === null && 'sm:grid-cols-2')}>
              <TextField id="sign-up-name" label={t('signUpPage.name')} value={name} onChange={setName} error={field('name')} autoComplete="name" />
              {identity === null ? <TextField id="sign-up-email" label={t('signUpPage.email')} value={email} onChange={setEmail} error={field('email')} type="email" autoComplete="email" /> : null}
            </div>
            <div className="flex flex-col gap-1.5">
              <TextField id="sign-up-business" label={t('signUpPage.business')} value={business} onChange={setBusiness} error={field('accountName') ?? field('workspaceAddress')} autoComplete="organization" />
              <p className="text-small text-text-muted" data-testid="sign-up-business-hint">
                {t('signUpPage.businessHint', { zone: zone.replace(/_/g, ' ') })}{' '}
                {choosingCurrency ? null : (
                  <>
                    {t('signUpPage.currency', { currency })}{' '}
                    <button type="button" className="text-text-accent hover:underline" onClick={() => setChoosingCurrency(true)} data-testid="sign-up-currency-change">
                      {t('signUpPage.change')}
                    </button>
                  </>
                )}
              </p>
              {choosingCurrency ? (
                <div className="flex flex-col gap-1">
                  <Label htmlFor="sign-up-currency">{t('profile.currency')}</Label>
                  <CurrencyPicker id="sign-up-currency" value={currency} onChange={setCurrency} testId="sign-up-currency" />
                  <p className="text-small text-text-muted">{t('signUpPage.currencyHint')}</p>
                </div>
              ) : null}
            </div>
          </fieldset>

          <fieldset className={cn('flex flex-col gap-2', free && 'hidden')}>
            <legend className="flex w-full items-baseline justify-between gap-3 pb-1.5">
              <span className="text-body-medium text-text">{t('signUpPage.card')}</span>
              <span className="inline-flex items-center gap-1 text-small text-text-muted">
                <Icon icon={Lock} size="sm" />
                {t('signUpPage.secure')}
              </span>
            </legend>
            {check ? (
              <div className="flex flex-col gap-2">
                <p className="text-body text-text-secondary">{t('signUpPage.cardChecking')}</p>
                <BankCheckFrame url={check} title={t('account.billing.card.checkTitle')} frame={checkFrame} />
              </div>
            ) : null}
            {wallets && plan && !check ? (
              <WalletRow
                wallets={wallets}
                currency={plan.price.currency}
                mayOpen={() => {
                  if (busy || seconds > 0) return false;
                  if (!ready) {
                    setCardProblem(t('signUpPage.walletFirst'));
                    return false;
                  }
                  return true;
                }}
                onToken={withWallet}
                onProblem={(message) => setCardProblem(message || t('account.billing.card.silent'))}
              />
            ) : null}
            <div className={cn(check && 'hidden')}>
              {fieldsUrl === undefined ? (
                <Skeleton className="h-40 w-full" />
              ) : fieldsUrl === null ? (
                <Notice tone="warning" title={t('account.billing.card.unavailable')} />
              ) : (
                <CardFrame url={fieldsUrl} frame={frame} title={t('account.billing.card.fields')} />
              )}
            </div>
            {cardProblem ? (
              <p role="alert" className="text-small text-danger" data-testid="sign-up-card-problem">
                {cardProblem}
              </p>
            ) : (
              <p className="text-small text-text-muted">{t('signUpPage.cardWhyTrial')}</p>
            )}
          </fieldset>

          {priceChanged && plan ? (
            <Notice tone="warning" title={t('signUpPage.priceChanged')} description={t('signUpPage.priceChangedBody', { plan: plan.name, price: format.micros(due, plan.price.currency) })} data-testid="sign-up-price-changed" />
          ) : null}
          {prompt ? <div ref={widget} data-testid="sign-up-visitor-check" /> : null}
          <ProblemNotice problem={general} seconds={seconds} title={t('signUp.failed')} />

          <div className="flex flex-col gap-3">
            <Button type="submit" variant="primary" size="lg" className="w-full" disabled={busy || seconds > 0 || !ready} data-testid="sign-up-submit">
              {busy ? t('signUpPage.working') : priceChanged && plan && !free ? t('signUpPage.confirmPrice', { price: format.micros(due, plan.price.currency) }) : free ? t('signUpPage.createWorkspace') : t('signUpPage.startTrial')}
            </Button>
            <p className="text-small text-text-muted" data-testid="sign-up-consent">
              {consent}
            </p>
          </div>
        </form>
      </div>
    </Shell>
  );
}

function Shell({ children }: { children: ReactNode }) {
  const { t, brand } = useApp();
  return (
    <main className="min-h-dvh bg-bg">
      <header className="mx-auto flex w-full max-w-260 items-center justify-between gap-4 px-4 py-4 sm:px-6">
        <span className="flex items-center gap-2">
          <BrandMark name={brand.name} logoUrl={brand.logoUrl} darkLogoUrl={brand.darkLogoUrl} />
          <span className="text-product-name text-text">{brand.name}</span>
        </span>
        <span className="text-small text-text-secondary">
          <span className="hidden sm:inline">{t('signUpPage.haveWorkspace')} </span>
          <Link to="/sign-in" className="text-text-accent hover:underline" data-testid="sign-up-sign-in">
            {t('signUpPage.signIn')}
          </Link>
        </span>
      </header>
      {children}
    </main>
  );
}

function PlanSummary({ plans, plan, cycle, onPlan, onCycle, chargeDate }: { plans: SignupPlan[]; plan: SignupPlan; cycle: Cycle; onPlan: (id: string) => void; onCycle: (cycle: Cycle) => void; chargeDate: Date | null }) {
  const { t, format } = useApp();
  const free = isFree(plan);
  const currency = plan.price.currency;
  const perMonth = plan.launchPrice?.amountMicros ?? plan.price.amountMicros;
  const due = periodPrice(plan, cycle);
  const shown = cycle === 'yearly' && plan.annualMonths !== null ? due : perMonth;
  const list = cycle === 'yearly' && plan.annualMonths !== null ? plan.price.amountMicros * 12 : plan.price.amountMicros;
  const limit = plan.subAccountLimit === null ? t('signUpPage.unlimited') : plan.subAccountLimit === 1 ? t('signUpPage.limitOne') : t('signUpPage.limitMany', { count: format.number(plan.subAccountLimit) });
  const branding = plan.branding === 'full' ? t('signUpPage.brandingFull') : plan.branding === 'domains' ? t('signUpPage.brandingDomains') : null;
  return (
    <div className="flex flex-col rounded-xl border border-border bg-surface shadow-xs" data-testid="sign-up-summary" data-plan={plan.id}>
      <div className="flex flex-col gap-4 p-5 sm:p-6">
        <Segmented label={t('signUpPage.plan')} value={plan.id} onChange={onPlan} options={plans.map((p) => ({ value: p.id, label: p.name }))} testId="sign-up-plan" />
        {free || plan.annualMonths === null ? null : (
          <Segmented
            label={t('signUpPage.billing')}
            value={cycle}
            onChange={(v) => onCycle(v === 'yearly' ? 'yearly' : 'monthly')}
            options={[
              { value: 'monthly', label: t('signUpPage.monthly') },
              { value: 'yearly', label: t('signUpPage.yearly'), ...(12 - plan.annualMonths > 0 ? { note: t('signUpPage.yearlySaves', { months: format.number(12 - plan.annualMonths) }) } : {}) },
            ]}
            testId="sign-up-cycle"
          />
        )}
        <div className="flex flex-col gap-1">
          <p className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-figure text-text tabular-nums" data-testid="sign-up-price">
              {format.micros(free ? 0 : shown, currency)}
            </span>
            <span className="text-body text-text-secondary">{free ? t('signUpPage.freeForever') : cycle === 'yearly' ? t('signUpPage.perYear') : t('signUpPage.perMonth')}</span>
            {!free && shown < list ? <span className="text-body text-text-muted line-through tabular-nums">{format.micros(list, currency)}</span> : null}
          </p>
          <p className="text-small text-text-secondary">{[limit, branding].filter((x) => x !== null).join(' · ')}</p>
        </div>
        {!free && plan.launchPrice !== null && plan.founding !== null ? <FoundingPlaces plan={plan} left={plan.founding.left} of={plan.founding.of} /> : null}
      </div>
      <dl className="flex flex-col gap-2.5 border-t border-border px-5 py-4 text-body sm:px-6" data-testid="sign-up-due">
        <Line term={t('signUpPage.dueToday')} value={<span className="text-body-medium text-text">{format.micros(0, currency)}</span>} />
        {free ? (
          <>
            <Line term={t('signUpPage.monthlyFee')} value={t('signUpPage.none')} />
            <Line term={t('signUpPage.usage')} value={t('signUpPage.usageWallet')} />
          </>
        ) : (
          <>
            <Line term={t('signUpPage.trial')} value={t('signUpPage.trialDays', { days: format.number(plan.trialDays) })} />
            <Line term={t('signUpPage.firstCharge')} value={chargeDate ? t('signUpPage.firstChargeOn', { amount: format.micros(due, currency), date: format.date(chargeDate) }) : ''} />
          </>
        )}
      </dl>
      <p className="border-t border-border px-5 py-4 text-small text-text-secondary sm:px-6" data-testid="sign-up-cancel">
        {free ? t('signUpPage.freeCancel') : t('signUpPage.cancel', { date: chargeDate ? format.date(chargeDate) : '' })} {t('signUpPage.tax')}
      </p>
    </div>
  );
}

function Line({ term, value }: { term: string; value: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4">
      <dt className="text-text-secondary">{term}</dt>
      <dd className="text-end text-text tabular-nums">{value}</dd>
    </div>
  );
}

function FoundingPlaces({ plan, left, of }: { plan: SignupPlan; left: number; of: number }) {
  const { t } = useApp();
  return (
    <div className="flex flex-col gap-2 rounded-lg bg-surface-subtle p-3 ring-1 ring-border" data-testid="sign-up-founding">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-small-medium text-text">{t('signUpPage.founding')}</span>
        <span className="shrink-0 text-small text-text-secondary tabular-nums">{t('signUpPage.foundingLeft', { left: String(left), of: String(of) })}</span>
      </div>
      {of <= 40 ? (
        <div className="flex gap-0.5" aria-hidden="true">
          {Array.from({ length: of }, (_, i) => (
            <span key={i} className={cn('h-1.5 flex-1 rounded-full', i < of - left ? 'bg-border-strong' : 'bg-accent')} />
          ))}
        </div>
      ) : null}
      <span className="text-small text-text-muted">{t('signUpPage.foundingKept', { plan: plan.name })}</span>
    </div>
  );
}

function Segmented({ label, value, onChange, options, testId }: { label: string; value: string; onChange: (value: string) => void; options: { value: string; label: string; note?: string }[]; testId: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="grid auto-cols-fr grid-flow-col gap-1 rounded-lg bg-chip p-1" data-testid={testId}>
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={on}
            onClick={() => onChange(o.value)}
            className={cn(
              'flex min-h-9 items-center justify-center gap-1.5 rounded-md px-3 text-small-medium transition-colors focus-visible:outline-2 focus-visible:outline-focus',
              on ? 'bg-surface text-text shadow-xs ring-1 ring-border' : 'text-text-secondary hover:text-text',
            )}
            data-testid={`${testId}-${o.value}`}
          >
            {o.label}
            {o.note ? <span className={cn('text-caption', on ? 'text-text-accent' : 'text-text-muted')}>{o.note}</span> : null}
          </button>
        );
      })}
    </div>
  );
}

function TextField({ id, label, value, onChange, error, type = 'text', autoComplete }: { id: string; label: string; value: string; onChange: (value: string) => void; error: string | undefined; type?: 'text' | 'email'; autoComplete: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} name={id} type={type} autoComplete={autoComplete} required value={value} onChange={(e) => onChange(e.target.value)} aria-invalid={error ? true : undefined} aria-describedby={error ? `${id}-error` : undefined} data-testid={id} />
      {error ? (
        <p id={`${id}-error`} className="text-small text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function CardFrame({ url, frame, title }: { url: string; frame: RefObject<HTMLIFrameElement | null>; title: string }) {
  useFieldsHeight(frame);
  return (
    <div className="light rounded-md border border-border bg-surface">
      <iframe ref={frame} title={title} src={url} allow="payment" className="block h-40 w-full rounded-md" data-testid="sign-up-card-fields" />
    </div>
  );
}

function ProviderMark({ provider }: { provider: Social }) {
  if (provider !== 'apple') return <img src={`/marks/${provider}.svg`} alt="" className="size-4" />;
  return (
    <svg viewBox="0 0 18 18" className="size-4 fill-current" aria-hidden="true">
      <path d="M14.94 9.56c-.02-2.04 1.67-3.02 1.74-3.07-.95-1.39-2.43-1.58-2.95-1.6-1.25-.13-2.45.74-3.09.74-.64 0-1.62-.72-2.67-.7a3.95 3.95 0 0 0-3.33 2.03c-1.42 2.47-.36 6.12 1.02 8.12.68.98 1.48 2.08 2.53 2.04 1.02-.04 1.4-.66 2.63-.66 1.23 0 1.58.66 2.65.64 1.1-.02 1.79-.99 2.46-1.98a8.6 8.6 0 0 0 1.11-2.29 3.56 3.56 0 0 1-2.1-3.27ZM12.92 3.55A3.6 3.6 0 0 0 13.75.94a3.7 3.7 0 0 0-2.38 1.23 3.45 3.45 0 0 0-.85 2.5 3.06 3.06 0 0 0 2.4-1.12Z" />
    </svg>
  );
}
