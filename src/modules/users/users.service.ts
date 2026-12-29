import mongoose from "mongoose";
import { z } from "zod";
import { User } from "./user.model.js";
import { Listing } from "../listings/listing.model.js";
import { AppError } from "../../utils/AppError.js";
import { publicPremiumStatus } from "../premium/premium.service.js";
import { getSellerReviewStats } from "../reviews/reviews.service.js";
import { isMongoObjectId, sellerSlugFrom } from "../../utils/slug.js";
import { issueOtp, verifyOtp } from "../auth/otp.js";
import { absolutizeMediaUrl } from "../../utils/mediaUrl.js";
import {
  assertValidDateOfBirth,
  assertValidNationalPhone,
  displayEmail,
  isApplePrivateRelayEmail,
  resolveAccountPhoneCode,
} from "../../utils/phone.js";
import { socialLinkError, type SocialField } from "../../utils/socialLinks.js";
import { personNameSchema } from "../../utils/personName.js";
import {
  payoutProfileComplete,
  serializePayoutProfile,
} from "../event-tickets/eventPayout.service.js";
import { countryFromPlaceText } from "../../utils/market.js";
import { syncUserMarket } from "./userMarket.js";

function socialUrlField(field: SocialField, max: number) {
  return z
    .string()
    .max(max)
    .optional()
    .superRefine((value, ctx) => {
      const message = socialLinkError(field, value || "");
      if (message) ctx.addIssue({ code: "custom", message });
    });
}

export const updateMeSchema = z
  .object({
    name: personNameSchema.optional(),
    avatar: z.union([z.string().max(4000), z.literal("")]).optional(),
    banner: z.union([z.string().max(4000), z.literal("")]).optional(),
    bio: z.string().max(1000).optional(),
    location: z.string().max(200).optional(),
    gender: z.string().max(40).optional(),
    dateOfBirth: z.string().max(20).optional(),
    website: socialUrlField("website", 300),
    instagram: socialUrlField("instagram", 300),
    linkedin: socialUrlField("linkedin", 300),
    twitter: socialUrlField("twitter", 300),
    countryCode: z.enum(["US", "CA", "IN"]).optional(),
  })
  .strict();

export const changeEmailRequestSchema = z.object({
  email: z.string().email(),
});

export const changeEmailVerifySchema = z.object({
  email: z.string().email(),
  code: z.string().min(4).max(8),
});

export const changePhoneRequestSchema = z.object({
  phone: z.string().min(8).max(20),
  phoneCode: z.string().min(1).max(5).default("+91"),
});

export const changePhoneVerifySchema = z.object({
  phone: z.string().min(8).max(20),
  phoneCode: z.string().min(1).max(5).default("+91"),
  code: z.string().min(4).max(8),
});

function idsOf(arr?: unknown) {
  if (!Array.isArray(arr)) return [];
  return arr.map((id) => String(id));
}

function userPublicSlug(user: InstanceType<typeof User>) {
  if (user.slug) return user.slug;
  const generated = sellerSlugFrom(user.name || "seller", user._id.toString());
  user.slug = generated;
  void user.save().catch(() => undefined);
  return generated;
}

export function toMeUser(user: InstanceType<typeof User>) {
  const emailShown = displayEmail(user.email);
  return {
    id: user._id.toString(),
    slug: userPublicSlug(user),
    email: emailShown === "—" ? null : emailShown,
    phone: user.phone || null,
    phoneCode: user.phone
      ? resolveAccountPhoneCode(
          user.phoneCode,
          user.countryCode,
          countryFromPlaceText(user.location),
        )
      : user.phoneCode || null,
    name: user.name || "",
    avatar: absolutizeMediaUrl(user.avatar),
    banner: absolutizeMediaUrl(user.banner),
    bio: user.bio || "",
    location: user.location || "",
    gender: user.gender || "",
    dateOfBirth: user.dateOfBirth || "",
    website: user.website || "",
    instagram: user.instagram || "",
    linkedin: user.linkedin || "",
    twitter: user.twitter || "",
    countryCode: user.countryCode || "IN",
    savedListingIds: user.savedListingIds || [],
    compareListingIds: user.compareListingIds || [],
    followersCount: idsOf(user.followers).length,
    followingCount: idsOf(user.following).length,
    premium: publicPremiumStatus(user),
    payoutProfile: serializePayoutProfile(user),
    payoutProfileComplete: payoutProfileComplete(serializePayoutProfile(user)),
    scheduledDeletionAt: user.scheduledDeletionAt
      ? new Date(user.scheduledDeletionAt).toISOString()
      : null,
    createdAt:
      (user as InstanceType<typeof User> & { createdAt?: Date }).createdAt?.toISOString?.() ?? null,
  };
}

export async function toPublicUser(user: InstanceType<typeof User>, viewerId?: string) {
  const stats = await getSellerReviewStats(user._id.toString());
  const isSelf = viewerId === user._id.toString();
  const listingCount = await Listing.countDocuments({
    seller: user._id,
    status: { $in: isSelf ? ["active", "sold", "paused"] : ["active", "sold"] },
  });
  const soldCount = await Listing.countDocuments({
    seller: user._id,
    status: "sold",
  });
  const followerIds = idsOf(user.followers);
  const followingIds = idsOf(user.following);
  const id = user._id.toString();
  const slug = userPublicSlug(user);
  return {
    id,
    slug,
    name: user.name || "",
    avatar: absolutizeMediaUrl(user.avatar),
    banner: absolutizeMediaUrl(user.banner),
    bio: user.bio || "",
    location: user.location || "",
    countryCode: user.countryCode || "IN",
    createdAt:
      (user as InstanceType<typeof User> & { createdAt?: Date }).createdAt?.toISOString?.() ?? null,
    averageRating: stats.averageRating,
    totalReviews: stats.totalReviews,
    listingCount,
    soldCount,
    followersCount: followerIds.length,
    followingCount: followingIds.length,
    isFollowing: viewerId ? followerIds.includes(viewerId) : false,
  };
}

export async function requireUser(idOrSlug: string) {
  const user = await findUserByIdOrSlug(idOrSlug);
  if (!user || !user.isActive) {
    throw new AppError(404, "User not found", "NOT_FOUND");
  }
  return user;
}

export async function findUserByIdOrSlug(idOrSlug: string) {
  const key = String(idOrSlug || "").trim();
  if (!key) return null;
  if (isMongoObjectId(key)) {
    const byId = await User.findById(key);
    if (byId) return byId;
  }
  const bySlug = await User.findOne({ slug: key.toLowerCase() });
  if (bySlug) return bySlug;
  // Old links where the name part of the slug changed: match on the id suffix (uses the slug index).
  const short = key.match(/-([a-f0-9]{6})$/i)?.[1]?.toLowerCase();
  if (short) {
    return User.findOne({ slug: new RegExp(`-${short}$`) });
  }
  return null;
}

/** Public profile even when the user doc is missing but listings still reference the seller id. */
export async function getPublicSellerProfile(idOrSlug: string, viewerId?: string) {
  const user = await findUserByIdOrSlug(idOrSlug);
  if (user && user.isActive) {
    return toPublicUser(user, viewerId);
  }

  const id = user?._id?.toString() || (isMongoObjectId(idOrSlug) ? idOrSlug : "");
  if (!id) {
    throw new AppError(404, "User not found", "NOT_FOUND");
  }

  const listings = await Listing.find({
    seller: id,
    status: { $in: ["active", "sold", "paused"] },
  })
    .sort({ updatedAt: -1 })
    .limit(50);

  if (!listings.length) {
    throw new AppError(404, "User not found", "NOT_FOUND");
  }

  const sample = listings[0];
  const activeCount = listings.filter((l) => l.status === "active").length;
  const soldCount = await Listing.countDocuments({ seller: id, status: "sold" });
  const stubSlug = sellerSlugFrom(sample.sellerName || "seller", id);
  return {
    id,
    slug: stubSlug,
    name: sample.sellerName || "Seller",
    avatar: absolutizeMediaUrl(sample.sellerAvatar),
    banner: "",
    bio: "",
    location: sample.city || sample.location || "",
    countryCode: sample.countryCode || "IN",
    createdAt: null,
    averageRating: 0,
    totalReviews: 0,
    listingCount: activeCount || listings.length,
    soldCount,
    followersCount: 0,
    followingCount: 0,
    isFollowing: false,
    stub: true,
  };
}

export async function updateMe(userId: string, input: z.infer<typeof updateMeSchema>) {
  const user = await User.findById(userId);
  if (!user || !user.isActive) {
    throw new AppError(401, "User not found", "UNAUTHORIZED");
  }
  const fields = [
    "name",
    "avatar",
    "banner",
    "bio",
    "location",
    "gender",
    "dateOfBirth",
    "website",
    "instagram",
    "linkedin",
    "twitter",
    "countryCode",
  ] as const;
  for (const key of fields) {
    if (input[key] !== undefined) {
      let value: unknown = input[key];
      if (key === "dateOfBirth") {
        try {
          value = assertValidDateOfBirth(String(value || ""));
        } catch (err) {
          throw new AppError(
            400,
            err instanceof Error ? err.message : "Invalid date of birth",
            "VALIDATION_ERROR",
          );
        }
      }
      (user as unknown as Record<string, unknown>)[key] = value;
    }
  }
  const fromLocation = countryFromPlaceText(user.location);
  if (fromLocation) user.countryCode = fromLocation;
  await user.save();
  await syncUserMarket(user._id.toString());
  const fresh = await User.findById(user._id);
  return toMeUser(fresh || user);
}

export async function requestEmailChange(userId: string, emailRaw: string) {
  const email = emailRaw.trim().toLowerCase();
  if (isApplePrivateRelayEmail(email)) {
    throw new AppError(
      400,
      "Please use your personal email address, not an Apple Hide My Email address.",
      "PRIVATE_EMAIL_NOT_ALLOWED",
    );
  }
  const taken = await User.findOne({ email, _id: { $ne: userId } });
  if (taken) {
    throw new AppError(409, "Email already in use", "EMAIL_EXISTS");
  }
  return issueOtp("email", email, "email_change");
}

export async function verifyEmailChange(userId: string, emailRaw: string, code: string) {
  const email = emailRaw.trim().toLowerCase();
  await verifyOtp("email", email, code);
  const user = await User.findById(userId);
  if (!user || !user.isActive) {
    throw new AppError(401, "User not found", "UNAUTHORIZED");
  }
  const taken = await User.findOne({ email, _id: { $ne: userId } });
  if (taken) {
    throw new AppError(409, "Email already in use", "EMAIL_EXISTS");
  }
  user.email = email;
  if (!user.providers?.some((p) => p.provider === "email")) {
    user.providers.push({ provider: "email", providerId: email });
  }
  await user.save();
  return toMeUser(user);
}

export async function requestPhoneChange(userId: string, phone: string, phoneCode: string) {
  let normalized: { phoneCode: string; phone: string };
  try {
    normalized = assertValidNationalPhone(phoneCode, phone);
  } catch (err) {
    throw new AppError(
      400,
      err instanceof Error ? err.message : "Invalid phone number",
      "VALIDATION_ERROR",
    );
  }
  const taken = await User.findOne({
    phone: normalized.phone,
    _id: { $ne: userId },
  });
  if (taken) {
    throw new AppError(409, "Phone already in use", "PHONE_EXISTS");
  }
  return issueOtp("phone", `${normalized.phoneCode}:${normalized.phone}`);
}

export async function verifyPhoneChange(
  userId: string,
  phone: string,
  phoneCode: string,
  code: string,
) {
  let normalized: { phoneCode: string; phone: string };
  try {
    normalized = assertValidNationalPhone(phoneCode, phone);
  } catch (err) {
    throw new AppError(
      400,
      err instanceof Error ? err.message : "Invalid phone number",
      "VALIDATION_ERROR",
    );
  }
  await verifyOtp("phone", `${normalized.phoneCode}:${normalized.phone}`, code);
  const user = await User.findById(userId);
  if (!user || !user.isActive) {
    throw new AppError(401, "User not found", "UNAUTHORIZED");
  }
  const taken = await User.findOne({
    phone: normalized.phone,
    _id: { $ne: userId },
  });
  if (taken) {
    throw new AppError(409, "Phone already in use", "PHONE_EXISTS");
  }
  user.phone = normalized.phone;
  user.phoneCode = normalized.phoneCode;
  if (!user.providers?.some((p) => p.provider === "phone")) {
    user.providers.push({
      provider: "phone",
      providerId: `${normalized.phoneCode}:${normalized.phone}`,
    });
  }
  await user.save();
  return toMeUser(user);
}

async function personFromUser(user: InstanceType<typeof User>, viewerFollowing: string[]) {
  const stats = await getSellerReviewStats(user._id.toString());
  const listingCount = await Listing.countDocuments({
    seller: user._id,
    status: "active",
  });
  const id = user._id.toString();
  const slug = userPublicSlug(user);
  return {
    id,
    slug,
    name: user.name || "User",
    avatar: absolutizeMediaUrl(user.avatar),
    location: user.location || user.countryCode || "",
    listingCount,
    rating: stats.averageRating,
    verified: false,
    isFollowing: viewerFollowing.includes(id),
    href: `/sellerprofile/${slug}`,
  };
}

export async function listConnections(
  userId: string,
  mode: "followers" | "following",
  viewerId?: string,
) {
  const user = await requireUser(userId);
  const ids = idsOf(mode === "followers" ? user.followers : user.following);
  if (!ids.length) return [];
  const people = await User.find({ _id: { $in: ids }, isActive: true });
  const viewer = viewerId ? await User.findById(viewerId) : user;
  const viewerFollowing = idsOf(viewer?.following);
  return Promise.all(people.map((p) => personFromUser(p, viewerFollowing)));
}

export async function listBlockedUsers(userId: string) {
  const user = await requireUser(userId);
  const ids = idsOf(user.blockedUsers);
  if (!ids.length) return [];
  const people = await User.find({ _id: { $in: ids }, isActive: true });
  const viewerFollowing = idsOf(user.following);
  return Promise.all(people.map((p) => personFromUser(p, viewerFollowing)));
}

export async function toggleFollow(viewerId: string, targetId: string) {
  if (viewerId === targetId) {
    throw new AppError(400, "Cannot follow yourself", "VALIDATION_ERROR");
  }
  const [viewer, target] = await Promise.all([User.findById(viewerId), requireUser(targetId)]);
  if (!viewer || !viewer.isActive) {
    throw new AppError(401, "User not found", "UNAUTHORIZED");
  }

  const realTargetId = target._id.toString();
  if (realTargetId === viewerId) {
    throw new AppError(400, "Cannot follow yourself", "VALIDATION_ERROR");
  }
  const already = idsOf(viewer.following).includes(realTargetId);
  if (!already && (await isEitherBlocked(viewerId, realTargetId))) {
    throw new AppError(403, "You can't follow this user", "FORBIDDEN");
  }
  const op = already ? "$pull" : "$addToSet";
  const [updatedViewer, updatedTarget] = await Promise.all([
    User.findByIdAndUpdate(viewer._id, { [op]: { following: target._id } }, { new: true }).select(
      "following",
    ),
    User.findByIdAndUpdate(target._id, { [op]: { followers: viewer._id } }, { new: true }).select(
      "followers",
    ),
  ]);
  return {
    following: !already,
    followersCount: idsOf(updatedTarget?.followers).length,
    followingCount: idsOf(updatedViewer?.following).length,
  };
}

export async function removeFollower(userId: string, followerId: string) {
  if (!isMongoObjectId(followerId)) {
    throw new AppError(400, "Invalid user id", "VALIDATION_ERROR");
  }
  const user = await User.findById(userId).select("isActive");
  if (!user || !user.isActive) {
    throw new AppError(401, "User not found", "UNAUTHORIZED");
  }
  await Promise.all([
    User.updateOne({ _id: userId }, { $pull: { followers: followerId } }),
    User.updateOne({ _id: followerId }, { $pull: { following: userId } }),
  ]);
  return { ok: true };
}

const DELETION_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/** Schedule account deletion with a 7-day grace period (App Store requirement). */
export async function requestAccountDeletion(userId: string, reason: string) {
  const trimmed = reason.trim();
  if (trimmed.length < 3) {
    throw new AppError(400, "Please tell us why you are deleting your account", "VALIDATION_ERROR");
  }
  const user = await User.findById(userId);
  if (!user || !user.isActive) {
    throw new AppError(401, "User not found", "UNAUTHORIZED");
  }
  if (user.scheduledDeletionAt) {
    return {
      scheduledDeletionAt: new Date(user.scheduledDeletionAt).toISOString(),
      daysRemaining: Math.max(
        0,
        Math.ceil(
          (new Date(user.scheduledDeletionAt).getTime() - Date.now()) / (24 * 60 * 60 * 1000),
        ),
      ),
      alreadyScheduled: true,
    };
  }
  const when = new Date(Date.now() + DELETION_GRACE_MS);
  user.scheduledDeletionAt = when;
  user.deletionRequestedAt = new Date();
  user.deletionReason = trimmed.slice(0, 500);
  await user.save();
  return {
    scheduledDeletionAt: when.toISOString(),
    daysRemaining: 7,
    alreadyScheduled: false,
  };
}

/** Cancel a pending account deletion during the grace period. */
export async function cancelAccountDeletion(userId: string) {
  const user = await User.findById(userId);
  if (!user || !user.isActive) {
    throw new AppError(401, "User not found", "UNAUTHORIZED");
  }
  if (!user.scheduledDeletionAt) {
    throw new AppError(400, "No deletion is scheduled", "VALIDATION_ERROR");
  }
  user.set("scheduledDeletionAt", null);
  user.set("deletionRequestedAt", null);
  user.set("deletionReason", "");
  await user.save();
  return { ok: true };
}

/**
 * Soft-delete / anonymize accounts whose grace period has elapsed.
 * Safe to call from login or a periodic job.
 */
export async function purgeExpiredAccountDeletions(limit = 50) {
  const due = await User.find({
    scheduledDeletionAt: { $lte: new Date() },
    isActive: true,
  }).limit(limit);

  let purged = 0;
  for (const user of due) {
    const id = user._id.toString();
    await Listing.updateMany(
      { seller: user._id, status: { $in: ["active", "paused"] } },
      { $set: { status: "removed" } },
    ).catch(() => undefined);

    user.isActive = false;
    user.email = `deleted_${id}@deleted.listifys.local`;
    user.phone = "";
    user.phoneCode = "";
    user.name = "Deleted User";
    user.avatar = "";
    user.banner = "";
    user.bio = "";
    user.location = "";
    user.website = "";
    user.instagram = "";
    user.linkedin = "";
    user.twitter = "";
    user.gender = "";
    user.dateOfBirth = "";
    user.set("devices", []);
    user.set("passwordHash", undefined);
    user.set("passwordHistory", []);
    user.set("providers", []);
    user.set("followers", []);
    user.set("following", []);
    user.set("blockedUsers", []);
    user.set("savedListingIds", []);
    user.set("savedListingAt", {});
    user.set("compareListingIds", []);
    user.set("payoutProfile", {});
    user.set("scheduledDeletionAt", null);
    user.set("deletionReason", "");
    await user.save();
    await User.updateMany(
      { $or: [{ followers: user._id }, { following: user._id }] },
      { $pull: { followers: user._id, following: user._id } },
    ).catch(() => undefined);
    const { revokeAllLoginSessions } = await import("../auth/loginActivity.js");
    await revokeAllLoginSessions(id).catch(() => undefined);
    purged += 1;
  }
  return { purged };
}

export async function isEitherBlocked(userId: string, otherId: string) {
  if (!userId || !otherId || userId === otherId) return false;
  if (!isMongoObjectId(userId) || !isMongoObjectId(otherId)) return false;
  const [a, b] = await Promise.all([
    User.findById(userId).select("blockedUsers").lean(),
    User.findById(otherId).select("blockedUsers").lean(),
  ]);
  const aBlocked = (a?.blockedUsers || []).some((id) => String(id) === otherId);
  const bBlocked = (b?.blockedUsers || []).some((id) => String(id) === userId);
  return aBlocked || bBlocked;
}

/** Sellers the viewer should not see: people they blocked, and people who blocked them. */
export async function hiddenSellerIds(viewerId?: string) {
  if (!viewerId || !isMongoObjectId(viewerId)) return [] as mongoose.Types.ObjectId[];
  const me = await User.findById(viewerId).select("blockedUsers").lean();
  const mine = (me?.blockedUsers || []).map((id) => String(id));
  const others = await User.find({ blockedUsers: viewerId }).select("_id").lean();
  const ids = new Set<string>([...mine, ...others.map((row) => String(row._id))]);
  return [...ids].filter((id) => isMongoObjectId(id)).map((id) => new mongoose.Types.ObjectId(id));
}

export async function blockUser(userId: string, targetIdOrSlug: string) {
  const target = await findUserByIdOrSlug(targetIdOrSlug);
  if (!target || !target.isActive) throw new AppError(404, "User not found", "NOT_FOUND");
  const targetId = target._id.toString();
  if (targetId === userId) throw new AppError(400, "You can't block yourself", "VALIDATION_ERROR");
  await User.updateOne(
    { _id: userId },
    {
      $addToSet: { blockedUsers: target._id },
      $pull: { following: target._id, followers: target._id },
    },
  );
  await User.updateOne({ _id: target._id }, { $pull: { following: userId, followers: userId } });
  return { blocked: true, userId: targetId };
}

export async function unblockUser(userId: string, targetIdOrSlug: string) {
  const target = await findUserByIdOrSlug(targetIdOrSlug);
  if (!target) throw new AppError(404, "User not found", "NOT_FOUND");
  await User.updateOne({ _id: userId }, { $pull: { blockedUsers: target._id } });
  return { blocked: false, userId: target._id.toString() };
}
