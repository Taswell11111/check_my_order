import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { CustomerOrderView } from './components/CustomerOrderView.tsx';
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

  useEffect(() => {
    void fetchPortalMode();
  }, [fetchPortalMode]);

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
          setLoadingStage('Checking return records...');
        } else {
          setLoadingStage('Searching support tickets by email...');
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

  async function handleRetryOrderLoad() {
    if (!sessionToken || !verifiedOrder) {
      throw new Error('Order session is not active.');
    }
    const res = await fetch(
      `/api/orders/${encodeURIComponent(verifiedOrder.orderNumber)}`,
      {
        headers: { Authorization: `Bearer ${sessionToken}` },
      }
    );
    if (res.status === 401) {
      setSessionToken(null);
      setVerifiedOrder(null);
      setLookupError('Your order viewing session has expired. Please re-enter your order details.');
      return;
    }
    if (!res.ok) {
      throw new Error('We could not reload your order items right now.');
    }
    const refreshed = (await res.json()) as CustomerCombinedOrderDTO;
    setVerifiedOrder(refreshed);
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
    <div
      className={
        verifiedOrder && sessionToken
          ? 'min-h-dvh flex flex-col bg-[#F4F4F1] text-zinc-900 relative'
          : 'h-dvh flex flex-col bg-[#F4F4F1] text-zinc-900 relative overflow-hidden'
      }
    >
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
        className={
          verifiedOrder && sessionToken
            ? 'min-h-dvh flex flex-col transition-all duration-200'
            : 'h-dvh max-h-dvh flex flex-col transition-all duration-200 overflow-hidden'
        }
      >
        <header className="sticky top-0 z-30 bg-white/95 backdrop-blur-sm border-b border-[#E2E4DD]">
          <div className="max-w-5xl mx-auto px-4 sm:px-6 min-h-14 py-2 flex items-center justify-center">
            <a
              href="/"
              onClick={(e) => {
                e.preventDefault();
                if (verifiedOrder) {
                  void handleCloseOrderSession();
                }
              }}
              className="text-center font-display text-base sm:text-xl font-bold tracking-tight text-[#3B4D2B] whitespace-nowrap"
            >
              CUSTOMER ENQUIRY PORTAL
            </a>
          </div>
        </header>

        <main
          className={`flex-1 max-w-5xl w-full mx-auto px-4 sm:px-6 ${
            verifiedOrder && sessionToken
              ? 'py-6 sm:py-8'
              : 'py-4 sm:py-8 flex items-center justify-center overflow-hidden'
          }`}
        >
          {verifiedOrder && sessionToken ? (
            <CustomerOrderView
              order={verifiedOrder}
              sessionToken={sessionToken}
              onSignOut={handleCloseOrderSession}
              onRetryOrderLoad={handleRetryOrderLoad}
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
                  <div className="px-5 sm:px-6 py-4 border-b border-zinc-200 flex items-center justify-between gap-3 bg-white">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span className="w-7 h-7 rounded-lg bg-[#3B4D2B] text-white font-display font-bold text-xs grid place-items-center shrink-0">
                        JA
                      </span>
                      <span className="font-display text-lg font-bold tracking-tight text-zinc-900 truncate">
                        Jeep Apparel SA Online
                      </span>
                    </div>
                    <a
                      href={HELP_CENTRE_URL}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="inline-flex items-center min-h-[34px] px-2.5 text-xs font-bold underline underline-offset-4 text-zinc-600 hover:text-zinc-900 rounded-lg hover:bg-[#F3F5F0] transition-colors whitespace-nowrap shrink-0"
                    >
                      Online FAQs
                    </a>
                  </div>

                  <div className="p-5 sm:p-7 space-y-5">
                    <div>
                      <h1 className="font-display text-2xl sm:text-[26px] font-bold tracking-tight text-zinc-900 text-balance leading-tight">
                        How can we help?
                      </h1>
                      <p className="mt-1.5 text-xs sm:text-sm text-zinc-600 leading-relaxed">
                        Manage your orders, follow delivery and return progress, or get help from our dedicated Support Team.
                      </p>
                    </div>

                    <form onSubmit={handleViewOrder} className="space-y-4">
                      <div className="space-y-1.5">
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
                          className="w-full min-h-[46px] rounded-xl border-[1.5px] border-zinc-300 bg-white px-3.5 py-2.5 text-base sm:text-sm font-mono text-zinc-900 placeholder:text-zinc-400 focus:border-[#3B4D2B] focus:outline-none"
                        />
                      </div>

                      <div className="space-y-1.5">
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
                          className="w-full min-h-[46px] rounded-xl border-[1.5px] border-zinc-300 bg-white px-3.5 py-2.5 text-base sm:text-sm text-zinc-900 placeholder:text-zinc-400 focus:border-[#3B4D2B] focus:outline-none"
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
                        className="w-full min-h-[48px] rounded-xl bg-[#3B4D2B] hover:bg-[#2C3B20] px-5 py-3 text-sm font-bold tracking-wide text-white disabled:opacity-60 active:scale-[0.99] transition-all"
                      >
                        {submitting ? 'CHECKING...' : 'VIEW ORDER'}
                      </button>
                    </form>
                  </div>

                  <div className="px-5 sm:px-6 py-4 border-t border-zinc-200 bg-zinc-50 text-center text-xs text-zinc-600">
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
