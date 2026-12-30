import { z } from "zod";
import { Listing } from "../listings/listing.model.js";
import { deleteS3Key, mediaKeyFromStoredValue } from "../media/s3.js";
import { logger } from "../../utils/logger.js";
import { PostDraft } from "./postDraft.model.js";

export const MAX_POST_DRAFTS = 20;

export const draftClientIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[\w-]+$/);

export const savePostDraftSchema = z.object({
  source: z.enum(["web", "mobile"]),
  step: z.number().int().min(0).max(20).optional().default(0),
  form: z
    .record(z.string(), z.unknown())
    .refine(
      (form) => Buffer.byteLength(JSON.stringify(form), "utf8") <= 64_000,
      "Draft is too large",
    )
    .refine((form) => !JSON.stringify(form).includes('"$'), "Draft contains an invalid field"),
  savedAt: z.string().datetime().optional(),
});

type DraftDoc = InstanceType<typeof PostDraft>;

function serialize(doc: DraftDoc) {
  return {
    id: doc.clientId,
    source: doc.source,
    step: doc.step ?? 0,
    form: (doc.form ?? {}) as Record<string, unknown>,
    savedAt: (doc.savedAt ?? doc.updatedAt ?? new Date()).toISOString(),
  };
}

export async function listPostDrafts(userId: string) {
  const docs = await PostDraft.find({ user: userId }).sort({ savedAt: -1 }).limit(MAX_POST_DRAFTS);
  return docs.map(serialize);
}

export async function savePostDraft(
  userId: string,
  clientId: string,
  input: z.infer<typeof savePostDraftSchema>,
) {
  // A device clock far in the future must not make this draft impossible to overwrite.
  const now = Date.now();
  const savedAt = new Date(Math.min(input.savedAt ? Date.parse(input.savedAt) : now, now + 60_000));
  const existing = await PostDraft.findOne({ user: userId, clientId });
  // A slow request from another device must not overwrite a newer save.
  if (existing?.savedAt && existing.savedAt.getTime() > savedAt.getTime()) {
    return serialize(existing);
  }
  const doc = await PostDraft.findOneAndUpdate(
    { user: userId, clientId },
    { $set: { source: input.source, step: input.step, form: input.form, savedAt } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  if (!doc) throw new Error("Could not save draft");
  if (existing?.form) {
    await deleteDroppedDraftMedia(userId, existing.form, doc.form, clientId);
  }

  const stale = await PostDraft.find({ user: userId })
    .sort({ savedAt: -1 })
    .skip(MAX_POST_DRAFTS)
    .select("_id clientId form");
  if (stale.length) {
    await PostDraft.deleteMany({ _id: { $in: stale.map((d) => d._id) } });
    for (const draft of stale) {
      await deleteUnusedDraftMedia(userId, draft.form, draft.clientId);
    }
  }

  return serialize(doc);
}

export async function deletePostDraft(userId: string, clientId: string) {
  const draft = await PostDraft.findOne({ user: userId, clientId });
  await PostDraft.deleteOne({ user: userId, clientId });
  if (draft) await deleteUnusedDraftMedia(userId, draft.form, clientId);
}

function collectDraftMediaValues(value: unknown, out: string[]) {
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectDraftMediaValues(item, out);
    return;
  }
  if (value && typeof value === "object") {
    for (const item of Object.values(value as Record<string, unknown>)) {
      collectDraftMediaValues(item, out);
    }
  }
}

function ownedListingMediaKeys(userId: string, values: string[]): string[] {
  const prefix = `listings/${userId}/`;
  const keys = new Set<string>();
  for (const value of values) {
    const key = mediaKeyFromStoredValue(value);
    if (key?.startsWith(prefix)) keys.add(key);
  }
  return [...keys];
}

async function referencedMediaKeys(userId: string, exceptClientId?: string): Promise<Set<string>> {
  const [listings, drafts] = await Promise.all([
    Listing.find({ seller: userId }).select("images video extras").lean(),
    PostDraft.find({
      user: userId,
      ...(exceptClientId ? { clientId: { $ne: exceptClientId } } : {}),
    })
      .select("form")
      .lean(),
  ]);
  const values: string[] = [];
  for (const listing of listings) {
    collectDraftMediaValues(listing.images, values);
    collectDraftMediaValues(listing.video, values);
    collectDraftMediaValues(listing.extras, values);
  }
  for (const draft of drafts) collectDraftMediaValues(draft.form, values);
  return new Set(ownedListingMediaKeys(userId, values));
}

/** Remove draft photos/videos that no listing or remaining draft still uses. */
async function deleteUnusedDraftMedia(userId: string, form: unknown, clientId: string) {
  const values: string[] = [];
  collectDraftMediaValues(form, values);
  await deleteUnusedKeys(userId, ownedListingMediaKeys(userId, values), clientId);
}

async function deleteDroppedDraftMedia(
  userId: string,
  previousForm: unknown,
  nextForm: unknown,
  clientId: string,
) {
  const previous: string[] = [];
  const next: string[] = [];
  collectDraftMediaValues(previousForm, previous);
  collectDraftMediaValues(nextForm, next);
  const keptNow = new Set(ownedListingMediaKeys(userId, next));
  const dropped = ownedListingMediaKeys(userId, previous).filter((key) => !keptNow.has(key));
  await deleteUnusedKeys(userId, dropped, clientId);
}

async function deleteUnusedKeys(userId: string, keys: string[], exceptClientId?: string) {
  if (!keys.length) return;
  const kept = await referencedMediaKeys(userId, exceptClientId);
  for (const key of keys) {
    if (kept.has(key)) continue;
    try {
      await deleteS3Key(key);
    } catch (err) {
      logger.warn("Could not delete unused draft media", {
        key,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
