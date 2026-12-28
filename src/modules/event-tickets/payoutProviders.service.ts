import { env } from "../../config/env.js";
import { AppError } from "../../utils/AppError.js";
import { logger } from "../../utils/logger.js";
import type { User } from "../users/user.model.js";

type UserDoc = InstanceType<typeof User>;

function razorpayXCredentials() {
  const keyId = (env.RAZORPAYX_KEY_ID || env.RAZORPAY_KEY_ID || "").trim();
  const keySecret = (env.RAZORPAYX_KEY_SECRET || env.RAZORPAY_KEY_SECRET || "").trim();
  const accountNumber = (env.RAZORPAYX_ACCOUNT_NUMBER || "").trim();
  return { keyId, keySecret, accountNumber };
}

export function isRazorpayXConfigured() {
  const { keyId, keySecret, accountNumber } = razorpayXCredentials();
  return Boolean(keyId && keySecret && accountNumber);
}

export function isRazorpayRouteConfigured() {
  return Boolean(env.RAZORPAY_ROUTE_ENABLED && env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET);
}

export function isStripeConnectConfigured() {
  return Boolean(env.STRIPE_CONNECT_ENABLED && env.STRIPE_SECRET_KEY);
}

function razorpayXHeaders(extra?: Record<string, string>) {
  const { keyId, keySecret } = razorpayXCredentials();
  if (!keyId || !keySecret) {
    throw new AppError(503, "RazorpayX is not configured on the server", "PAYOUTS_UNAVAILABLE");
  }
  const auth = Buffer.from(`${keyId}:${keySecret}`).toString("base64");
  return {
    Authorization: `Basic ${auth}`,
    "Content-Type": "application/json",
    ...extra,
  };
}

function parseErrorMessage(body: string, fallback: string) {
  try {
    const parsed = JSON.parse(body) as { error?: { description?: string; message?: string } };
    const msg = String(parsed.error?.description || parsed.error?.message || "").trim();
    return msg || fallback;
  } catch {
    return fallback;
  }
}

/**
 * Ensures the organizer has a RazorpayX Contact and Fund Account for their saved bank/UPI profile.
 * Saves the IDs onto `user.payoutProfile` so subsequent payouts reuse them.
 */
export async function ensureRazorpayXFundAccount(user: UserDoc): Promise<{
  contactId: string;
  fundAccountId: string;
  mode: "UPI" | "IMPS";
}> {
  if (!isRazorpayXConfigured()) {
    throw new AppError(
      503,
      "RazorpayX is not configured. Set RAZORPAYX_ACCOUNT_NUMBER and keys in the server environment.",
      "PAYOUTS_UNAVAILABLE",
    );
  }

  const profile =
    (user as unknown as { payoutProfile?: Record<string, unknown> }).payoutProfile || {};
  const method = String(profile.method || "");
  const holderName = String(profile.accountHolderName || user.name || "Organizer").trim();

  if (method !== "bank" && method !== "upi") {
    throw new AppError(
      400,
      "Organizer has not saved bank or UPI payout details",
      "VALIDATION_ERROR",
    );
  }

  let contactId = String(profile.razorpayContactId || "").trim();
  let fundAccountId = String(profile.razorpayFundAccountId || "").trim();

  if (!contactId) {
    const res = await fetch("https://api.razorpay.com/v1/contacts", {
      method: "POST",
      headers: razorpayXHeaders(),
      body: JSON.stringify({
        name: holderName.slice(0, 50),
        email: user.email || undefined,
        contact: user.phone || undefined,
        type: "vendor",
        reference_id: user._id.toString(),
      }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      logger.error("RazorpayX contact creation failed", { status: res.status, text });
      throw new AppError(
        502,
        parseErrorMessage(text, "Could not create RazorpayX contact"),
        "PAYOUT_ERROR",
      );
    }
    const created = (await res.json()) as { id: string };
    contactId = created.id;
  }

  if (!fundAccountId) {
    const payload =
      method === "upi"
        ? {
            contact_id: contactId,
            account_type: "vpa",
            vpa: { address: String(profile.upiId || "").trim() },
          }
        : {
            contact_id: contactId,
            account_type: "bank_account",
            bank_account: {
              name: holderName.slice(0, 120),
              ifsc: String(profile.ifsc || "")
                .trim()
                .toUpperCase(),
              account_number: String(profile.accountNumber || "").trim(),
            },
          };

    const res = await fetch("https://api.razorpay.com/v1/fund_accounts", {
      method: "POST",
      headers: razorpayXHeaders(),
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      logger.error("RazorpayX fund account creation failed", { status: res.status, text });
      throw new AppError(
        502,
        parseErrorMessage(text, "Could not create RazorpayX fund account"),
        "PAYOUT_ERROR",
      );
    }
    const created = (await res.json()) as { id: string };
    fundAccountId = created.id;
  }

  (user as unknown as { payoutProfile: Record<string, unknown> }).payoutProfile = {
    ...profile,
    razorpayContactId: contactId,
    razorpayFundAccountId: fundAccountId,
  };
  await user.save();

  return {
    contactId,
    fundAccountId,
    mode: method === "upi" ? "UPI" : "IMPS",
  };
}

export async function createRazorpayXPayout(input: {
  fundAccountId: string;
  amountMinor: number;
  currency: string;
  mode: "UPI" | "IMPS";
  payoutId: string;
  /** Unique per send attempt: a reused key returns the earlier (possibly failed) payout. */
  attemptKey: string;
  eventTitle: string;
}): Promise<{ id: string; status: string; utr: string }> {
  const { accountNumber } = razorpayXCredentials();
  if (!accountNumber) {
    throw new AppError(503, "RAZORPAYX_ACCOUNT_NUMBER is not configured", "PAYOUTS_UNAVAILABLE");
  }

  const narration = `Listifys ${input.eventTitle || "Event"}`
    .replace(/[^a-zA-Z0-9 ]/g, "")
    .slice(0, 30);
  const res = await fetch("https://api.razorpay.com/v1/payouts", {
    method: "POST",
    headers: razorpayXHeaders({
      "X-Payout-Idempotency": input.attemptKey,
    }),
    body: JSON.stringify({
      account_number: accountNumber,
      fund_account_id: input.fundAccountId,
      amount: Math.round(input.amountMinor),
      currency: (input.currency || "INR").toUpperCase(),
      mode: input.mode,
      purpose: "payout",
      queue_if_low_balance: true,
      reference_id: input.payoutId.slice(0, 40),
      narration: narration || "Listifys Event Payout",
    }),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    logger.error("RazorpayX payout creation failed", {
      status: res.status,
      text,
      payoutId: input.payoutId,
    });
    throw new AppError(502, parseErrorMessage(text, "RazorpayX payout failed"), "PAYOUT_ERROR");
  }

  const data = (await res.json()) as { id: string; status?: string; utr?: string | null };
  return {
    id: data.id,
    status: String(data.status || "processing").toLowerCase(),
    utr: String(data.utr || ""),
  };
}

function stripeHeaders(extra?: Record<string, string>) {
  if (!env.STRIPE_SECRET_KEY) {
    throw new AppError(503, "Stripe is not configured on the server", "PAYOUTS_UNAVAILABLE");
  }
  return {
    Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
    "Content-Type": "application/x-www-form-urlencoded",
    ...extra,
  };
}

function defaultConnectUrls() {
  const base = "https://listifys.com";
  return {
    returnUrl: (
      env.STRIPE_CONNECT_RETURN_URL || `${base}/events/earnings?stripe_connect=return`
    ).trim(),
    refreshUrl: (
      env.STRIPE_CONNECT_REFRESH_URL || `${base}/events/earnings?stripe_connect=refresh`
    ).trim(),
  };
}

/**
 * Creates a Stripe Express connected account (if needed) and returns a one-time onboarding link.
 */
export async function createStripeConnectOnboardingLink(
  user: UserDoc,
  countryCode: string,
): Promise<{ accountId: string; url: string }> {
  if (!isStripeConnectConfigured()) {
    throw new AppError(
      503,
      "Stripe Connect is not enabled on the server. Set STRIPE_CONNECT_ENABLED=true and STRIPE_SECRET_KEY.",
      "PAYOUTS_UNAVAILABLE",
    );
  }

  const profile =
    (user as unknown as { payoutProfile?: Record<string, unknown> }).payoutProfile || {};
  let accountId = String(profile.stripeAccountId || "").trim();

  if (!accountId) {
    const country = countryCode === "CA" ? "CA" : "US";
    const params = new URLSearchParams();
    params.set("type", "express");
    params.set("country", country);
    if (user.email) params.set("email", user.email);
    params.set("capabilities[transfers][requested]", "true");
    // Default "full" service agreement: Stripe's standard cross-border transfers (US platform →
    // Canadian organizer) don't support "recipient" accounts, which need Global Payouts instead.
    params.set("metadata[userId]", user._id.toString());

    const res = await fetch("https://api.stripe.com/v1/accounts", {
      method: "POST",
      headers: stripeHeaders(),
      body: params.toString(),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      logger.error("Stripe Connect account creation failed", { status: res.status, text });
      throw new AppError(
        502,
        parseErrorMessage(text, "Could not create Stripe Connect account"),
        "PAYOUT_ERROR",
      );
    }
    const created = (await res.json()) as { id: string };
    accountId = created.id;

    (user as unknown as { payoutProfile: Record<string, unknown> }).payoutProfile = {
      ...profile,
      stripeAccountId: accountId,
      stripeOnboardingComplete: false,
      stripePayoutsEnabled: false,
      updatedAt: new Date(),
    };
    await user.save();
  }

  const { returnUrl, refreshUrl } = defaultConnectUrls();
  const linkParams = new URLSearchParams();
  linkParams.set("account", accountId);
  linkParams.set("refresh_url", refreshUrl);
  linkParams.set("return_url", returnUrl);
  linkParams.set("type", "account_onboarding");

  const linkRes = await fetch("https://api.stripe.com/v1/account_links", {
    method: "POST",
    headers: stripeHeaders(),
    body: linkParams.toString(),
  });
  if (!linkRes.ok) {
    const text = await linkRes.text().catch(() => "");
    logger.error("Stripe Connect account link failed", { status: linkRes.status, text });
    throw new AppError(
      502,
      parseErrorMessage(text, "Could not create Stripe onboarding link"),
      "PAYOUT_ERROR",
    );
  }
  const link = (await linkRes.json()) as { url: string };
  return { accountId, url: link.url };
}

export async function refreshStripeConnectStatus(user: UserDoc): Promise<{
  stripeAccountId: string;
  stripeOnboardingComplete: boolean;
  stripePayoutsEnabled: boolean;
}> {
  const profile =
    (user as unknown as { payoutProfile?: Record<string, unknown> }).payoutProfile || {};
  const accountId = String(profile.stripeAccountId || "").trim();
  if (!accountId || !env.STRIPE_SECRET_KEY) {
    return {
      stripeAccountId: accountId,
      stripeOnboardingComplete: Boolean(profile.stripeOnboardingComplete),
      stripePayoutsEnabled: Boolean(profile.stripePayoutsEnabled),
    };
  }

  const res = await fetch(`https://api.stripe.com/v1/accounts/${encodeURIComponent(accountId)}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    logger.warn("Stripe Connect account fetch failed", { status: res.status, text, accountId });
    return {
      stripeAccountId: accountId,
      stripeOnboardingComplete: Boolean(profile.stripeOnboardingComplete),
      stripePayoutsEnabled: Boolean(profile.stripePayoutsEnabled),
    };
  }

  const acct = (await res.json()) as {
    details_submitted?: boolean;
    payouts_enabled?: boolean;
  };
  const stripeOnboardingComplete = Boolean(acct.details_submitted);
  const stripePayoutsEnabled = Boolean(acct.payouts_enabled);

  (user as unknown as { payoutProfile: Record<string, unknown> }).payoutProfile = {
    ...profile,
    stripeAccountId: accountId,
    stripeOnboardingComplete,
    stripePayoutsEnabled,
  };
  await user.save();

  return { stripeAccountId: accountId, stripeOnboardingComplete, stripePayoutsEnabled };
}

/**
 * What the platform actually received for these charges, as a rate from the charge currency to
 * the Stripe balance currency. Our US platform settles CAD ticket sales into USD, so a CAD
 * payout has to be transferred in USD at the same rate.
 */
export async function stripeSettlementRate(
  paymentIntentIds: string[],
): Promise<{ currency: string; rate: number } | null> {
  if (!env.STRIPE_SECRET_KEY) return null;
  let charged = 0;
  let settled = 0;
  let currency = "";
  for (const id of paymentIntentIds.slice(0, 25)) {
    const res = await fetch(
      `https://api.stripe.com/v1/payment_intents/${encodeURIComponent(id)}?expand[]=latest_charge.balance_transaction`,
      { headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` } },
    );
    if (!res.ok) continue;
    const intent = (await res.json()) as {
      latest_charge?: {
        amount?: number;
        balance_transaction?: { amount?: number; currency?: string } | null;
      } | null;
    };
    const charge = intent.latest_charge;
    const bt = charge?.balance_transaction;
    if (!charge?.amount || !bt?.amount || !bt.currency) continue;
    if (currency && bt.currency !== currency) continue;
    currency = bt.currency;
    charged += charge.amount;
    settled += bt.amount;
  }
  if (!charged || !settled || !currency) return null;
  return { currency: currency.toUpperCase(), rate: settled / charged };
}

export async function createStripeConnectTransfer(input: {
  destinationAccountId: string;
  amountMinor: number;
  currency: string;
  payoutId: string;
  /** Unique per send attempt: Stripe replays a reused key's earlier (possibly failed) result. */
  attemptKey: string;
  eventTitle: string;
}): Promise<{ id: string }> {
  if (!isStripeConnectConfigured()) {
    throw new AppError(503, "Stripe Connect is not enabled on the server", "PAYOUTS_UNAVAILABLE");
  }

  const params = new URLSearchParams();
  params.set("amount", String(Math.round(input.amountMinor)));
  params.set("currency", (input.currency || "USD").toLowerCase());
  params.set("destination", input.destinationAccountId);
  params.set("description", `Event payout: ${input.eventTitle || input.payoutId}`.slice(0, 200));
  params.set("metadata[eventPayoutId]", input.payoutId);

  const res = await fetch("https://api.stripe.com/v1/transfers", {
    method: "POST",
    headers: stripeHeaders({
      "Idempotency-Key": `event-payout-${input.attemptKey}`,
    }),
    body: params.toString(),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    logger.error("Stripe Connect transfer failed", {
      status: res.status,
      text,
      payoutId: input.payoutId,
    });
    throw new AppError(502, parseErrorMessage(text, "Stripe transfer failed"), "PAYOUT_ERROR");
  }

  const data = (await res.json()) as { id: string };
  return { id: data.id };
}

function razorpayRouteHeaders() {
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
    throw new AppError(
      503,
      "Razorpay Route is not configured on the server",
      "PAYOUTS_UNAVAILABLE",
    );
  }
  const auth = Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString("base64");
  return {
    Authorization: `Basic ${auth}`,
    "Content-Type": "application/json",
  };
}

async function razorpayRouteRequest<T>(
  method: "GET" | "POST" | "PATCH",
  path: string,
  body: Record<string, unknown> | undefined,
  failureMessage: string,
): Promise<T> {
  const res = await fetch(`https://api.razorpay.com${path}`, {
    method,
    headers: razorpayRouteHeaders(),
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    logger.error("Razorpay Route request failed", { method, path, status: res.status, text });
    throw new AppError(502, parseErrorMessage(text, failureMessage), "PAYOUT_ERROR");
  }
  return (await res.json()) as T;
}

function routeProfile(user: UserDoc) {
  return (user as unknown as { payoutProfile?: Record<string, unknown> }).payoutProfile || {};
}

function setRouteProfile(user: UserDoc, patch: Record<string, unknown>) {
  (user as unknown as { payoutProfile: Record<string, unknown> }).payoutProfile = {
    ...routeProfile(user),
    ...patch,
  };
}

/** Returns a human-readable reason when the organizer's saved details are not enough for Route KYC. */
export function razorpayRouteKycIssue(user: UserDoc): string | null {
  const p = routeProfile(user);
  if (p.method !== "bank") return "Automatic payouts need a bank account (UPI is paid manually)";
  if (!String(user.email || "").trim()) return "Add an email address to your profile";
  if (String(p.accountHolderName || "").trim().length < 4) {
    return "Enter the account holder name as per PAN (at least 4 characters)";
  }
  if (!String(p.accountNumber || "").trim() || !String(p.ifsc || "").trim()) {
    return "Enter your bank account number and IFSC";
  }
  if (!/^[A-Z]{3}P[A-Z]\d{4}[A-Z]$/.test(String(p.pan || ""))) return "Enter a valid personal PAN";
  if (!/^\d{10}$/.test(String(p.kycPhone || ""))) return "Enter a 10-digit mobile number";
  if (String(p.street || "").trim().length < 10) {
    return "Enter your full street address (at least 10 characters)";
  }
  if (!String(p.city || "").trim() || !String(p.state || "").trim()) {
    return "Enter your city and state";
  }
  if (!/^\d{6}$/.test(String(p.postalCode || ""))) return "Enter a 6-digit PIN code";
  return null;
}

function routeAddress(p: Record<string, unknown>) {
  const street = String(p.street || "").trim();
  return {
    street1: street.slice(0, 100),
    street2: street.length > 100 ? street.slice(100, 200) : String(p.city || "").trim(),
    city: String(p.city || "").trim(),
    state: String(p.state || "")
      .trim()
      .toUpperCase(),
    postal_code: String(p.postalCode || "").trim(),
    country: "IN",
  };
}

type RouteProduct = { id: string; activation_status?: string };

/**
 * Creates (or resumes creating) the organizer's Razorpay Route Linked Account:
 * account → stakeholder → route product → bank settlement details.
 * Each step's ID is saved so a failure part-way can be retried safely.
 * Returns the Route product activation status (`activated` means transfers will work).
 */
export async function provisionRazorpayRouteAccount(user: UserDoc): Promise<string> {
  if (!isRazorpayRouteConfigured()) {
    throw new AppError(
      503,
      "Razorpay Route is not enabled on the server. Set RAZORPAY_ROUTE_ENABLED=true along with Razorpay keys.",
      "PAYOUTS_UNAVAILABLE",
    );
  }
  const issue = razorpayRouteKycIssue(user);
  if (issue) throw new AppError(400, issue, "VALIDATION_ERROR");

  try {
    let p = routeProfile(user);
    const name = String(p.accountHolderName || "").trim();
    const email = String(user.email || "")
      .trim()
      .toLowerCase();
    const address = routeAddress(p);

    let accountId = String(p.razorpayLinkedAccountId || "").trim();
    if (!accountId) {
      const account = await razorpayRouteRequest<{ id: string }>(
        "POST",
        "/v2/accounts",
        {
          email,
          phone: String(p.kycPhone),
          type: "route",
          reference_id: user._id.toString(),
          legal_business_name: name.slice(0, 200),
          business_type: "individual",
          contact_name: name.slice(0, 255),
          profile: {
            category: "services",
            subcategory: "event_planning",
            addresses: { registered: address },
          },
        },
        "Could not create Razorpay Route linked account",
      );
      accountId = account.id;
      setRouteProfile(user, { razorpayLinkedAccountId: accountId });
      await user.save();
    }

    p = routeProfile(user);
    if (!String(p.razorpayStakeholderId || "").trim()) {
      const stakeholder = await razorpayRouteRequest<{ id: string }>(
        "POST",
        `/v2/accounts/${accountId}/stakeholders`,
        {
          name,
          email,
          phone: { primary: String(p.kycPhone) },
          addresses: {
            residential: {
              street: String(p.street || "")
                .trim()
                .slice(0, 255),
              city: address.city,
              state: address.state,
              postal_code: address.postal_code,
              country: "IN",
            },
          },
          kyc: { pan: String(p.pan || "").toUpperCase() },
        },
        "Could not add stakeholder to Razorpay Route linked account",
      );
      setRouteProfile(user, { razorpayStakeholderId: stakeholder.id });
      await user.save();
    }

    p = routeProfile(user);
    let productId = String(p.razorpayRouteProductId || "").trim();
    let status = String(p.razorpayRouteStatus || "");
    if (!productId) {
      const product = await razorpayRouteRequest<RouteProduct>(
        "POST",
        `/v2/accounts/${accountId}/products`,
        { product_name: "route", tnc_accepted: true },
        "Could not request Razorpay Route product configuration",
      );
      productId = product.id;
      status = String(product.activation_status || "requested");
      setRouteProfile(user, {
        razorpayRouteProductId: productId,
        razorpayRouteStatus: status,
        razorpayRouteSettlementSynced: false,
      });
      await user.save();
    }

    p = routeProfile(user);
    if (!p.razorpayRouteSettlementSynced) {
      const product = await razorpayRouteRequest<RouteProduct>(
        "PATCH",
        `/v2/accounts/${accountId}/products/${productId}`,
        {
          settlements: {
            account_number: String(p.accountNumber || ""),
            ifsc_code: String(p.ifsc || "").toUpperCase(),
            beneficiary_name: name,
          },
          tnc_accepted: true,
        },
        "Could not save bank details on Razorpay Route linked account",
      );
      status = String(product.activation_status || status);
      setRouteProfile(user, { razorpayRouteSettlementSynced: true, razorpayRouteStatus: status });
    }

    setRouteProfile(user, { razorpayRouteError: "" });
    await user.save();
    return status;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    setRouteProfile(user, { razorpayRouteError: message.slice(0, 500) });
    await user.save().catch(() => undefined);
    throw err;
  }
}

/** Re-reads the Route product activation status from Razorpay and stores it on the organizer. */
export async function refreshRazorpayRouteStatus(user: UserDoc): Promise<string> {
  const p = routeProfile(user);
  const accountId = String(p.razorpayLinkedAccountId || "").trim();
  const productId = String(p.razorpayRouteProductId || "").trim();
  if (!accountId || !productId || !isRazorpayRouteConfigured()) {
    return String(p.razorpayRouteStatus || "");
  }
  const product = await razorpayRouteRequest<RouteProduct>(
    "GET",
    `/v2/accounts/${accountId}/products/${productId}`,
    undefined,
    "Could not fetch Razorpay Route account status",
  );
  const status = String(product.activation_status || p.razorpayRouteStatus || "");
  if (status !== p.razorpayRouteStatus) {
    setRouteProfile(user, { razorpayRouteStatus: status });
    await user.save();
  }
  return status;
}

/**
 * Creates a transfer from a captured ticket payment to the organizer's Linked Account,
 * held until the admin releases it after the event (POST /v1/payments/:id/transfers).
 */
export async function createRazorpayRoutePaymentTransfer(input: {
  providerPaymentId: string;
  linkedAccountId: string;
  amountMinor: number;
  bookingId: string;
  listingId: string;
}): Promise<{ id: string }> {
  const data = await razorpayRouteRequest<{ items?: { id: string }[] }>(
    "POST",
    `/v1/payments/${input.providerPaymentId}/transfers`,
    {
      transfers: [
        {
          account: input.linkedAccountId,
          amount: Math.round(input.amountMinor),
          currency: "INR",
          on_hold: true,
          notes: { bookingId: input.bookingId, listingId: input.listingId },
        },
      ],
    },
    "Could not create Razorpay Route transfer for this payment",
  );
  const id = data.items?.[0]?.id;
  if (!id) throw new AppError(502, "Razorpay did not return a transfer id", "PAYOUT_ERROR");
  return { id };
}

/** Releases a held Route transfer so it settles to the organizer on the next settlement cycle. */
export async function releaseRazorpayRouteTransfer(transferId: string) {
  await razorpayRouteRequest(
    "PATCH",
    `/v1/transfers/${transferId}`,
    { on_hold: false },
    "Could not release Razorpay Route transfer",
  );
}

/** Pulls back part or all of a Route transfer into the platform balance (used before refunds). */
export async function reverseRazorpayRouteTransfer(transferId: string, amountMinor: number) {
  await razorpayRouteRequest(
    "POST",
    `/v1/transfers/${transferId}/reversals`,
    { amount: Math.round(amountMinor) },
    "Could not reverse Razorpay Route transfer",
  );
}

/**
 * Transfers an amount directly from your primary Razorpay balance to the organizer's
 * Linked Account via POST /v1/transfers (used for any remainder not covered by held transfers).
 */
export async function createRazorpayRouteTransfer(input: {
  linkedAccountId: string;
  amountMinor: number;
  payoutId: string;
  eventTitle: string;
}): Promise<{ id: string; status: string }> {
  const data = await razorpayRouteRequest<{ id: string; status?: string }>(
    "POST",
    "/v1/transfers",
    {
      account: input.linkedAccountId,
      amount: Math.round(input.amountMinor),
      currency: "INR",
      notes: {
        eventPayoutId: input.payoutId,
        eventTitle: (input.eventTitle || "Event").slice(0, 120),
      },
    },
    "Razorpay Route transfer failed",
  );
  return { id: data.id, status: String(data.status || "processed").toLowerCase() };
}
