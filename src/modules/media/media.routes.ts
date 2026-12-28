import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import express, { Router } from "express";
import { z } from "zod";
import { randomUUID } from "crypto";
import { env } from "../../config/env.js";
import { asyncHandler } from "../../utils/asyncHandler.js";
import { requireAuth } from "../../middleware/auth.js";
import { AppError } from "../../utils/AppError.js";
import { s3Configured } from "./s3.js";
import { absolutizeMediaUrl, mediaBaseUrl } from "../../utils/mediaUrl.js";

export const mediaRouter = Router();
export const legacyImagesRouter = Router();

/** Old backend served photos at /api/images/:key — redirect to public S3. */
legacyImagesRouter.use((req, res) => {
  const key = String(req.path || "").replace(/^\/+/, "");
  const dest = absolutizeMediaUrl(key);
  const bucket = mediaBaseUrl();
  // Only ever redirect into our own bucket, never to a caller-chosen host.
  if (!key || !bucket || !dest.startsWith(`${bucket}/`) || key.includes("..")) {
    res.status(404).json({
      success: false,
      error: { code: "NOT_FOUND", message: "Image not found" },
    });
    return;
  }
  res.redirect(302, dest);
});

/** Uploads we serve back to browsers. SVG/HTML are excluded — they can carry scripts. */
const ALLOWED_UPLOAD_TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/avif": "avif",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "application/pdf": "pdf",
};
const EXT_CONTENT_TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  heic: "image/heic",
  heif: "image/heif",
  avif: "image/avif",
  mp4: "video/mp4",
  mov: "video/quicktime",
  pdf: "application/pdf",
};

/** Canonical content type; `application/octet-stream` is resolved from the file extension. */
function resolveUploadType(rawType: string, rawExt?: string): string | null {
  const type = rawType.split(";")[0]!.trim().toLowerCase();
  if (ALLOWED_UPLOAD_TYPES[type]) return type === "image/jpg" ? "image/jpeg" : type;
  if (type === "application/octet-stream" || !type) {
    const ext = String(rawExt || "")
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "");
    return EXT_CONTENT_TYPES[ext] || null;
  }
  return null;
}

export { s3Configured };

function s3Client() {
  return new S3Client({
    region: env.AWS_REGION,
    credentials: {
      accessKeyId: env.AWS_ACCESS_KEY_ID!,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY!,
    },
  });
}

function publicUrlForKey(key: string) {
  const base = mediaBaseUrl();
  if (base) return `${base}/${key}`;
  return `https://${env.AWS_S3_BUCKET_NAME}.s3.${env.AWS_REGION}.amazonaws.com/${key}`;
}

function extFor(contentType: string) {
  return ALLOWED_UPLOAD_TYPES[contentType] || "jpg";
}

/** S3 key for a URL inside our own bucket; anything else is refused. */
function ownBucketKey(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const bases = [
    env.AWS_CLOUDFRONT_URL,
    env.AWS_S3_BUCKET_URL,
    `https://${env.AWS_S3_BUCKET_NAME}.s3.${env.AWS_REGION}.amazonaws.com`,
    `https://${env.AWS_S3_BUCKET_NAME}.s3.amazonaws.com`,
  ].filter((base): base is string => Boolean(base));
  for (const base of bases) {
    let root: URL;
    try {
      root = new URL(base);
    } catch {
      continue;
    }
    const prefix = `${root.pathname.replace(/\/$/, "")}/`;
    if (url.host !== root.host || !url.pathname.startsWith(prefix)) continue;
    let key: string;
    try {
      key = decodeURIComponent(url.pathname.slice(prefix.length));
    } catch {
      return null;
    }
    if (!key || key.includes("..")) return null;
    return key;
  }
  return null;
}

const imageProxySchema = z.object({ url: z.string().min(8).max(2000) });

/**
 * Same-origin copy of one of our own listing photos. Browsers can't read S3 pixels into a
 * canvas without bucket CORS, and the crop editor needs them.
 */
mediaRouter.get(
  "/image",
  requireAuth,
  asyncHandler(async (req, res) => {
    const parsed = imageProxySchema.safeParse(req.query);
    if (!parsed.success) {
      throw new AppError(400, "Invalid image URL", "VALIDATION_ERROR");
    }
    if (!s3Configured()) {
      throw new AppError(503, "Media is not configured (S3)", "S3_NOT_CONFIGURED");
    }
    const key = ownBucketKey(absolutizeMediaUrl(parsed.data.url));
    if (!key) throw new AppError(400, "Only Listifys photos can be loaded", "VALIDATION_ERROR");

    const object = await s3Client()
      .send(new GetObjectCommand({ Bucket: env.AWS_S3_BUCKET_NAME, Key: key }))
      .catch(() => null);
    const contentType = String(object?.ContentType || "");
    if (!object?.Body || !contentType.startsWith("image/")) {
      throw new AppError(404, "Image not found", "NOT_FOUND");
    }
    if (Number(object.ContentLength || 0) > 12 * 1024 * 1024) {
      throw new AppError(413, "Image too large", "PAYLOAD_TOO_LARGE");
    }
    const bytes = await object.Body.transformToByteArray();
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "private, max-age=300");
    res.send(Buffer.from(bytes));
  }),
);

/**
 * Server-side upload — avoids browser CORS failures on direct S3 PUT.
 * Body: raw image bytes. Query: folder, ext. Header: Content-Type.
 */
mediaRouter.post(
  "/upload",
  requireAuth,
  express.raw({
    type: "*/*",
    limit: "25mb",
  }),
  asyncHandler(async (req, res) => {
    const contentType = resolveUploadType(
      String(req.headers["content-type"] || "image/jpeg"),
      typeof req.query.ext === "string" ? req.query.ext : undefined,
    );
    if (!contentType) {
      throw new AppError(400, "Content-Type must be an image, video, or PDF", "VALIDATION_ERROR");
    }
    const isVideo = contentType.startsWith("video/");

    const folderRaw = String(req.query.folder || "listings");
    const folder =
      folderRaw === "profiles" ? "profiles" : folderRaw === "chats" ? "chats" : "listings";
    const ext = extFor(contentType);
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.from([]);
    if (!body.length) {
      throw new AppError(400, "Empty upload body", "VALIDATION_ERROR");
    }
    const maxBytes = isVideo ? 20 * 1000 * 1000 : 12 * 1024 * 1024;
    if (body.length > maxBytes) {
      throw new AppError(
        413,
        isVideo ? "Video must be 20 MB or smaller" : "File too large (max 12MB)",
        "PAYLOAD_TOO_LARGE",
      );
    }

    const key = `${folder}/${req.userId}/${randomUUID()}.${ext}`;

    if (!s3Configured()) {
      if (env.NODE_ENV === "production") {
        throw new AppError(503, "Media uploads are not configured (S3)", "S3_NOT_CONFIGURED");
      }
      const mockUrl = `https://example-bucket.s3.amazonaws.com/${key}`;
      return res.json({
        success: true,
        data: { publicUrl: mockUrl, key, mock: true },
      });
    }

    await s3Client().send(
      new PutObjectCommand({
        Bucket: env.AWS_S3_BUCKET_NAME,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );

    const publicUrl = publicUrlForKey(key);
    res.json({
      success: true,
      data: { publicUrl, key, mock: false },
    });
  }),
);
