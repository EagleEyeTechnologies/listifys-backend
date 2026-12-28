import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { requireAuth } from "../../middleware/auth.js";
import { AppError } from "../../utils/AppError.js";
import { env } from "../../config/env.js";
import {
  confirmFreeBooking,
  createPendingTicketCheckout,
  cancelPendingTicketBooking,
  getBookingForUser,
  getMyBookings,
  getOrganizerBookings,
  organizerCancelBooking,
  organizerCheckIn,
  organizerResolveWithdrawal,
  quoteTickets,
  requestBookingWithdrawal,
  serializeBooking,
} from "./eventTickets.service.js";
import {
  getOrganizerEarnings,
  getOrganizerPayoutForListing,
  updateOrganizerPayoutProfile,
} from "./eventPayout.service.js";
import {
  createRazorpayOrder,
  createStripePaymentIntent,
  paymentConfigFor,
  paymentCountryForCharge,
} from "../payments/payments.service.js";
import {
  confirmRazorpayPayment,
  confirmStripePaymentIntent,
} from "../payments/payments.webhooks.js";

export const eventTicketsRouter = Router();

const bookSchema = z.object({
  ticketQuantity: z.coerce.number().int().min(1).max(50),
  ticketTierId: z.string().max(80).optional(),
  attendeeName: z.string().max(120).optional(),
  attendeePhone: z.string().max(40).optional(),
  notes: z.string().max(500).optional(),
});

eventTicketsRouter.get(
  "/my-bookings",
  requireAuth,
  asyncHandler(async (req, res) => {
    const items = await getMyBookings(String(req.userId));
    res.json({ success: true, data: { items } });
  }),
);

eventTicketsRouter.get(
  "/my-bookings/:bookingId",
  requireAuth,
  asyncHandler(async (req, res) => {
    const booking = await getBookingForUser(String(req.params.bookingId), String(req.userId));
    res.json({ success: true, data: booking });
  }),
);

eventTicketsRouter.post(
  "/my-bookings/:bookingId/cancel",
  requireAuth,
  asyncHandler(async (req, res) => {
    const booking = await cancelPendingTicketBooking(
      String(req.userId),
      String(req.params.bookingId),
    );
    res.json({ success: true, data: booking });
  }),
);

eventTicketsRouter.post(
  "/my-bookings/:bookingId/withdraw",
  requireAuth,
  asyncHandler(async (req, res) => {
    const booking = await requestBookingWithdrawal({
      userId: String(req.userId),
      bookingId: String(req.params.bookingId),
      reason: typeof req.body?.reason === "string" ? req.body.reason : undefined,
    });
    res.json({
      success: true,
      message:
        booking.status === "withdraw_requested"
          ? "Withdrawal request sent to the organizer."
          : booking.status === "refunded"
            ? "Booking cancelled. Your refund is on its way."
            : "Booking cancelled.",
      data: booking,
    });
  }),
);

const razorpayVerifySchema = z.object({
  orderId: z.string().min(1),
  paymentId: z.string().min(1),
  signature: z.string().min(1),
});

eventTicketsRouter.post(
  "/verify/razorpay",
  requireAuth,
  asyncHandler(async (req, res) => {
    const parsed = razorpayVerifySchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(400, "Invalid payload", "VALIDATION_ERROR");
    }
    const result = await confirmRazorpayPayment(parsed.data);
    res.json({
      success: true,
      data: {
        paymentId: result.payment._id.toString(),
        bookingId: result.bookingId,
        status: result.status,
        already: result.already,
      },
    });
  }),
);

const stripeVerifySchema = z.object({
  paymentIntentId: z.string().min(1),
});

eventTicketsRouter.post(
  "/verify/stripe",
  requireAuth,
  asyncHandler(async (req, res) => {
    const parsed = stripeVerifySchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(400, "Invalid payload", "VALIDATION_ERROR");
    }
    const result = await confirmStripePaymentIntent(parsed.data.paymentIntentId);
    res.json({
      success: true,
      data: {
        paymentId: result.payment._id.toString(),
        bookingId: result.bookingId,
        status: result.status,
        already: result.already,
      },
    });
  }),
);

eventTicketsRouter.get(
  "/:listingId/bookings",
  requireAuth,
  asyncHandler(async (req, res) => {
    const data = await getOrganizerBookings(String(req.params.listingId), String(req.userId));
    res.json({ success: true, data });
  }),
);

eventTicketsRouter.get(
  "/organizer/earnings",
  requireAuth,
  asyncHandler(async (req, res) => {
    const data = await getOrganizerEarnings(String(req.userId));
    res.json({ success: true, data });
  }),
);

eventTicketsRouter.get(
  "/organizer/earnings/:listingId",
  requireAuth,
  asyncHandler(async (req, res) => {
    const data = await getOrganizerPayoutForListing(
      String(req.params.listingId),
      String(req.userId),
    );
    res.json({ success: true, data });
  }),
);

const payoutProfileSchema = z.discriminatedUnion("method", [
  z.object({
    method: z.literal("upi"),
    accountHolderName: z.string().min(2).max(120),
    upiId: z.string().min(3).max(120),
  }),
  z.object({
    method: z.literal("bank"),
    accountHolderName: z.string().min(2).max(120),
    accountNumber: z.string().min(6).max(20),
    ifsc: z.string().min(4).max(20),
    pan: z.string().max(10).optional(),
    kycPhone: z.string().max(20).optional(),
    street: z.string().max(255).optional(),
    city: z.string().max(80).optional(),
    state: z.string().max(80).optional(),
    postalCode: z.string().max(10).optional(),
  }),
]);

eventTicketsRouter.put(
  "/organizer/payout-profile",
  requireAuth,
  asyncHandler(async (req, res) => {
    const parsed = payoutProfileSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(400, "Invalid payout details", "VALIDATION_ERROR", parsed.error.flatten());
    }
    const data = await updateOrganizerPayoutProfile(String(req.userId), parsed.data);
    res.json({ success: true, data });
  }),
);

eventTicketsRouter.post(
  "/organizer/stripe-connect/onboard",
  requireAuth,
  asyncHandler(async (req, res) => {
    const { startOrganizerStripeOnboarding } = await import("./eventPayout.service.js");
    const data = await startOrganizerStripeOnboarding(String(req.userId), req.countryCode);
    res.json({ success: true, data });
  }),
);

eventTicketsRouter.post(
  "/organizer/stripe-connect/refresh",
  requireAuth,
  asyncHandler(async (req, res) => {
    const { refreshOrganizerStripeConnect } = await import("./eventPayout.service.js");
    const data = await refreshOrganizerStripeConnect(String(req.userId));
    res.json({ success: true, data });
  }),
);

const organizerNoteSchema = z.object({ reason: z.string().max(500).optional() });

eventTicketsRouter.post(
  "/organizer/bookings/:bookingId/cancel",
  requireAuth,
  asyncHandler(async (req, res) => {
    const body = organizerNoteSchema.safeParse(req.body || {});
    if (!body.success) throw new AppError(400, "Invalid payload", "VALIDATION_ERROR");
    const data = await organizerCancelBooking({
      userId: String(req.userId),
      bookingId: String(req.params.bookingId),
      reason: body.data.reason,
    });
    res.json({ success: true, data });
  }),
);

eventTicketsRouter.post(
  "/organizer/bookings/:bookingId/withdrawal",
  requireAuth,
  asyncHandler(async (req, res) => {
    const body = z
      .object({ approve: z.boolean(), note: z.string().max(500).optional() })
      .safeParse(req.body);
    if (!body.success) throw new AppError(400, "Invalid payload", "VALIDATION_ERROR");
    const data = await organizerResolveWithdrawal({
      userId: String(req.userId),
      bookingId: String(req.params.bookingId),
      approve: body.data.approve,
      note: body.data.note,
    });
    res.json({ success: true, data });
  }),
);

eventTicketsRouter.post(
  "/organizer/bookings/:bookingId/check-in",
  requireAuth,
  asyncHandler(async (req, res) => {
    const data = await organizerCheckIn({
      userId: String(req.userId),
      bookingId: String(req.params.bookingId),
      undo: Boolean(req.body?.undo),
    });
    res.json({ success: true, data });
  }),
);

eventTicketsRouter.post(
  "/:listingId/book",
  requireAuth,
  asyncHandler(async (req, res) => {
    const parsed = bookSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(400, "Invalid payload", "VALIDATION_ERROR");
    }
    const listingId = String(req.params.listingId);
    const result = await confirmFreeBooking({
      userId: String(req.userId),
      listingId,
      ...parsed.data,
    });
    res.json({
      success: true,
      data: {
        free: true,
        booking: serializeBooking(result.booking),
      },
    });
  }),
);

eventTicketsRouter.post(
  "/:listingId/checkout",
  requireAuth,
  asyncHandler(async (req, res) => {
    const parsed = bookSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(400, "Invalid payload", "VALIDATION_ERROR");
    }

    const listingId = String(req.params.listingId);
    const qty = parsed.data.ticketQuantity;
    const quote = await quoteTickets(listingId, parsed.data.ticketTierId, qty);
    const listing = quote.listing;

    if (quote.unitPrice <= 0) {
      const result = await confirmFreeBooking({
        userId: String(req.userId),
        listingId,
        ...parsed.data,
      });
      res.json({
        success: true,
        data: {
          free: true,
          booking: serializeBooking(result.booking),
        },
      });
      return;
    }

    const currency = (listing.currency || "USD").toUpperCase();
    const cfg = await paymentConfigFor(
      paymentCountryForCharge(currency, listing.countryCode, req.countryCode),
    );
    if (!cfg.provider) {
      throw new AppError(
        503,
        "Payments are not configured for this market yet",
        "PAYMENTS_UNAVAILABLE",
      );
    }

    const amountMinor = Math.round(quote.totalMajor * 100);

    if (cfg.provider === "razorpay") {
      const order = await createRazorpayOrder({
        amountMinor,
        currency,
        receipt: `evt_${Date.now()}`.slice(0, 40),
        notes: {
          purpose: "event_ticket",
          listingId,
          userId: String(req.userId),
        },
      });
      const result = await createPendingTicketCheckout({
        userId: String(req.userId),
        listingId,
        ticketQuantity: qty,
        ticketTierId: parsed.data.ticketTierId,
        attendeeName: parsed.data.attendeeName,
        attendeePhone: parsed.data.attendeePhone,
        notes: parsed.data.notes,
        countryCode: req.countryCode,
        provider: "razorpay",
        providerOrderId: order.id,
      });
      if (result.free) {
        res.json({
          success: true,
          data: { free: true, booking: serializeBooking(result.booking) },
        });
        return;
      }
      res.json({
        success: true,
        data: {
          free: false,
          provider: "razorpay" as const,
          keyId: env.RAZORPAY_KEY_ID,
          orderId: order.id,
          amountMinor: result.payment.totalMinor,
          currency: result.payment.currency,
          paymentId: result.payment._id.toString(),
          bookingId: result.booking._id.toString(),
        },
      });
      return;
    }

    const intent = await createStripePaymentIntent({
      amountMinor,
      currency,
      metadata: {
        purpose: "event_ticket",
        listingId,
        userId: String(req.userId),
      },
    });
    const result = await createPendingTicketCheckout({
      userId: String(req.userId),
      listingId,
      ticketQuantity: qty,
      ticketTierId: parsed.data.ticketTierId,
      attendeeName: parsed.data.attendeeName,
      attendeePhone: parsed.data.attendeePhone,
      notes: parsed.data.notes,
      countryCode: req.countryCode,
      provider: "stripe",
      providerPaymentId: intent.id,
    });
    if (result.free) {
      res.json({
        success: true,
        data: { free: true, booking: serializeBooking(result.booking) },
      });
      return;
    }
    result.payment.providerPaymentId = intent.id;
    await result.payment.save();

    res.json({
      success: true,
      data: {
        free: false,
        provider: "stripe" as const,
        publishableKey: env.STRIPE_PUBLISHABLE_KEY,
        clientSecret: intent.client_secret,
        paymentIntentId: intent.id,
        amountMinor: result.payment.totalMinor,
        currency: result.payment.currency,
        paymentId: result.payment._id.toString(),
        bookingId: result.booking._id.toString(),
      },
    });
  }),
);
