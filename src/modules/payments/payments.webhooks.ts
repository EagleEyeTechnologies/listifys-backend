import { createHmac, timingSafeEqual } from "crypto";
import { env } from "../../config/env.js";
import { Payment } from "./payment.model.js";
import { WebhookEvent } from "./webhookEvent.model.js";
import { activateForPayment, refundForPayment } from "./activatePayment.js";
import { logger } from "../../utils/logger.js";
import { AppError } from "../../utils/AppError.js";
import { captureRazorpayPayment, fetchRazorpayPayment } from "./payments.service.js";

function safeEqual(a: string, b: string) {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export function verifyRazorpaySignature(input: {
  orderId: string;
  paymentId: string;
  signature: string;
}) {
  if (!env.RAZORPAY_KEY_SECRET) return false;
  const body = `${input.orderId}|${input.paymentId}`;
  const expected = createHmac("sha256", env.RAZORPAY_KEY_SECRET).update(body).digest("hex");
  return safeEqual(expected, input.signature);
}

export async function confirmRazorpayPayment(input: {
  orderId: string;
  paymentId: string;
  signature: string;
}) {
  if (
    !verifyRazorpaySignature({
      orderId: input.orderId,
      paymentId: input.paymentId,
      signature: input.signature,
    })
  ) {
    throw new AppError(400, "Invalid payment signature", "INVALID_SIGNATURE");
  }

  const payment = await Payment.findOne({
    provider: "razorpay",
    providerOrderId: input.orderId,
  });
  if (!payment) {
    throw new AppError(404, "Payment not found", "NOT_FOUND");
  }

  await setProviderPaymentId(payment, input.paymentId);
  if (!(await captureIfAuthorized(input.paymentId))) {
    // Not captured yet: the payment.captured webhook activates it once Razorpay settles.
    throw new AppError(
      409,
      "Your payment is still being confirmed. It will be applied automatically in a moment.",
      "PAYMENT_PENDING",
    );
  }
  return activateForPayment(payment._id.toString());
}

/** True once the payment is captured (capturing it now if it was only authorized). */
async function captureIfAuthorized(paymentId: string) {
  try {
    const remote = await fetchRazorpayPayment(paymentId);
    if (remote?.status === "captured") return true;
    if (remote?.status === "authorized") {
      await captureRazorpayPayment(paymentId, remote.amount, remote.currency);
      return true;
    }
    return false;
  } catch (err) {
    logger.error("Razorpay auto-capture failed", { paymentId, err: String(err) });
    return false;
  }
}

/** A succeeded payment keeps the provider id it succeeded with. */
async function setProviderPaymentId(
  payment: InstanceType<typeof Payment>,
  providerPaymentId: string,
) {
  if (!providerPaymentId || payment.providerPaymentId === providerPaymentId) return;
  if (payment.status === "succeeded" || payment.status === "refunded") return;
  payment.providerPaymentId = providerPaymentId;
  await payment.save();
}

/** Marks a payment failed unless it already succeeded (a later retry on the same order can win). */
async function markPaymentFailed(paymentId: unknown) {
  await Payment.updateOne(
    { _id: paymentId, status: { $in: ["created", "pending"] } },
    { $set: { status: "failed" } },
  );
}

async function recordWebhook(input: {
  provider: "razorpay" | "stripe";
  providerEventId: string;
  eventType: string;
  payload: unknown;
}) {
  try {
    await WebhookEvent.create({
      provider: input.provider,
      providerEventId: input.providerEventId,
      eventType: input.eventType,
      payload: input.payload,
      processed: false,
    });
    return { duplicate: false };
  } catch (err) {
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      (err as { code?: number }).code === 11000
    ) {
      // A delivery that failed half-way is retried by the provider — process it again.
      const existing = await WebhookEvent.findOne({
        provider: input.provider,
        providerEventId: input.providerEventId,
      })
        .select("processed")
        .lean();
      return { duplicate: Boolean(existing?.processed) };
    }
    throw err;
  }
}

export async function handleRazorpayWebhook(
  rawBody: Buffer,
  signature: string,
  eventIdHeader = "",
) {
  if (!env.RAZORPAY_WEBHOOK_SECRET) {
    throw new AppError(503, "Razorpay webhook not configured", "WEBHOOK_UNAVAILABLE");
  }
  const expected = createHmac("sha256", env.RAZORPAY_WEBHOOK_SECRET).update(rawBody).digest("hex");
  if (!safeEqual(expected, signature)) {
    throw new AppError(400, "Invalid webhook signature", "INVALID_SIGNATURE");
  }

  const payload = JSON.parse(rawBody.toString("utf8")) as {
    event?: string;
    payload?: {
      payment?: {
        entity?: {
          id?: string;
          order_id?: string;
          status?: string;
          amount?: number;
          amount_refunded?: number;
        };
      };
      refund?: { entity?: { id?: string; payment_id?: string; amount?: number } };
      order?: { entity?: { id?: string } };
      payout?: {
        entity?: {
          id?: string;
          reference_id?: string;
          utr?: string | null;
          failure_reason?: string | null;
        };
      };
      transfer?: {
        entity?: {
          id?: string;
          notes?: { eventPayoutId?: string };
          error?: { description?: string };
        };
      };
    };
  };

  const event = payload.event || "";
  if (event.startsWith("transfer.") && payload.payload?.transfer?.entity) {
    const { handleRazorpayRouteTransferWebhook } =
      await import("../event-tickets/eventPayout.service.js");
    await handleRazorpayRouteTransferWebhook(event, payload.payload.transfer.entity);
    return { processed: true, event };
  }
  if (event.startsWith("payout.") && payload.payload?.payout?.entity) {
    const { handleRazorpayXPayoutWebhook } =
      await import("../event-tickets/eventPayout.service.js");
    await handleRazorpayXPayoutWebhook(event, payload.payload.payout.entity);
    return { processed: true, event };
  }
  const entity = payload.payload?.payment?.entity;
  const refund = payload.payload?.refund?.entity;
  const orderId = entity?.order_id || payload.payload?.order?.entity?.id || "";
  const paymentId = entity?.id || refund?.payment_id || "";
  // Each refund has its own id, so a second refund on the same payment isn't dropped as a duplicate.
  const eventId =
    eventIdHeader ||
    `${event}:${event.startsWith("refund.") && refund?.id ? refund.id : paymentId || orderId || Date.now()}`;

  const recorded = await recordWebhook({
    provider: "razorpay",
    providerEventId: eventId,
    eventType: event,
    payload,
  });
  if (recorded.duplicate) {
    return { duplicate: true, event };
  }

  if (!orderId) {
    await WebhookEvent.updateOne(
      { provider: "razorpay", providerEventId: eventId },
      { $set: { processed: true, processedAt: new Date() } },
    );
    return { ignored: true, event };
  }

  const payment = await Payment.findOne({
    provider: "razorpay",
    providerOrderId: orderId,
  });
  if (!payment) {
    logger.warn("Razorpay webhook: payment missing", { orderId, event });
    await WebhookEvent.updateOne(
      { provider: "razorpay", providerEventId: eventId },
      { $set: { processed: true, processedAt: new Date(), error: "payment_missing" } },
    );
    return { ignored: true, event };
  }

  try {
    if (event === "payment.captured" || event === "order.paid") {
      if (paymentId) await setProviderPaymentId(payment, paymentId);
      await activateForPayment(payment._id.toString());
      if (payment.purpose === "event_ticket") {
        const { attachRouteTransferForPayment } =
          await import("../event-tickets/eventPayout.service.js");
        await attachRouteTransferForPayment(payment._id.toString());
      }
    } else if (event === "refund.processed") {
      // Partial refunds we issue (refund policies) are recorded by the code that issued them;
      // only a full refund — e.g. one made from the Razorpay dashboard — closes the purchase here.
      const fullyRefunded =
        entity?.status === "refunded" ||
        (Number(entity?.amount) > 0 && Number(entity?.amount_refunded) >= Number(entity?.amount));
      if (fullyRefunded) await refundForPayment(payment._id.toString());
    } else if (event === "payment.failed") {
      await markPaymentFailed(payment._id);
    }
    await WebhookEvent.updateOne(
      { provider: "razorpay", providerEventId: eventId },
      { $set: { processed: true, processedAt: new Date() } },
    );
  } catch (err) {
    await WebhookEvent.updateOne(
      { provider: "razorpay", providerEventId: eventId },
      {
        $set: {
          error: err instanceof Error ? err.message : String(err),
        },
      },
    );
    throw err;
  }

  return { ok: true, event };
}

export async function handleRazorpayXWebhook(rawBody: Buffer, signature: string) {
  const secret = (env.RAZORPAYX_WEBHOOK_SECRET || env.RAZORPAY_WEBHOOK_SECRET || "").trim();
  if (!secret) {
    throw new AppError(503, "RazorpayX webhook not configured", "WEBHOOK_UNAVAILABLE");
  }
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  if (!safeEqual(expected, signature)) {
    throw new AppError(400, "Invalid webhook signature", "INVALID_SIGNATURE");
  }
  const payload = JSON.parse(rawBody.toString("utf8")) as {
    event?: string;
    payload?: {
      payout?: {
        entity?: {
          id?: string;
          reference_id?: string;
          utr?: string | null;
          failure_reason?: string | null;
        };
      };
    };
  };
  const event = payload.event || "";
  if (event.startsWith("payout.") && payload.payload?.payout?.entity) {
    const { handleRazorpayXPayoutWebhook } =
      await import("../event-tickets/eventPayout.service.js");
    await handleRazorpayXPayoutWebhook(event, payload.payload.payout.entity);
    return { processed: true, event };
  }
  return { ignored: true, event };
}

export async function handleStripeWebhook(rawBody: Buffer, signature: string) {
  if (!env.STRIPE_WEBHOOK_SECRET || !env.STRIPE_SECRET_KEY) {
    throw new AppError(503, "Stripe webhook not configured", "WEBHOOK_UNAVAILABLE");
  }

  const parts = Object.fromEntries(
    signature.split(",").map((p) => {
      const [k, v] = p.split("=");
      return [k, v];
    }),
  ) as { t?: string; v1?: string };
  if (!parts.t || !parts.v1) {
    throw new AppError(400, "Invalid Stripe signature header", "INVALID_SIGNATURE");
  }
  // Same 5-minute window as Stripe's own libraries, so a captured payload can't be replayed later.
  if (Math.abs(Date.now() / 1000 - Number(parts.t)) > 300) {
    throw new AppError(400, "Stale Stripe webhook", "INVALID_SIGNATURE");
  }
  const signed = `${parts.t}.${rawBody.toString("utf8")}`;
  const secrets = [env.STRIPE_WEBHOOK_SECRET, env.STRIPE_CONNECT_WEBHOOK_SECRET].filter(
    (s): s is string => Boolean(s && s.trim()),
  );
  const v1 = parts.v1;
  const valid = secrets.some((secret) =>
    safeEqual(createHmac("sha256", secret.trim()).update(signed).digest("hex"), v1),
  );
  if (!valid) {
    throw new AppError(400, "Invalid Stripe signature", "INVALID_SIGNATURE");
  }

  const event = JSON.parse(rawBody.toString("utf8")) as {
    id?: string;
    type?: string;
    data?: {
      object?: {
        id?: string;
        metadata?: Record<string, string>;
        payment_intent?: string | null;
        refunded?: boolean;
      };
    };
  };

  const type = event.type || "";
  const obj = event.data?.object;
  // charge.* events carry the charge (ch_…); our payments are keyed by the PaymentIntent.
  const intentId = (type.startsWith("charge.") ? obj?.payment_intent : obj?.id) || "";
  const eventId = event.id || `${type}:${intentId || Date.now()}`;

  const recorded = await recordWebhook({
    provider: "stripe",
    providerEventId: eventId,
    eventType: type,
    payload: event,
  });
  if (recorded.duplicate) {
    return { duplicate: true, type };
  }

  if (type === "account.updated" && obj?.id) {
    const { handleStripeAccountUpdatedWebhook } =
      await import("../event-tickets/eventPayout.service.js");
    await handleStripeAccountUpdatedWebhook(
      obj as { id?: string; details_submitted?: boolean; payouts_enabled?: boolean },
    );
    await WebhookEvent.updateOne(
      { provider: "stripe", providerEventId: eventId },
      { $set: { processed: true, processedAt: new Date() } },
    );
    return { processed: true, type };
  }

  if (!intentId) {
    await WebhookEvent.updateOne(
      { provider: "stripe", providerEventId: eventId },
      { $set: { processed: true, processedAt: new Date() } },
    );
    return { ignored: true, type };
  }

  const payment = await Payment.findOne({
    provider: "stripe",
    providerPaymentId: intentId,
  });
  if (!payment) {
    logger.warn("Stripe webhook: payment missing", { intentId, type });
    await WebhookEvent.updateOne(
      { provider: "stripe", providerEventId: eventId },
      { $set: { processed: true, processedAt: new Date(), error: "payment_missing" } },
    );
    return { ignored: true, type };
  }

  try {
    if (type === "payment_intent.succeeded") {
      await activateForPayment(payment._id.toString());
    } else if (type === "payment_intent.payment_failed") {
      await markPaymentFailed(payment._id);
    } else if (type === "charge.refunded" && obj?.refunded) {
      // Full refunds only — partial policy refunds are recorded by the code that issues them.
      await refundForPayment(payment._id.toString());
    }
    await WebhookEvent.updateOne(
      { provider: "stripe", providerEventId: eventId },
      { $set: { processed: true, processedAt: new Date() } },
    );
  } catch (err) {
    await WebhookEvent.updateOne(
      { provider: "stripe", providerEventId: eventId },
      {
        $set: {
          error: err instanceof Error ? err.message : String(err),
        },
      },
    );
    throw err;
  }

  return { ok: true, type };
}

export async function confirmStripePaymentIntent(paymentIntentId: string) {
  if (!env.STRIPE_SECRET_KEY) {
    throw new AppError(503, "Stripe not configured", "PAYMENTS_UNAVAILABLE");
  }
  if (!/^pi_[A-Za-z0-9]{8,100}$/.test(paymentIntentId)) {
    throw new AppError(400, "Invalid payment intent", "VALIDATION_ERROR");
  }
  const res = await fetch(`https://api.stripe.com/v1/payment_intents/${paymentIntentId}`, {
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
  });
  if (!res.ok) {
    throw new AppError(502, "Unable to fetch payment intent", "PAYMENT_ERROR");
  }
  const intent = (await res.json()) as { id: string; status: string };
  if (intent.status !== "succeeded") {
    throw new AppError(400, `Payment not completed (${intent.status})`, "PAYMENT_PENDING");
  }

  const payment = await Payment.findOne({
    provider: "stripe",
    providerPaymentId: intent.id,
  });
  if (!payment) {
    throw new AppError(404, "Payment not found", "NOT_FOUND");
  }
  return activateForPayment(payment._id.toString());
}
