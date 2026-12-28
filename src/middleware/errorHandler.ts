import type { NextFunction, Request, Response } from "express";
import { AppError } from "../utils/AppError.js";
import { logger } from "../utils/logger.js";
import { env } from "../config/env.js";

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  if (err instanceof AppError) {
    // Always surface delivery / auth failures in logs (otp.ts also logs provider bodies).
    if (
      err.statusCode >= 500 ||
      err.code === "OTP_DELIVERY_UNAVAILABLE" ||
      err.code === "INTERNAL_ERROR"
    ) {
      logger.error("Request failed", {
        code: err.code,
        message: err.message,
        statusCode: err.statusCode,
        details: err.details,
      });
    }
    return res.status(err.statusCode).json({
      success: false,
      error: {
        code: err.code,
        message: err.message,
        details: err.details,
      },
    });
  }

  const mongoErr = err as { name?: string; code?: number; path?: string; type?: string };
  if (mongoErr?.name === "CastError") {
    return res.status(400).json({
      success: false,
      error: { code: "VALIDATION_ERROR", message: `Invalid ${mongoErr.path || "id"}` },
    });
  }
  if (mongoErr?.name === "ValidationError") {
    return res.status(400).json({
      success: false,
      error: { code: "VALIDATION_ERROR", message: "Invalid data" },
    });
  }
  if (mongoErr?.code === 11000) {
    return res.status(409).json({
      success: false,
      error: { code: "CONFLICT", message: "This already exists" },
    });
  }
  if (mongoErr?.type === "entity.too.large") {
    return res.status(413).json({
      success: false,
      error: { code: "PAYLOAD_TOO_LARGE", message: "Request is too large" },
    });
  }
  if (mongoErr?.type === "entity.parse.failed") {
    return res.status(400).json({
      success: false,
      error: { code: "VALIDATION_ERROR", message: "Malformed JSON" },
    });
  }

  logger.error("Unhandled error", {
    err: err instanceof Error ? { message: err.message, stack: err.stack } : err,
  });

  const message =
    env.NODE_ENV === "production"
      ? "Internal server error"
      : err instanceof Error
        ? err.message
        : "Internal server error";

  return res.status(500).json({
    success: false,
    error: { code: "INTERNAL_ERROR", message },
  });
}
