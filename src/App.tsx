import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { User } from 'firebase/auth';
import { CustomerOrderView } from './components/CustomerOrderView.tsx';
import {
  getGoogleAccessToken,
  googleSignIn,
  googleSignOut,
  initGoogleAuth,
} from './lib/googleSheetsAuth.ts';
import type {
  CustomerCombinedOrderDTO,
  CustomerPortalReadinessReport,
  DemoOrderScenarioHint,
  ViewOrderResponseDTO,
} from './types/portal.ts';

const HELP_CENTRE_URL = 'https://www.jeepapparel.co.za/pages/faqs';

function generateFiveDigitRef(): string {
  return String(Math.floor(10000 + Math.random() * 90000));
}

function extractSupportRecipientEmail(supportMailtoHref?: string): string {
  if (!supportMailtoHref || !supportMailtoHref.toLowerCase().startsWith('mailto:')) {
    return '';
  }
  return supportMailtoHref.slice('mailto:'.length).split('?')[0].trim();
}

export default function App() {
  const [orderNumberInput, setOrderNumberInput] = useState('');
  const [emailInput, setEmailInput] = useState('');
  const [supportRefCode, setSupportRefCode] = useState<string>(() => generateFiveDigitRef());
  const [submitting, setSubmitting] = useState(false);
  const [loadingProgress, setLoadingProgress] = useState(0);
  const [loadingStage, setLoadingStage] = useState('Verifying order details...');
  const [lookupError, setLookupError] = useState<string | null>(null);

  // Order-scoped session stored strictly in React memory (never browser storage or URL params)
  const [sessionToken, setSessionToken] = useState<string | null>(null);
  const [verifiedOrder, setVerifiedOrder] = useState<CustomerCombinedOrderDTO | null>(null);

  const [demoScenarios, setDemoScenarios] = useState<DemoOrderScenarioHint[]>([]);
  const [readinessReport, setReadinessReport] = useState<CustomerPortalReadinessReport | null>(
    null
  );

  const [googleUser, setGoogleUser] = useState<User | null>(null);
  const [googleSyncing, setGoogleSyncing] = useState(false);
  const [googleSyncError, setGoogleSyncError] = useState<string | null>(null);

  const fetchPortalMode = useCallback(async () => {
    try {
      const [readinessRes, scenariosRes] = await Promise.all([
        fetch('/api/readiness'),
        fetch('/api/demo/scenarios'),
      ]);
      if (readinessRes.ok) {
        const data = (await readinessRes.json()) as CustomerPortalReadinessReport;
        setReadinessReport(data);
      }
      if (scenariosRes.ok) {
        const scData = (await scenariosRes.json()) as {
          demoMode?: boolean;
          scenarios?: DemoOrderScenarioHint[];
        };
        setDemoScenarios(scData.demoMode ? scData.scenarios || [] : []);
      }
    } catch {
      // Non-blocking background check
    }
  }, []);

  const syncWarehouseSheet = useCallback(
    async (accessToken: string) => {
      setGoogleSyncing(true);
      setGoogleSyncError(null);
      try {
        const res = await fetch('/api/warehouse-sheets/sync', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
        });
        const data = (await res.json()) as { ok?: boolean; error?: string };
        if (!res.ok || !data.ok) {
          setGoogleSyncError(data.error || 'Could not sync Google Sheet.');
          return;
        }
        await fetchPortalMode();
      } catch {
        setGoogleSyncError('Could not connect to sync Google Sheet.');
      } finally {
        setGoogleSyncing(false);
      }
    },
    [fetchPortalMode]
  );

  useEffect(() => {
    void fetchPortalMode();
  }, [fetchPortalMode]);

  useEffect(() => {
    const unsubscribe = initGoogleAuth(
      (user, accessToken) => {
        setGoogleUser(user);
        void syncWarehouseSheet(accessToken);
      },
      () => {
        setGoogleUser(null);
      }
    );
    return () => unsubscribe();
  }, [syncWarehouseSheet]);

  useEffect(() => {
    if (!submitting) {
      return;
    }

    setLoadingProgress(8);
    setLoadingStage('Verifying order & checkout email...');

    const timer = window.setInterval(() => {
      setLoadingProgress((prev) => {
        if (prev >= 92) return prev;
        const step = prev < 30 ? 5 : prev < 58 ? 4 : prev < 78 ? 2 : 1;
        const next = Math.min(92, prev + step);
        if (next < 28) {
          setLoadingStage('Verifying order & warehouse shipments...');
        } else if (next < 54) {
          setLoadingStage('Checking warehouse notice sheet (missing items & unfulfilled)...');
        } else if (next < 76) {
          setLoadingStage('Checking ReturnGO RMA records...');
        } else {
          setLoadingStage('Searching Freshdesk tickets by email...');
        }
        return next;
      });
    }, 180);

    return () => window.clearInterval(timer);
  }, [submitting]);

  async function handleViewOrder(e: FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setLookupError(null);

    try {
      const res = await fetch('/api/orders/view', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderNumber: orderNumberInput,
          email: emailInput,
        }),
      });
      const data = (await res.json()) as ViewOrderResponseDTO & { error?: string };

      if (!res.ok || !data.sessionToken || !data.order) {
        setLookupError(
          data.error || 'We couldn’t verify those details. Check the order number and checkout email.'
        );
        return;
      }

      setLoadingProgress(100);
      setLoadingStage('Order details ready');
      await new Promise((resolve) => window.setTimeout(resolve, 180));

      setSessionToken(data.sessionToken);
      setVerifiedOrder(data.order);
      setOrderNumberInput('');
      setEmailInput('');
      window.scrollTo({ top: 0, behavior: 'auto' });
    } catch {
      setLookupError('We couldn’t verify your order right now. Please try again shortly.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleCloseOrderSession() {
    if (sessionToken) {
      try {
        await fetch('/api/orders/logout', {
          method: 'POST',
          headers: { Authorization: `Bearer ${sessionToken}` },
        });
      } catch {
        // Ignore network errors on logout
      }
    }
    setSessionToken(null);
    setVerifiedOrder(null);
    setLookupError(null);
  }

  async function handleGoogleSignIn() {
    setGoogleSyncError(null);
    try {
      const result = await googleSignIn();
      if (result) {
        setGoogleUser(result.user);
        await syncWarehouseSheet(result.accessToken);
      }
    } catch (err) {
      setGoogleSyncError(
        err instanceof Error ? err.message : 'Google sign-in could not be completed.'
      );
    }
  }

  async function handleManualSheetSync() {
    const token = getGoogleAccessToken();
    if (!token) {
      await handleGoogleSignIn();
      return;
    }
    await syncWarehouseSheet(token);
  }

  async function handleGoogleSignOut() {
    setGoogleSyncError(null);
    await googleSignOut();
    setGoogleUser(null);
    try {
      await fetch('/api/warehouse-sheets/clear', { method: 'POST' });
    } catch {
      // Ignore network errors on clear
    }
    void fetchPortalMode();
  }

  function buildPreloadedSupportMailto(): string {
    const recipient = extractSupportRecipientEmail(readinessReport?.supportMailtoHref);
    const trimmedEmail = emailInput.trim();
    const trimmedOrder = orderNumberInput.trim();
    const subject = `Customer Enquiry Portal Request #${supportRefCode} | ${
      trimmedEmail || '[Your email address]'
    }`;
    const bodyLines = [
      'Hello Jeep Apparel Support Team,',
      '',
      'I need assistance finding my order on the Customer Enquiry Portal.',
      '',
      `Request reference: #${supportRefCode}`,
      trimmedOrder ? `Order number entered: ${trimmedOrder}` : null,
      trimmedEmail ? `Customer email address: ${trimmedEmail}` : null,
    ].filter((line): line is string => line !== null);

    return `mailto:${recipient}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(
      bodyLines.join('\n')
    )}`;
  }

  const isDemoMode = readinessReport ? !readinessReport.liveCustomerAccessEnabled : false;
  const wheelRadius = 38;
  const wheelCircumference = 2 * Math.PI * wheelRadius;
  const wheelOffset = wheelCircumference - (loadingProgress / 100) * wheelCircumference;

  return (
    <div className="min-h-dvh flex flex-col bg-[#F4F4F1] text-zinc-900 relative">
      {submitting && (
        <div
          role="status"
          aria-live="polite"
          aria-label="Loading order details"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 backdrop-blur-sm p-4"
        >
          <div className="w-full max-w-xs rounded-3xl border border-[#E2E4DD] bg-white p-6 shadow-2xl flex flex-col items-center text-center space-y-4">
            <div className="relative w-24 h-24 flex items-center justify-center">
              <svg className="w-24 h-24 -rotate-90" viewBox="0 0 96 96" aria-hidden="true">
                <circle
                  cx="48"
                  cy="48"
                  r={wheelRadius}
                  fill="none"
                  stroke="#E2E4DD"
                  strokeWidth="8"
                />
                <circle
                  cx="48"
                  cy="48"
                  r={wheelRadius}
                  fill="none"
                  stroke="#3B4D2B"
                  strokeWidth="8"
                  strokeLinecap="round"
                  strokeDasharray={wheelCircumference}
                  strokeDashoffset={wheelOffset}
                  className="transition-[stroke-dashoffset] duration-200 ease-out"
                />
              </svg>
              <span className="absolute text-base font-bold font-mono tabular-nums text-[#3B4D2B]">
                {loadingProgress}%
              </span>
            </div>
            <div className="space-y-1">
              <div className="text-sm font-bold text-zinc-900">Loading your order details</div>
              <p className="text-xs text-zinc-600 leading-relaxed min-h-[2.25rem]">
                {loadingStage}
              </p>
            </div>
          </div>
        </div>
      )}

      <div
        className={`min-h-dvh flex flex-col transition-all duration-200 ${
          submitting ? 'blur-sm pointer-events-none select-none' : ''
        }`}
      >
      <header className="sticky top-0 z-30 bg-white/95 backdrop-blur-sm border-b border-[#E2E4DD]">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 min-h-14 py-2 flex items-center justify-between sm:grid sm:grid-cols-[1fr_auto_1fr] gap-2 sm:gap-3">
          <div className="hidden sm:block" aria-hidden="true" />

          <a
            href="/"
            onClick={(e) => {
              e.preventDefault();
              if (verifiedOrder) {
                void handleCloseOrderSession();
              }
            }}
            className="sm:justify-self-center font-display text-base sm:text-xl font-bold tracking-tight text-[#3B4D2B] whitespace-nowrap"
          >
            CUSTOMER ENQUIRY PORTAL
          </a>

          <div className="sm:justify-self-end flex items-center gap-2 shrink-0">
            {sessionToken ? (
              <button
                type="button"
                onClick={handleCloseOrderSession}
                className="min-h-[36px] rounded-xl bg-[#3B4D2B] px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-[#2C3B20] transition-colors whitespace-nowrap"
              >
                Exit order
              </button>
            ) : googleUser ? (
              <>
                <button
                  type="button"
                  onClick={handleManualSheetSync}
                  disabled={googleSyncing}
                  className="min-h-[36px] rounded-xl border border-[#D4D7CE] bg-white px-3 py-1.5 text-xs font-semibold text-zinc-800 hover:bg-[#F3F5F0] disabled:opacity-60 transition-colors whitespace-nowrap"
                >
                  {googleSyncing ? 'Syncing...' : 'Sync Sheets'}
                </button>
                <button
                  type="button"
                  onClick={handleGoogleSignOut}
                  className="min-h-[36px] rounded-xl border border-[#D4D7CE] bg-white px-3 py-1.5 text-xs font-semibold text-zinc-700 hover:bg-zinc-100 transition-colors whitespace-nowrap"
                >
                  Sign out
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={handleGoogleSignIn}
                className="gsi-material-button inline-flex items-center justify-center gap-2.5 h-9 rounded bg-white border border-[#747775] px-3 text-[13px] font-medium text-[#1f1f1f] tracking-[0.25px] hover:shadow-[0_1px_2px_0_rgba(60,64,67,0.30),0_1px_3px_1px_rgba(60,64,67,0.15)] hover:bg-[#f8faff] active:bg-[#f1f3f4] transition-all whitespace-nowrap cursor-pointer"
              >
                <svg className="w-[18px] h-[18px] shrink-0" viewBox="0 0 48 48" aria-hidden="true">
                  <path
                    fill="#EA4335"
                    d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
                  />
                  <path
                    fill="#4285F4"
                    d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
                  />
                  <path
                    fill="#FBBC05"
                    d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
                  />
                  <path
                    fill="#34A853"
                    d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
                  />
                </svg>
                <span>Sign in with Google</span>
              </button>
            )}
          </div>
        </div>
        {googleSyncError && !sessionToken && (
          <div
            role="alert"
            className="border-t border-red-200 bg-red-50 px-4 py-2 text-center text-xs text-red-800"
          >
            {googleSyncError}
          </div>
        )}
      </header>

      <main
        className={`flex-1 max-w-5xl w-full mx-auto px-4 sm:px-6 ${
          verifiedOrder && sessionToken
            ? 'py-6 sm:py-8'
            : 'py-3 sm:py-4 flex items-center justify-center'
        }`}
      >
        {verifiedOrder && sessionToken ? (
          <CustomerOrderView
            order={verifiedOrder}
            sessionToken={sessionToken}
            onSignOut={handleCloseOrderSession}
          />
        ) : (
          <div
            className={
              isDemoMode && demoScenarios.length > 0
                ? 'w-full grid grid-cols-1 lg:grid-cols-12 gap-6 items-start'
                : 'w-full max-w-md mx-auto'
            }
          >
            <div className={isDemoMode && demoScenarios.length > 0 ? 'lg:col-span-7' : ''}>
              <section className="rounded-3xl border border-[#E2E4DD] bg-white shadow-[0_12px_32px_-8px_rgba(24,24,27,0.08)] overflow-hidden">
                <div className="px-5 py-3 border-b border-zinc-200 flex items-center justify-between gap-3 bg-white">
                  <div className="flex items-center gap-2.5">
                    <span className="w-7 h-7 rounded-lg bg-[#3B4D2B] text-white font-display font-bold text-xs grid place-items-center shrink-0">
                      JA
                    </span>
                    <span className="font-display text-lg font-bold tracking-tight text-zinc-900">
                      Jeep Apparel
                    </span>
                  </div>
                  <a
                    href={HELP_CENTRE_URL}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="inline-flex items-center min-h-[34px] px-2.5 text-xs font-bold underline underline-offset-4 text-zinc-600 hover:text-zinc-900 rounded-lg hover:bg-[#F3F5F0] transition-colors whitespace-nowrap shrink-0"
                  >
                    Help centre
                  </a>
                </div>

                <div className="p-4 sm:p-5 space-y-3.5">
                  <div>
                    <h1 className="font-display text-2xl sm:text-[26px] font-bold tracking-tight text-zinc-900 text-balance leading-tight">
                      How can we help?
                    </h1>
                    <p className="mt-1 text-xs sm:text-sm text-zinc-600">
                      Check your order, delivery, return or missing-item updates.
                    </p>
                  </div>

                  <form onSubmit={handleViewOrder} className="space-y-3">
                    <div className="space-y-1">
                      <label
                        htmlFor="order-number-input"
                        className="block text-xs font-semibold text-zinc-800"
                      >
                        Order number
                      </label>
                      <input
                        id="order-number-input"
                        type="text"
                        required
                        value={orderNumberInput}
                        onChange={(e) => setOrderNumberInput(e.target.value)}
                        placeholder={isDemoMode ? 'e.g. #JA-10482' : 'e.g. J23906'}
                        autoComplete="off"
                        className="w-full min-h-[42px] rounded-xl border-[1.5px] border-zinc-300 bg-white px-3.5 py-2 text-base sm:text-sm font-mono text-zinc-900 placeholder:text-zinc-400 focus:border-[#3B4D2B] focus:outline-none"
                      />
                    </div>

                    <div className="space-y-1">
                      <label
                        htmlFor="checkout-email-input"
                        className="block text-xs font-semibold text-zinc-800"
                      >
                        Email used at checkout
                      </label>
                      <input
                        id="checkout-email-input"
                        type="email"
                        required
                        value={emailInput}
                        onChange={(e) => setEmailInput(e.target.value)}
                        placeholder="e.g. name@example.co.za"
                        autoComplete="email"
                        className="w-full min-h-[42px] rounded-xl border-[1.5px] border-zinc-300 bg-white px-3.5 py-2 text-base sm:text-sm text-zinc-900 placeholder:text-zinc-400 focus:border-[#3B4D2B] focus:outline-none"
                      />
                    </div>

                    {lookupError && (
                      <div
                        role="alert"
                        className="border border-red-200 bg-red-50 rounded-xl px-3.5 py-2.5 text-xs sm:text-sm text-red-800"
                      >
                        {lookupError}
                      </div>
                    )}

                    <button
                      type="submit"
                      disabled={submitting}
                      className="w-full min-h-[44px] rounded-xl bg-[#3B4D2B] hover:bg-[#2C3B20] px-5 py-2.5 text-sm font-bold tracking-wide text-white disabled:opacity-60 active:scale-[0.99] transition-all"
                    >
                      {submitting ? 'CHECKING...' : 'VIEW ORDER'}
                    </button>
                  </form>
                </div>

                <div className="px-5 py-3 border-t border-zinc-200 bg-zinc-50 text-center text-xs text-zinc-600">
                  Cannot find your order?{' '}
                  <a
                    href={buildPreloadedSupportMailto()}
                    onClick={() => {
                      window.setTimeout(() => setSupportRefCode(generateFiveDigitRef()), 150);
                    }}
                    className="font-semibold text-[#3B4D2B] underline underline-offset-4 hover:text-[#2C3B20]"
                  >
                    Reach out to our support team
                  </a>
                </div>
              </section>
            </div>

            {isDemoMode && demoScenarios.length > 0 && (
              <aside className="lg:col-span-5 rounded-3xl border border-[#E2E4DD] bg-white p-5 sm:p-6 shadow-[0_8px_24px_-8px_rgba(24,24,27,0.06)] space-y-3">
                <div className="text-sm font-bold text-zinc-900">Sample Jeep Apparel orders</div>
                <p className="text-xs text-zinc-600 leading-relaxed">
                  Tap any sample order below to pre-fill and preview the customer view.
                </p>
                <div className="space-y-2">
                  {demoScenarios.map((sc) => (
                    <button
                      key={sc.orderNumber}
                      type="button"
                      onClick={() => {
                        setOrderNumberInput(sc.orderNumber);
                        setEmailInput(sc.checkoutEmail);
                        setLookupError(null);
                      }}
                      className="w-full min-h-[52px] rounded-xl border border-zinc-200 bg-[#F9FAF8] hover:border-[#3B4D2B] hover:bg-[#F3F5F0] px-3.5 py-2.5 text-left transition-colors flex items-center justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-bold text-zinc-900 truncate">
                          <span className="font-mono">{sc.orderNumber}</span> · {sc.scenarioLabel}
                        </div>
                        <div className="text-[11px] font-mono text-zinc-500 truncate mt-0.5">
                          {sc.checkoutEmail}
                        </div>
                      </div>
                      <span className="text-xs font-bold text-[#3B4D2B] whitespace-nowrap shrink-0">
                        Fill
                      </span>
                    </button>
                  ))}
                </div>
              </aside>
            )}
          </div>
        )}
      </main>

      <footer className="border-t border-[#E2E4DD] bg-white">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 py-3 flex items-center justify-center text-center text-xs text-zinc-500">
          <span>Jeep Apparel South Africa · www.jeepapparel.co.za</span>
        </div>
      </footer>
      </div>
    </div>
  );
}
