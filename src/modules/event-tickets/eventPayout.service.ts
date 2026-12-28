import mongoose from "mongoose";
import { env } from "../../config/env.js";
import { AppError } from "../../utils/AppError.js";
import { logger } from "../../utils/logger.js";
import { Listing } from "../listings/listing.model.js";
import { Payment } from "../payments/payment.model.js";
import { User } from "../users/user.model.js";
import { EventBooking } from "./eventBooking.model.js";
import { EventOrganizerPayout } from "./eventPayout.model.js";
import { eventEndFromExtras, isEventPastFromExtras } from "./eventDate.js";
import {
  createRazorpayRoutePaymentTransfer,
  createRazorpayRouteTransfer,
  createRazorpayXPayout,
  createStripeConnectOnboardingLink,
  createStripeConnectTransfer,
  ensureRazorpayXFundAccount,
  isRazorpayRouteConfigured,
  isRazorpayXConfigured,
  isStripeConnectConfigured,
  provisionRazorpayRouteAccount,
  razorpayRouteKycIssue,
  refreshRazorpayRouteStatus,
  refreshStripeConnectStatus,
  releaseRazorpayRouteTransfer,
  reverseRazorpayRouteTransfer,
  stripeSettlementRate,
} from "./payoutProviders.service.js";

export function platformFeePercent() {
  const n = Number(env.EVENT_TICKET_PLATFORM_FEE_PERCENT);
  return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 10;
}

export function toMinorUnits(major: number) {
  return Math.round(Number(major || 0) * 100);
}

export function fromMinorUnits(minor: number) {
  return Math.round(Number(minor || 0)) / 100;
}

export function splitTicketAmount(grossMinor: number, feePercent = platformFeePercent()) {
  const gross = Math.max(0, Math.round(grossMinor));
  const feeMinor = Math.min(gross, Math.round((gross * feePercent) / 100));
  return { grossMinor: gross, feeMinor, organizerMinor: gross - feeMinor, feePercent };
}

function moneyLabel(currency: string, major: number) {
  try {
    return new Intl.NumberFormat(undefined, {
      style: "currency",
      currency: currency || "INR",
      maximumFractionDigits: 2,
    }).format(major);
  } catch {
    return `${currency || ""} ${major.toFixed(2)}`.trim();
  }
}

function serializePayout(doc: InstanceType<typeof EventOrganizerPayout>) {
  const currency = doc.currency || "INR";
  return {
    id: doc._id.toString(),
    organizerId: doc.organizerId.toString(),
    listingId: doc.listingId.toString(),
    eventTitle: doc.eventTitle || "",
    currency,
    countryCode: doc.countryCode,
    grossMinor: doc.grossMinor,
    refundedMinor: doc.refundedMinor,
    feeMinor: doc.feeMinor,
    netMinor: doc.netMinor,
    feePercent: doc.feePercent,
    gross: fromMinorUnits(doc.grossMinor),
    refunded: fromMinorUnits(doc.refundedMinor),
    fee: fromMinorUnits(doc.feeMinor),
    net: fromMinorUnits(doc.netMinor),
    grossDisplay: moneyLabel(currency, fromMinorUnits(doc.grossMinor)),
    refundedDisplay: moneyLabel(currency, fromMinorUnits(doc.refundedMinor)),
    feeDisplay: moneyLabel(currency, fromMinorUnits(doc.feeMinor)),
    netDisplay: moneyLabel(currency, fromMinorUnits(doc.netMinor)),
    status: doc.status,
    provider: doc.provider || "manual",
    providerPayoutId: doc.providerPayoutId || "",
    failureReason: doc.failureReason || "",
    eventEndsAt: doc.eventEndsAt?.toISOString?.() || null,
    paidAt: doc.paidAt?.toISOString?.() || null,
    reference: doc.reference || "",
    notes: doc.notes || "",
    updatedAt: (doc as { updatedAt?: Date }).updatedAt?.toISOString?.() || null,
  };
}

export type PayoutProfile = {
  method: "bank" | "upi" | "";
  accountHolderName: string;
  accountNumber: string;
  ifsc: string;
  upiId: string;
  razorpayLinkedAccountId: string;
  pan: string;
  kycPhone: string;
  street: string;
  city: string;
  state: string;
  postalCode: string;
  razorpayRouteStatus: string;
  razorpayRouteError: string;
  stripeAccountId: string;
  stripeOnboardingComplete: boolean;
  stripePayoutsEnabled: boolean;
  updatedAt: string | null;
};

export function serializePayoutProfile(user: InstanceType<typeof User> | null): PayoutProfile {
  const raw = (user as { payoutProfile?: Record<string, unknown> } | null)?.payoutProfile || {};
  const method = raw.method === "bank" || raw.method === "upi" ? raw.method : "";
  return {
    method,
    accountHolderName: String(raw.accountHolderName || ""),
    accountNumber: String(raw.accountNumber || ""),
    ifsc: String(raw.ifsc || ""),
    upiId: String(raw.upiId || ""),
    razorpayLinkedAccountId: String(raw.razorpayLinkedAccountId || ""),
    pan: String(raw.pan || ""),
    kycPhone: String(raw.kycPhone || ""),
    street: String(raw.street || ""),
    city: String(raw.city || ""),
    state: String(raw.state || ""),
    postalCode: String(raw.postalCode || ""),
    razorpayRouteStatus: String(raw.razorpayRouteStatus || ""),
    razorpayRouteError: String(raw.razorpayRouteError || ""),
    stripeAccountId: String(raw.stripeAccountId || ""),
    stripeOnboardingComplete: Boolean(raw.stripeOnboardingComplete),
    stripePayoutsEnabled: Boolean(raw.stripePayoutsEnabled),
    updatedAt:
      raw.updatedAt instanceof Date
        ? raw.updatedAt.toISOString()
        : typeof raw.updatedAt === "string"
          ? raw.updatedAt
          : null,
  };
}

export function payoutProfileComplete(profile: PayoutProfile) {
  if (profile.stripeAccountId && profile.stripePayoutsEnabled) {
    return true;
  }
  if (profile.method === "upi") {
    return Boolean(profile.accountHolderName.trim() && profile.upiId.trim());
  }
  if (profile.method === "bank") {
    return Boolean(
      profile.accountHolderName.trim() &&
      profile.accountNumber.trim() &&
      profile.ifsc.trim().length >= 4,
    );
  }
  return false;
}

/** Recompute ledger row for one event listing from bookings. */
export async function syncOrganizerPayoutForListing(listingId: string) {
  if (!mongoose.isValidObjectId(listingId)) return null;
  const listing = await Listing.findById(listingId);
  if (!listing || listing.category !== "events") return null;

  const organizerId = listing.seller;
  const rows = await EventBooking.find({
    listingId: listing._id,
    isFree: false,
    $or: [
      { status: { $in: ["confirmed", "refunded", "withdraw_requested"] } },
      { status: "cancelled", confirmedAt: { $ne: null } },
    ],
  }).select("status totalAmount metadata refundedAt confirmedAt");

  let grossMinor = 0;
  let refundedMinor = 0;
  for (const row of rows) {
    if (!row.confirmedAt && row.status !== "confirmed" && row.status !== "refunded") continue;
    const bookingGross = toMinorUnits(Number(row.totalAmount || 0));
    grossMinor += bookingGross;
    if (row.status === "refunded") {
      const meta = row.metadata && typeof row.metadata === "object" ? row.metadata : {};
      const refundAmount =
        typeof (meta as { refundAmount?: unknown }).refundAmount === "number"
          ? Number((meta as { refundAmount: number }).refundAmount)
          : Number(row.totalAmount || 0);
      refundedMinor += toMinorUnits(
        Math.min(Number(row.totalAmount || 0), Math.max(0, refundAmount)),
      );
    }
  }

  const netSales = Math.max(0, grossMinor - refundedMinor);
  const feePercent = platformFeePercent();
  const feeMinor = Math.min(netSales, Math.round((netSales * feePercent) / 100));
  const netMinor = Math.max(0, netSales - feeMinor);
  const eventEndsAt = eventEndFromExtras(listing.extras, listing.countryCode);
  const eventPast = isEventPastFromExtras(listing.extras, listing.countryCode);
  const currency = (listing.currency || "INR").toUpperCase();

  let doc = await EventOrganizerPayout.findOne({ listingId: listing._id });
  if (!doc) {
    doc = new EventOrganizerPayout({
      organizerId,
      listingId: listing._id,
      currency,
      countryCode: listing.countryCode || "IN",
    });
  }

  const wasPaid = doc.status === "paid";
  const inFlight = doc.status === "processing";
  doc.organizerId = organizerId as mongoose.Types.ObjectId;
  doc.eventTitle = listing.title || "";
  doc.currency = currency;
  doc.countryCode = listing.countryCode || "IN";
  doc.grossMinor = grossMinor;
  doc.refundedMinor = refundedMinor;
  doc.feeMinor = feeMinor;
  doc.netMinor = netMinor;
  doc.feePercent = feePercent;
  doc.eventEndsAt = eventEndsAt;

  if (wasPaid || inFlight) {
    // Keep paid / processing — only the payout flow and provider webhooks move these.
  } else if (netMinor <= 0) {
    doc.status = "pending";
  } else if (eventPast) {
    doc.status = "payable";
  } else {
    doc.status = "pending";
  }

  await doc.save();
  return doc;
}

/** Promote ended events to payable without re-aggregating bookings. */
export async function promotePayablePayouts(filter?: { organizerId?: string }) {
  const match: Record<string, unknown> = {
    status: "pending",
    netMinor: { $gt: 0 },
    eventEndsAt: { $ne: null, $lte: new Date() },
  };
  if (filter?.organizerId && mongoose.isValidObjectId(filter.organizerId)) {
    match.organizerId = new mongoose.Types.ObjectId(filter.organizerId);
  }
  await EventOrganizerPayout.updateMany(match, { $set: { status: "payable" } });
}

async function ensureMissingPayoutLedgers(organizerId: string) {
  const [listings, existing] = await Promise.all([
    Listing.find({
      seller: organizerId,
      category: "events",
      status: { $ne: "removed" },
    })
      .select("_id")
      .lean(),
    EventOrganizerPayout.find({ organizerId }).select("listingId").lean(),
  ]);
  const have = new Set(existing.map((e) => String(e.listingId)));
  const missing = listings.filter((l) => !have.has(String(l._id)));
  if (!missing.length) return;

  // Sync only missing rows, in small parallel batches (ledger is updated on each payment/refund).
  const batchSize = 5;
  for (let i = 0; i < missing.length; i += batchSize) {
    const chunk = missing.slice(i, i + batchSize);
    await Promise.all(chunk.map((l) => syncOrganizerPayoutForListing(String(l._id))));
  }
}

export async function getOrganizerEarnings(organizerId: string) {
  await ensureMissingPayoutLedgers(organizerId);
  await promotePayablePayouts({ organizerId });

  const items = await EventOrganizerPayout.find({ organizerId }).sort({ updatedAt: -1 }).limit(200);

  const serialized = items.map(serializePayout);
  const payable = serialized.filter((i) => i.status === "payable");
  const pending = serialized.filter((i) => i.status === "pending");
  const paid = serialized.filter((i) => i.status === "paid");

  const sumNet = (rows: typeof serialized) => rows.reduce((s, r) => s + r.netMinor, 0);
  const currency = serialized[0]?.currency || "INR";

  const user = await User.findById(organizerId);
  if (user) await syncRazorpayRouteAccount(user);
  const payoutProfile = serializePayoutProfile(user);

  return {
    feePercent: platformFeePercent(),
    organizerCountry: user?.countryCode || "IN",
    payoutProfile,
    payoutProfileComplete: payoutProfileComplete(payoutProfile),
    stripeConnectEnabled: isStripeConnectConfigured(),
    razorpayRouteEnabled: isRazorpayRouteConfigured(),
    razorpayRouteKycIssue: user && isRazorpayRouteConfigured() ? razorpayRouteKycIssue(user) : null,
    razorpayXEnabled: isRazorpayXConfigured(),
    summary: {
      currency,
      payableMinor: sumNet(payable),
      pendingMinor: sumNet(pending),
      paidMinor: sumNet(paid),
      payableDisplay: moneyLabel(currency, fromMinorUnits(sumNet(payable))),
      pendingDisplay: moneyLabel(currency, fromMinorUnits(sumNet(pending))),
      paidDisplay: moneyLabel(currency, fromMinorUnits(sumNet(paid))),
      eventsPayable: payable.length,
      eventsPending: pending.length,
      eventsPaid: paid.length,
    },
    items: serialized,
  };
}

export async function getOrganizerPayoutForListing(listingId: string, organizerId: string) {
  const listing = await Listing.findById(listingId);
  if (!listing || listing.category !== "events") {
    throw new AppError(404, "Event listing not found", "NOT_FOUND");
  }
  if (listing.seller.toString() !== organizerId) {
    throw new AppError(403, "Only the organizer can view earnings", "FORBIDDEN");
  }
  const doc = await syncOrganizerPayoutForListing(listingId);
  if (!doc) throw new AppError(404, "Payout not found", "NOT_FOUND");
  return serializePayout(doc);
}

export async function updateOrganizerPayoutProfile(
  userId: string,
  input: {
    method: "bank" | "upi";
    accountHolderName: string;
    accountNumber?: string;
    ifsc?: string;
    upiId?: string;
    pan?: string;
    kycPhone?: string;
    street?: string;
    city?: string;
    state?: string;
    postalCode?: string;
  },
) {
  const user = await User.findById(userId);
  if (!user || !user.isActive) throw new AppError(401, "User not found", "UNAUTHORIZED");

  const accountHolderName = String(input.accountHolderName || "").trim();
  if (accountHolderName.length < 2) {
    throw new AppError(400, "Enter the account holder name", "VALIDATION_ERROR");
  }

  const previousProfile =
    (user as unknown as { payoutProfile?: Record<string, unknown> }).payoutProfile || {};
  const kyc = normalizeRouteKyc(input, previousProfile);
  const bankChanged =
    String(previousProfile.accountNumber || "") !==
      String(input.accountNumber || "").replace(/\s+/g, "") ||
    String(previousProfile.ifsc || "") !==
      String(input.ifsc || "")
        .trim()
        .toUpperCase() ||
    String(previousProfile.accountHolderName || "") !== accountHolderName;
  const existingProfile = {
    ...previousProfile,
    ...kyc,
    razorpayRouteError: "",
    ...(bankChanged ? { razorpayRouteSettlementSynced: false } : {}),
  };

  if (input.method === "upi") {
    const upiId = String(input.upiId || "")
      .trim()
      .toLowerCase();
    if (!/^[\w.-]{2,}@[\w.-]{2,}$/.test(upiId)) {
      throw new AppError(400, "Enter a valid UPI ID", "VALIDATION_ERROR");
    }
    (user as unknown as { payoutProfile: Record<string, unknown> }).payoutProfile = {
      ...existingProfile,
      method: "upi",
      accountHolderName,
      accountNumber: "",
      ifsc: "",
      upiId,
      razorpayFundAccountId: "",
      updatedAt: new Date(),
    };
  } else {
    const accountNumber = String(input.accountNumber || "").replace(/\s+/g, "");
    const ifsc = String(input.ifsc || "")
      .trim()
      .toUpperCase();
    if (accountNumber.length < 6 || accountNumber.length > 20) {
      throw new AppError(400, "Enter a valid bank account number", "VALIDATION_ERROR");
    }
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) {
      throw new AppError(400, "Enter a valid IFSC code", "VALIDATION_ERROR");
    }
    (user as unknown as { payoutProfile: Record<string, unknown> }).payoutProfile = {
      ...existingProfile,
      method: "bank",
      accountHolderName,
      accountNumber,
      ifsc,
      upiId: "",
      razorpayFundAccountId: "",
      updatedAt: new Date(),
    };
  }

  await user.save();
  await syncRazorpayRouteAccount(user);
  return serializePayoutProfile(user);
}

function normalizeRouteKyc(
  input: {
    pan?: string;
    kycPhone?: string;
    street?: string;
    city?: string;
    state?: string;
    postalCode?: string;
  },
  previous: Record<string, unknown>,
) {
  const pick = (value: string | undefined, key: string) =>
    value === undefined ? String(previous[key] || "") : String(value).trim();
  const pan = pick(input.pan, "pan").toUpperCase();
  const kycPhone = pick(input.kycPhone, "kycPhone").replace(/\D+/g, "").slice(-10);
  const postalCode = pick(input.postalCode, "postalCode").replace(/\D+/g, "");
  if (pan && !/^[A-Z]{3}P[A-Z]\d{4}[A-Z]$/.test(pan)) {
    throw new AppError(
      400,
      "Enter a valid personal PAN (4th letter must be P)",
      "VALIDATION_ERROR",
    );
  }
  if (kycPhone && kycPhone.length !== 10) {
    throw new AppError(400, "Enter a 10-digit mobile number", "VALIDATION_ERROR");
  }
  if (postalCode && postalCode.length !== 6) {
    throw new AppError(400, "Enter a 6-digit PIN code", "VALIDATION_ERROR");
  }
  return {
    pan,
    kycPhone,
    street: pick(input.street, "street").slice(0, 255),
    city: pick(input.city, "city").slice(0, 80),
    state: pick(input.state, "state").slice(0, 80),
    postalCode,
  };
}

/**
 * Best-effort: creates/updates the organizer's Razorpay Route Linked Account when their
 * bank + KYC details are complete, or refreshes the activation status. Never throws —
 * errors are stored on `payoutProfile.razorpayRouteError` for the organizer and admin to see.
 */
async function syncRazorpayRouteAccount(user: InstanceType<typeof User>) {
  if (!isRazorpayRouteConfigured() || razorpayRouteKycIssue(user)) return;
  const raw = (user as unknown as { payoutProfile?: Record<string, unknown> }).payoutProfile || {};
  try {
    const provisioned =
      Boolean(raw.razorpayRouteProductId) && Boolean(raw.razorpayRouteSettlementSynced);
    if (!provisioned) {
      if (raw.razorpayRouteError) return;
      await provisionRazorpayRouteAccount(user);
    } else if (raw.razorpayRouteStatus !== "activated") {
      await refreshRazorpayRouteStatus(user);
    }
  } catch (err) {
    logger.warn("Razorpay Route account sync failed", {
      userId: user._id.toString(),
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function paymentMeta(payment: { metadata?: unknown }) {
  return payment.metadata && typeof payment.metadata === "object"
    ? (payment.metadata as Record<string, unknown>)
    : {};
}

/**
 * After a Razorpay ticket payment is captured, moves the organizer's share to their Route
 * Linked Account as a transfer held until the admin releases it after the event.
 * Best-effort: if it can't be created now, the admin "Send" step pays it from balance instead.
 */
export async function attachRouteTransferForPayment(paymentId: string) {
  if (!isRazorpayRouteConfigured()) return;
  const payment = await Payment.findById(paymentId);
  if (
    !payment ||
    payment.provider !== "razorpay" ||
    payment.purpose !== "event_ticket" ||
    payment.status !== "succeeded" ||
    payment.currency !== "INR" ||
    !payment.providerPaymentId ||
    !payment.eventBookingId
  ) {
    return;
  }
  const meta = paymentMeta(payment);
  if (meta.routeTransferId) return;
  const organizerMinor = Number(meta.organizerMinor || 0);
  if (organizerMinor < 100) return;

  const booking = await EventBooking.findById(payment.eventBookingId).select("sellerId listingId");
  if (!booking) return;
  const organizer = await User.findById(booking.sellerId);
  if (!organizer) return;
  const profile = serializePayoutProfile(organizer);
  if (!profile.razorpayLinkedAccountId) return;
  const status =
    profile.razorpayRouteStatus === "activated"
      ? "activated"
      : await refreshRazorpayRouteStatus(organizer).catch(() => profile.razorpayRouteStatus);
  if (status !== "activated") return;

  try {
    const transfer = await createRazorpayRoutePaymentTransfer({
      providerPaymentId: payment.providerPaymentId,
      linkedAccountId: profile.razorpayLinkedAccountId,
      amountMinor: organizerMinor,
      bookingId: booking._id.toString(),
      listingId: booking.listingId.toString(),
    });
    await Payment.updateOne(
      { _id: payment._id },
      {
        $set: {
          "metadata.routeTransferId": transfer.id,
          "metadata.routeTransferMinor": organizerMinor,
          "metadata.routeAccountId": profile.razorpayLinkedAccountId,
          "metadata.routeReversedMinor": 0,
          "metadata.routeReleased": false,
        },
      },
    );
  } catch (err) {
    logger.warn("Could not create held Route transfer for ticket payment", {
      paymentId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Before/after a ticket refund, pulls back the part of the organizer's held Route transfer
 * that no longer belongs to them, so the refund is funded from the right place.
 * `totalRefundedMinor` is the cumulative amount refunded to the attendee for this payment.
 */
export async function reverseRouteTransferForRefund(
  payment: InstanceType<typeof Payment>,
  totalRefundedMinor: number,
) {
  const meta = paymentMeta(payment);
  const transferId = String(meta.routeTransferId || "");
  if (!transferId) return;
  const transferMinor = Number(meta.routeTransferMinor || 0);
  const alreadyReversed = Number(meta.routeReversedMinor || 0);
  const remainingGross = Math.max(0, payment.totalMinor - Math.max(0, totalRefundedMinor));
  const organizerKeeps = Math.min(transferMinor, splitTicketAmount(remainingGross).organizerMinor);
  const reverseMinor = transferMinor - organizerKeeps - alreadyReversed;
  if (reverseMinor <= 0) return;

  try {
    await reverseRazorpayRouteTransfer(transferId, reverseMinor);
    payment.metadata = {
      ...meta,
      routeReversedMinor: alreadyReversed + reverseMinor,
      routeReversalPendingMinor: 0,
    };
    await payment.save();
  } catch (err) {
    // Remembered so the payout retries it (and never releases the refunded part).
    payment.metadata = { ...meta, routeReversalPendingMinor: reverseMinor };
    await payment.save();
    logger.error("Could not reverse Route transfer for refund", {
      paymentId: payment._id.toString(),
      transferId,
      reverseMinor,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Retries reversals that failed at refund time. Throws if any still can't be reversed. */
async function settlePendingRouteReversals(payments: InstanceType<typeof Payment>[]) {
  for (const payment of payments) {
    const meta = paymentMeta(payment);
    const pending = Number(meta.routeReversalPendingMinor || 0);
    if (pending <= 0) continue;
    try {
      await reverseRazorpayRouteTransfer(String(meta.routeTransferId), pending);
    } catch (err) {
      throw new AppError(
        502,
        `A refunded ticket's Route transfer (${String(meta.routeTransferId)}) could not be reversed: ${
          err instanceof Error ? err.message : String(err)
        }. Retry the payout shortly.`,
        "PAYOUT_ERROR",
      );
    }
    payment.metadata = {
      ...meta,
      routeReversedMinor: Number(meta.routeReversedMinor || 0) + pending,
      routeReversalPendingMinor: 0,
    };
    await payment.save();
  }
}

export async function listAdminEventPayouts(input: {
  page: number;
  limit: number;
  status?: string;
  q?: string;
}) {
  const page = Math.max(1, input.page || 1);
  const limit = Math.min(100, Math.max(1, input.limit || 20));
  const filter: Record<string, unknown> = {};
  if (input.status && input.status !== "all") filter.status = input.status;

  // Cheap status flip only — full booking re-agg happens on payment/refund/organizer view.
  await promotePayablePayouts();

  let qFilter = filter;
  if (input.q?.trim()) {
    const q = input.q.trim();
    const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const users = await User.find({
      $or: [{ name: new RegExp(escaped, "i") }, { email: new RegExp(escaped, "i") }],
    })
      .select("_id")
      .limit(50)
      .lean();
    qFilter = {
      ...filter,
      $or: [
        { eventTitle: new RegExp(escaped, "i") },
        { reference: new RegExp(escaped, "i") },
        { organizerId: { $in: users.map((u) => u._id) } },
      ],
    };
  }

  const [total, rows, payableAgg] = await Promise.all([
    EventOrganizerPayout.countDocuments(qFilter),
    EventOrganizerPayout.find(qFilter)
      .sort({ status: 1, updatedAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    EventOrganizerPayout.aggregate([
      { $match: { status: "payable" } },
      {
        $group: {
          _id: null,
          count: { $sum: 1 },
          netMinor: { $sum: "$netMinor" },
        },
      },
    ]),
  ]);

  const organizerIds = [...new Set(rows.map((r) => r.organizerId.toString()))];
  const organizers = await User.find({ _id: { $in: organizerIds } })
    .select("name email phone payoutProfile")
    .lean();
  const byId = new Map(organizers.map((u) => [String(u._id), u]));

  const items = rows.map((row) => {
    const org = byId.get(row.organizerId.toString());
    const profile = serializePayoutProfile(org as InstanceType<typeof User> | null);
    return {
      ...serializePayout(row),
      organizerName: org?.name || "",
      organizerEmail: org?.email || "",
      organizerPhone: org?.phone || "",
      payoutProfile: profile,
      payoutProfileComplete: payoutProfileComplete(profile),
    };
  });

  return {
    items,
    page,
    limit,
    total,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    stats: {
      payableCount: payableAgg[0]?.count || 0,
      payableNetMinor: payableAgg[0]?.netMinor || 0,
      payableNetDisplay: moneyLabel("INR", fromMinorUnits(payableAgg[0]?.netMinor || 0)),
      feePercent: platformFeePercent(),
      providersConfigured: {
        razorpayRoute: isRazorpayRouteConfigured(),
        razorpayx: isRazorpayXConfigured(),
        stripeConnect: isStripeConnectConfigured(),
      },
    },
  };
}

export async function markOrganizerPayoutPaid(input: {
  payoutId: string;
  adminUserId?: string;
  reference?: string;
  notes?: string;
}) {
  if (!mongoose.isValidObjectId(input.payoutId)) {
    throw new AppError(400, "Invalid payout id", "VALIDATION_ERROR");
  }
  const doc = await EventOrganizerPayout.findById(input.payoutId);
  if (!doc) throw new AppError(404, "Payout not found", "NOT_FOUND");

  await syncOrganizerPayoutForListing(doc.listingId.toString());
  const fresh = await EventOrganizerPayout.findById(input.payoutId);
  if (!fresh) throw new AppError(404, "Payout not found", "NOT_FOUND");

  if (fresh.status === "paid") {
    return serializePayout(fresh);
  }
  if (fresh.netMinor <= 0) {
    throw new AppError(400, "Nothing to pay for this event", "VALIDATION_ERROR");
  }
  if (fresh.status !== "payable" && fresh.status !== "processing" && fresh.status !== "failed") {
    throw new AppError(
      400,
      "This payout is not payable yet — wait until the event has ended",
      "VALIDATION_ERROR",
    );
  }

  fresh.status = "paid";
  fresh.paidAt = new Date();
  fresh.reference = String(input.reference || "").trim();
  fresh.notes = String(input.notes || "").trim();
  if (input.adminUserId && mongoose.isValidObjectId(input.adminUserId)) {
    fresh.paidByAdminId = new mongoose.Types.ObjectId(input.adminUserId);
  }
  await fresh.save();
  return serializePayout(fresh);
}

export async function startOrganizerStripeOnboarding(userId: string, countryCode: string) {
  const user = await User.findById(userId);
  if (!user || !user.isActive) throw new AppError(401, "User not found", "UNAUTHORIZED");
  // The organizer's own market decides the Stripe account country, not the request header.
  const country = String(user.countryCode || countryCode || "US").toUpperCase();
  if (country !== "US" && country !== "CA") {
    throw new AppError(
      400,
      "Stripe payouts are for US and Canada organizers. Add your bank details for Razorpay payouts instead.",
      "VALIDATION_ERROR",
    );
  }
  return createStripeConnectOnboardingLink(user, country);
}

export async function refreshOrganizerStripeConnect(userId: string) {
  const user = await User.findById(userId);
  if (!user || !user.isActive) throw new AppError(401, "User not found", "UNAUTHORIZED");
  await refreshStripeConnectStatus(user);
  return serializePayoutProfile(user);
}

export async function executeAutomatedOrganizerPayout(input: {
  payoutId: string;
  adminUserId?: string;
  provider?: "razorpay_route" | "razorpayx" | "stripe_connect";
}) {
  if (!mongoose.isValidObjectId(input.payoutId)) {
    throw new AppError(400, "Invalid payout id", "VALIDATION_ERROR");
  }
  const existing = await EventOrganizerPayout.findById(input.payoutId);
  if (!existing) throw new AppError(404, "Payout not found", "NOT_FOUND");

  await syncOrganizerPayoutForListing(existing.listingId.toString());
  const doc = await EventOrganizerPayout.findById(input.payoutId);
  if (!doc) throw new AppError(404, "Payout not found", "NOT_FOUND");

  if (doc.status === "paid") return serializePayout(doc);
  if (doc.status === "processing") {
    throw new AppError(409, "This payout is already processing", "PAYOUT_IN_PROGRESS");
  }
  if (doc.netMinor <= 0) {
    throw new AppError(400, "Nothing to pay for this event", "VALIDATION_ERROR");
  }
  if (doc.status !== "payable" && doc.status !== "failed") {
    throw new AppError(
      400,
      "This payout is not payable yet — wait until the event has ended",
      "VALIDATION_ERROR",
    );
  }

  const organizer = await User.findById(doc.organizerId);
  if (!organizer) throw new AppError(404, "Organizer not found", "NOT_FOUND");

  // Claim the payout so a double click / second admin can't send it twice.
  const claimed = await EventOrganizerPayout.findOneAndUpdate(
    { _id: doc._id, status: { $in: ["payable", "failed"] } },
    { $set: { status: "processing", failureReason: "" } },
    { new: true },
  );
  if (!claimed) {
    throw new AppError(409, "This payout is already being sent", "PAYOUT_IN_PROGRESS");
  }
  doc.status = "processing";
  const attemptKey = `${doc._id.toString()}-${Date.now().toString(36)}`;
  try {
    return await sendOrganizerPayout(doc, organizer, { ...input, attemptKey });
  } catch (err) {
    // Whatever was already sent is recorded on the doc (e.g. routeDirectMinor), so a retry
    // only sends the remainder.
    const fresh = await EventOrganizerPayout.findById(doc._id);
    if (fresh && fresh.status === "processing") {
      fresh.status = "failed";
      fresh.failureReason =
        fresh.failureReason || (err instanceof Error ? err.message : String(err)).slice(0, 500);
      await fresh.save();
    }
    throw err;
  }
}

async function sendOrganizerPayout(
  doc: InstanceType<typeof EventOrganizerPayout>,
  organizer: InstanceType<typeof User>,
  input: {
    adminUserId?: string;
    provider?: "razorpay_route" | "razorpayx" | "stripe_connect";
    attemptKey: string;
  },
) {
  const chosenProvider =
    input.provider ||
    (doc.currency === "INR"
      ? isRazorpayRouteConfigured()
        ? "razorpay_route"
        : "razorpayx"
      : "stripe_connect");

  if (chosenProvider === "razorpay_route") {
    return payOutViaRazorpayRoute(doc, organizer, input.adminUserId);
  }

  if (chosenProvider === "razorpayx") {
    const { fundAccountId, mode } = await ensureRazorpayXFundAccount(organizer);
    const result = await createRazorpayXPayout({
      fundAccountId,
      amountMinor: doc.netMinor,
      currency: doc.currency,
      mode,
      payoutId: doc._id.toString(),
      attemptKey: input.attemptKey,
      eventTitle: doc.eventTitle,
    });
    doc.provider = "razorpayx";
    doc.providerPayoutId = result.id;
    doc.failureReason = "";
    doc.reference = result.utr || result.id;
    doc.status = result.status === "processed" ? "paid" : "processing";
    if (doc.status === "paid") doc.paidAt = new Date();
    if (input.adminUserId && mongoose.isValidObjectId(input.adminUserId)) {
      doc.paidByAdminId = new mongoose.Types.ObjectId(input.adminUserId);
    }
    await doc.save();
    return serializePayout(doc);
  }

  // Stripe Connect Express transfer
  const status = await refreshStripeConnectStatus(organizer);
  if (!status.stripeAccountId || !status.stripePayoutsEnabled) {
    throw new AppError(
      400,
      "Organizer has not completed Stripe Connect onboarding yet",
      "VALIDATION_ERROR",
    );
  }
  let transferMinor = doc.netMinor;
  let transferCurrency = doc.currency;
  if (doc.currency !== "USD") {
    const bookingPaymentIds = await EventBooking.find({
      listingId: doc.listingId,
      paymentId: { $ne: null },
    }).distinct("paymentId");
    const intentIds = await Payment.find({
      _id: { $in: bookingPaymentIds },
      provider: "stripe",
      status: { $in: ["succeeded", "refunded"] },
    }).distinct("providerPaymentId");
    const settlement = await stripeSettlementRate(intentIds.map(String).filter(Boolean));
    if (!settlement) {
      throw new AppError(
        400,
        `Couldn't work out how much ${doc.currency} this event settled to in Stripe. Pay it manually and mark it paid.`,
        "VALIDATION_ERROR",
      );
    }
    transferCurrency = settlement.currency;
    transferMinor = Math.floor(doc.netMinor * settlement.rate);
  }
  const transfer = await createStripeConnectTransfer({
    destinationAccountId: status.stripeAccountId,
    amountMinor: transferMinor,
    currency: transferCurrency,
    payoutId: doc._id.toString(),
    attemptKey: input.attemptKey,
    eventTitle: doc.eventTitle,
  });
  doc.provider = "stripe_connect";
  doc.providerPayoutId = transfer.id;
  doc.failureReason = "";
  doc.reference = transfer.id;
  doc.status = "paid";
  doc.paidAt = new Date();
  if (input.adminUserId && mongoose.isValidObjectId(input.adminUserId)) {
    doc.paidByAdminId = new mongoose.Types.ObjectId(input.adminUserId);
  }
  await doc.save();
  return serializePayout(doc);
}

/**
 * Razorpay Route payout for one event: releases the held per-payment transfers, then sends
 * any remainder (e.g. sales made before the organizer's Route account was activated, or
 * paid via Stripe) as a direct transfer from the platform's Razorpay balance.
 */
async function payOutViaRazorpayRoute(
  doc: InstanceType<typeof EventOrganizerPayout>,
  organizer: InstanceType<typeof User>,
  adminUserId?: string,
) {
  if (doc.currency !== "INR") {
    throw new AppError(400, "Razorpay Route can only pay INR events", "VALIDATION_ERROR");
  }
  const kycIssue = razorpayRouteKycIssue(organizer);
  if (kycIssue) {
    throw new AppError(
      400,
      `Organizer's payout details are incomplete for Razorpay Route: ${kycIssue}`,
      "VALIDATION_ERROR",
    );
  }
  await provisionRazorpayRouteAccount(organizer);
  const status = await refreshRazorpayRouteStatus(organizer);
  if (status !== "activated") {
    throw new AppError(
      400,
      `Organizer's Razorpay Route account is "${status || "not set up"}" — it must be activated by Razorpay before transfers can be sent`,
      "VALIDATION_ERROR",
    );
  }
  const linkedAccountId = serializePayoutProfile(organizer).razorpayLinkedAccountId;

  const bookingPaymentIds = await EventBooking.find({
    listingId: doc.listingId,
    paymentId: { $ne: null },
  }).distinct("paymentId");
  const payments = await Payment.find({
    _id: { $in: bookingPaymentIds },
    provider: "razorpay",
    "metadata.routeTransferId": { $exists: true, $ne: "" },
  });
  await settlePendingRouteReversals(payments);

  let transferredMinor = 0;
  let releasedCount = 0;
  for (const payment of payments) {
    const meta = paymentMeta(payment);
    if (String(meta.routeAccountId || linkedAccountId) !== linkedAccountId) continue;
    const net = Number(meta.routeTransferMinor || 0) - Number(meta.routeReversedMinor || 0);
    if (net <= 0) continue;
    if (!meta.routeReleased) {
      await releaseRazorpayRouteTransfer(String(meta.routeTransferId));
      await Payment.updateOne({ _id: payment._id }, { $set: { "metadata.routeReleased": true } });
      releasedCount += 1;
    }
    transferredMinor += net;
  }

  doc.provider = "razorpay_route";
  doc.failureReason = "";
  if (adminUserId && mongoose.isValidObjectId(adminUserId)) {
    doc.paidByAdminId = new mongoose.Types.ObjectId(adminUserId);
  }

  const alreadySentDirect = Number(doc.routeDirectMinor || 0);
  const remainderMinor = doc.netMinor - transferredMinor - alreadySentDirect;
  let directId = "";
  if (remainderMinor >= 100) {
    try {
      const result = await createRazorpayRouteTransfer({
        linkedAccountId,
        amountMinor: remainderMinor,
        payoutId: doc._id.toString(),
        eventTitle: doc.eventTitle,
      });
      directId = result.id;
      doc.providerPayoutId = result.id;
      doc.routeDirectMinor = alreadySentDirect + remainderMinor;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      doc.status = "failed";
      doc.failureReason =
        `Released ${releasedCount} held transfer(s) (${moneyLabel("INR", fromMinorUnits(transferredMinor))}), ` +
        `but the remaining ${moneyLabel("INR", fromMinorUnits(remainderMinor))} could not be sent: ${message}. ` +
        "Top up the Razorpay balance and retry, or pay the remainder manually and mark paid.";
      await doc.save();
      throw new AppError(502, doc.failureReason, "PAYOUT_ERROR");
    }
  }

  doc.status = "paid";
  doc.paidAt = new Date();
  doc.reference =
    [
      releasedCount ? `Route: released ${releasedCount} transfer(s)` : "",
      directId ? `direct ${directId}` : "",
    ]
      .filter(Boolean)
      .join(", ")
      .slice(0, 200) || "Route: all transfers already released";
  await doc.save();
  return serializePayout(doc);
}

/** Called from Razorpay / RazorpayX webhook when payout.processed / reversed / failed arrives. */
export async function handleRazorpayXPayoutWebhook(
  eventName: string,
  entity: {
    id?: string;
    reference_id?: string;
    utr?: string | null;
    failure_reason?: string | null;
  },
) {
  const providerPayoutId = String(entity.id || "").trim();
  const refId = String(entity.reference_id || "").trim();
  if (!providerPayoutId && !refId) return;

  const doc = await EventOrganizerPayout.findOne(
    providerPayoutId
      ? { providerPayoutId }
      : mongoose.isValidObjectId(refId)
        ? { _id: refId }
        : { providerPayoutId: "__none__" },
  );
  if (!doc) return;

  if (eventName === "payout.processed") {
    doc.status = "paid";
    doc.paidAt = doc.paidAt || new Date();
    if (entity.utr) doc.reference = String(entity.utr);
    doc.failureReason = "";
    await doc.save();
  } else if (
    eventName === "payout.reversed" ||
    eventName === "payout.failed" ||
    eventName === "payout.rejected"
  ) {
    doc.status = "failed";
    doc.failureReason = String(entity.failure_reason || eventName);
    await doc.save();
  }
}

/** Called from Razorpay webhook when transfer.processed / settled / failed / reversed arrives. */
export async function handleRazorpayRouteTransferWebhook(
  eventName: string,
  entity: {
    id?: string;
    notes?: { eventPayoutId?: string };
    error?: { description?: string };
  },
) {
  const providerPayoutId = String(entity.id || "").trim();
  const notePayoutId = String(entity.notes?.eventPayoutId || "").trim();
  if (!providerPayoutId && !notePayoutId) return;

  const doc = await EventOrganizerPayout.findOne(
    providerPayoutId
      ? { providerPayoutId }
      : mongoose.isValidObjectId(notePayoutId)
        ? { _id: notePayoutId }
        : { providerPayoutId: "__none__" },
  );
  if (!doc) return;

  if (eventName === "transfer.processed" || eventName === "transfer.settled") {
    doc.status = "paid";
    doc.paidAt = doc.paidAt || new Date();
    if (providerPayoutId && !doc.reference) doc.reference = providerPayoutId;
    doc.failureReason = "";
    await doc.save();
  } else if (eventName === "transfer.failed" || eventName === "transfer.reversed") {
    doc.status = "failed";
    doc.failureReason = String(entity.error?.description || eventName);
    await doc.save();
  }
}

/** Called from Stripe webhook on account.updated to sync organizer Connect onboarding status. */
export async function handleStripeAccountUpdatedWebhook(account: {
  id?: string;
  details_submitted?: boolean;
  payouts_enabled?: boolean;
}) {
  const accountId = String(account.id || "").trim();
  if (!accountId) return;
  await User.updateOne(
    { "payoutProfile.stripeAccountId": accountId },
    {
      $set: {
        "payoutProfile.stripeOnboardingComplete": Boolean(account.details_submitted),
        "payoutProfile.stripePayoutsEnabled": Boolean(account.payouts_enabled),
      },
    },
  );
}
