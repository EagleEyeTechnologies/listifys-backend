import { DeleteObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { env } from "../../config/env.js";
import { absolutizeMediaUrl } from "../../utils/mediaUrl.js";

export function s3Configured() {
  return Boolean(env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY && env.AWS_S3_BUCKET_NAME);
}

export function s3Client() {
  return new S3Client({
    region: env.AWS_REGION,
    credentials: {
      accessKeyId: env.AWS_ACCESS_KEY_ID!,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY!,
    },
  });
}

/** S3 key for a URL inside our own bucket; anything else is refused. */
export function ownBucketKey(raw: string): string | null {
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

/** Resolve a stored listing photo/video value to an S3 key we own. */
export function mediaKeyFromStoredValue(raw: string): string | null {
  const value = raw.trim();
  if (!value || value.startsWith("blob:") || value.startsWith("data:")) return null;
  const fromUrl = ownBucketKey(absolutizeMediaUrl(value)) || ownBucketKey(value);
  if (fromUrl) return fromUrl;
  const key = value.replace(/^\/+/, "").split(/[?#]/)[0] || "";
  if (!key || key.includes("..") || key.includes("://")) return null;
  if (!/^(listings|profiles|chats)\//.test(key)) return null;
  return key;
}

export async function deleteS3Key(key: string): Promise<void> {
  if (!s3Configured() || !key || key.includes("..")) return;
  await s3Client().send(
    new DeleteObjectCommand({
      Bucket: env.AWS_S3_BUCKET_NAME,
      Key: key,
    }),
  );
}
