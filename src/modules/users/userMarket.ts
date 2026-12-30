import type mongoose from "mongoose";
import { Address } from "./address.model.js";
import { User } from "./user.model.js";
import { Listing } from "../listings/listing.model.js";
import { resolveUserMarket } from "../../utils/market.js";
import type { CountryCode } from "../../types/domain.js";
import { logger } from "../../utils/logger.js";

function addressCoords(
  address?: {
    coordinates?: { coordinates?: number[] | null } | null;
  } | null,
) {
  const point = address?.coordinates?.coordinates;
  if (!point || point.length < 2) return null;
  return { lng: point[0], lat: point[1] };
}

export async function inferStoredUserMarket(user: {
  _id: mongoose.Types.ObjectId | string;
  countryCode?: string | null;
  location?: string | null;
  phoneCode?: string | null;
}): Promise<CountryCode> {
  const uid = user._id;
  const [address, listings] = await Promise.all([
    Address.findOne({ user: uid }).sort({ isDefault: -1, updatedAt: -1 }).lean(),
    Listing.find({ seller: uid, status: { $ne: "removed" } })
      .select("city location coordinates")
      .limit(20)
      .lean(),
  ]);

  return resolveUserMarket({
    countryCode: user.countryCode,
    location: user.location,
    phoneCode: user.phoneCode,
    addressText: [address?.formattedAddress, address?.city, address?.state]
      .filter(Boolean)
      .join(" "),
    addressCoords: addressCoords(address),
    listingTexts: listings.map((row) => [row.city, row.location].filter(Boolean).join(" ")),
    listingCoords: listings.map((row) => row.coordinates?.coordinates),
  });
}

/** Keep the stored account market aligned with the person's real place. */
export async function syncUserMarket(userId: string): Promise<CountryCode | null> {
  const user = await User.findById(userId);
  if (!user) return null;
  const market = await inferStoredUserMarket(user);
  if (user.countryCode !== market) {
    user.countryCode = market;
    await user.save();
  }
  return market;
}

export async function reconcileAllUserMarkets() {
  const users = await User.find({}).select("countryCode location phoneCode");
  let updated = 0;
  for (const user of users) {
    const market = await inferStoredUserMarket(user);
    if (user.countryCode !== market) {
      user.countryCode = market;
      await user.save();
      updated += 1;
    }
  }
  if (updated) {
    logger.info("Reconciled user markets from saved places", { updated, total: users.length });
  }
  return { updated, total: users.length };
}
