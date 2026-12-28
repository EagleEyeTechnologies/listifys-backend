import { Payment } from "./payment.model.js";

/**
 * Atomically marks a payment succeeded. Returns null when it was already succeeded (another
 * webhook / confirm call won the race) or refunded, so activation side effects run exactly once.
 * "failed" can still succeed: Razorpay lets a buyer retry a failed attempt on the same order.
 */
export function claimPaymentSuccess(paymentId: string) {
  return Payment.findOneAndUpdate(
    { _id: paymentId, status: { $in: ["created", "pending", "failed", "cancelled"] } },
    { $set: { status: "succeeded", succeededAt: new Date() } },
    { new: true },
  );
}
