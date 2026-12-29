import { createApp } from "./app.js";
import { env } from "./config/env.js";
import { connectMongo } from "./db/mongo.js";
import { connectRedis, redisBackend } from "./redis/client.js";
import { connectSearch, searchReady } from "./modules/search/search.service.js";
import { initSocket } from "./modules/chat/socket.js";
import { initFcm, fcmReady } from "./modules/notifications/fcm.service.js";
import { logger } from "./utils/logger.js";
import { dispatchDueNotificationCampaigns } from "./modules/admin/admin.platform.service.js";
import { purgeExpiredAccountDeletions } from "./modules/users/users.service.js";
import { reconcileAllUserMarkets } from "./modules/users/userMarket.js";
import { expireDuePremium } from "./modules/premium/premium.service.js";
import { expireDueCampaigns } from "./modules/boost/boost.service.js";
import mongoose from "mongoose";
import http from "http";

const timers: NodeJS.Timeout[] = [];

function startBackgroundJobs() {
  const every = (label: string, ms: number, job: () => Promise<unknown>) => {
    const tick = () => {
      void job().catch((err) => {
        logger.error(`Background job failed: ${label}`, {
          err: err instanceof Error ? err.message : String(err),
        });
      });
    };
    tick();
    timers.push(setInterval(tick, ms));
  };
  every("scheduled notifications", 60_000, dispatchDueNotificationCampaigns);
  every("account deletions", 60 * 60_000, () => purgeExpiredAccountDeletions(200));
  every("premium expiry", 10 * 60_000, expireDuePremium);
  every("boost expiry", 10 * 60_000, expireDueCampaigns);
}

process.on("unhandledRejection", (reason) => {
  logger.error("Unhandled promise rejection", {
    err: reason instanceof Error ? reason.message : String(reason),
  });
});

async function main() {
  await connectMongo();
  void reconcileAllUserMarkets().catch((err) => {
    logger.warn("User market reconcile failed", {
      err: err instanceof Error ? err.message : String(err),
    });
  });
  await connectRedis();
  await connectSearch();
  initFcm();
  startBackgroundJobs();

  const app = createApp();
  const server = http.createServer(app);
  initSocket(server);

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`${signal} received — shutting down`);
    timers.forEach((t) => clearInterval(t));
    setTimeout(() => process.exit(1), 10_000).unref();
    server.close(() => {
      void mongoose.disconnect().finally(() => process.exit(0));
    });
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  server.listen(env.PORT, "0.0.0.0", () => {
    logger.info(`listifys-api listening on :${env.PORT}`, {
      env: env.NODE_ENV,
      clientUrl: env.CLIENT_URL,
      socket: true,
      redis: redisBackend(),
      fcm: fcmReady(),
      s3: Boolean(env.AWS_S3_BUCKET_NAME && env.AWS_ACCESS_KEY_ID),
      meilisearch: searchReady(),
    });
  });
}

main().catch((err) => {
  logger.error("Failed to start API", {
    err: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
