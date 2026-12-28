import mongoose, { Schema, type InferSchemaType } from "mongoose";
import type { CountryCode } from "../../types/domain.js";

const userSchema = new Schema(
  {
    email: { type: String, lowercase: true, trim: true },
    phone: { type: String, trim: true },
    phoneCode: { type: String, trim: true },
    name: { type: String, trim: true, default: "" },
    /** Public profile URL slug (name + id suffix). */
    slug: { type: String, trim: true, lowercase: true, sparse: true, unique: true },
    avatar: { type: String, default: "" },
    banner: { type: String, default: "" },
    bio: { type: String, trim: true, default: "", maxlength: 1000 },
    location: { type: String, trim: true, default: "" },
    gender: { type: String, trim: true, default: "" },
    dateOfBirth: { type: String, trim: true, default: "" },
    website: { type: String, trim: true, default: "" },
    instagram: { type: String, trim: true, default: "" },
    linkedin: { type: String, trim: true, default: "" },
    twitter: { type: String, trim: true, default: "" },
    followers: {
      type: [{ type: Schema.Types.ObjectId, ref: "User" }],
      default: [],
    },
    following: {
      type: [{ type: Schema.Types.ObjectId, ref: "User" }],
      default: [],
    },
    /** Users this account has blocked. Listings and chat are hidden both ways. */
    blockedUsers: {
      type: [{ type: Schema.Types.ObjectId, ref: "User" }],
      default: [],
    },
    passwordHash: { type: String, select: false },
    /** Previous password hashes. Reset cannot reuse the current password or these. */
    passwordHistory: { type: [String], select: false, default: [] },
    providers: {
      type: [
        {
          provider: {
            type: String,
            enum: ["email", "phone", "google", "apple"],
            required: true,
          },
          providerId: { type: String },
        },
      ],
      default: [],
    },
    countryCode: {
      type: String,
      enum: ["US", "CA", "IN"],
      default: "IN",
    },
    devices: {
      type: [
        {
          deviceId: String,
          platform: String,
          pushToken: String,
          lastSeenAt: Date,
        },
      ],
      default: [],
    },
    savedListingIds: { type: [String], default: [] },
    /** ISO timestamps keyed by listing id. Older saves may be missing. */
    savedListingAt: { type: Schema.Types.Mixed, default: () => ({}) },
    compareListingIds: { type: [String], default: [] },
    isActive: { type: Boolean, default: true },
    /** When set, account will be permanently deleted after this timestamp (7-day grace). */
    scheduledDeletionAt: { type: Date, default: null },
    deletionRequestedAt: { type: Date, default: null },
    deletionReason: { type: String, default: "" },
    sellerPremium: {
      status: { type: String, default: "none" },
      isPremiumSeller: { type: Boolean, default: false },
      planKey: { type: String, default: "" },
      trialEndsAt: Date,
      currentPeriodStart: Date,
      currentPeriodEnd: Date,
      cancelAtPeriodEnd: { type: Boolean, default: false },
      trialUsed: { type: Boolean, default: false },
      freeBoostsRemaining: { type: Number, default: 0 },
      freeBoostsPerMonth: { type: Number, default: 3 },
      subscriptionId: { type: Schema.Types.ObjectId, ref: "SellerSubscription" },
      provider: { type: String, default: "" },
    },
    /** Bank/UPI/Stripe Connect details for event ticket organizer payouts. */
    payoutProfile: {
      method: { type: String, enum: ["", "bank", "upi"], default: "" },
      accountHolderName: { type: String, trim: true, default: "" },
      accountNumber: { type: String, trim: true, default: "" },
      ifsc: { type: String, trim: true, uppercase: true, default: "" },
      upiId: { type: String, trim: true, lowercase: true, default: "" },
      razorpayContactId: { type: String, trim: true, default: "" },
      razorpayFundAccountId: { type: String, trim: true, default: "" },
      razorpayLinkedAccountId: { type: String, trim: true, default: "" },
      pan: { type: String, trim: true, uppercase: true, default: "" },
      kycPhone: { type: String, trim: true, default: "" },
      street: { type: String, trim: true, default: "" },
      city: { type: String, trim: true, default: "" },
      state: { type: String, trim: true, default: "" },
      postalCode: { type: String, trim: true, default: "" },
      razorpayStakeholderId: { type: String, trim: true, default: "" },
      razorpayRouteProductId: { type: String, trim: true, default: "" },
      razorpayRouteStatus: { type: String, trim: true, default: "" },
      razorpayRouteSettlementSynced: { type: Boolean, default: false },
      razorpayRouteError: { type: String, trim: true, default: "" },
      stripeAccountId: { type: String, trim: true, default: "" },
      stripeOnboardingComplete: { type: Boolean, default: false },
      stripePayoutsEnabled: { type: Boolean, default: false },
      updatedAt: { type: Date, default: null },
    },
  },
  { timestamps: true },
);

userSchema.index(
  { email: 1 },
  { unique: true, partialFilterExpression: { email: { $type: "string" } } },
);
userSchema.index({ phone: 1, phoneCode: 1 }, { sparse: true });
userSchema.index({ "providers.provider": 1, "providers.providerId": 1 });
userSchema.index({ blockedUsers: 1 });
userSchema.index({ scheduledDeletionAt: 1 }, { sparse: true });
userSchema.index({ "payoutProfile.stripeAccountId": 1 }, { sparse: true });

export type UserDocument = InferSchemaType<typeof userSchema> & {
  _id: mongoose.Types.ObjectId;
  countryCode: CountryCode;
};

export const User = mongoose.model("User", userSchema);
