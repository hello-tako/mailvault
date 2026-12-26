import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { ZodError, z } from "zod";
import { ErrorCodes, type ErrorCode } from "@mailvault/shared";
import { log, redactPrivateMailPathForLog, safeErrorMessage } from "./logging";

/** Application error carrying an HTTP status + stable machine code (section 47). */
export class AppError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: ErrorCode | string,
    message: string,
    readonly details?: unknown,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export const badRequest = (msg: string, details?: unknown) =>
  new AppError(400, ErrorCodes.Validation, msg, details);
export const unauthorized = (msg = "Authentication required") =>
  new AppError(401, ErrorCodes.Unauthorized, msg);
export const forbidden = (msg = "Not permitted", details?: unknown) =>
  new AppError(403, ErrorCodes.Forbidden, msg, details);
export const notFound = (msg = "Not found") => new AppError(404, ErrorCodes.NotFound, msg);
export const conflict = (msg: string, details?: unknown) =>
  new AppError(409, ErrorCodes.Conflict, msg, details);
export const rateLimited = (msg = "Too many requests", retryAfterSeconds?: number) =>
  new AppError(429, ErrorCodes.RateLimited, msg, undefined, retryAfterSeconds);
export const badOrigin = (msg = "Cross-origin request rejected") =>
  new AppError(403, ErrorCodes.BadOrigin, msg);
export const upstream = (msg: string, details?: unknown) =>
  new AppError(502, ErrorCodes.UpstreamCloudflare, msg, details);

/**
 * Central Hono error handler. In production we never expose raw exception text or
 * stack traces; only AppError messages (which we author) are surfaced.
 */
export function handleError(err: Error, c: Context): Response {
  if (err instanceof AppError) {
    if (err.retryAfterSeconds && err.retryAfterSeconds > 0) {
      c.header("Retry-After", String(Math.ceil(err.retryAfterSeconds)));
    }
    return c.json({ error: { code: err.code, message: err.message, details: err.details } }, err.status);
  }
  if (err instanceof ZodError) {
    return c.json(
      {
        error: {
          code: ErrorCodes.Validation,
          message: "Validation failed",
          details: z.flattenError(err).fieldErrors,
        },
      },
      400,
    );
  }
  const isProd = (c.env?.ENVIRONMENT ?? "production").toLowerCase() !== "development";
  const message = isProd ? "Internal server error" : err.message || "Internal server error";
  const requestId = typeof c.get === "function" ? (c.get("requestId") as string | undefined) : undefined;
  if (requestId) c.header("X-Request-Id", requestId);
  if (isProd) {
    // The response stays generic; the reason goes to the server log. Without this the only
    // record of a production 500 was its status code, which is how a D1 "DB overloaded"
    // rejection stayed invisible while every screen reported an internal error.
    log.error("unhandled_error", {
      requestId,
      path: redactPrivateMailPathForLog(c.req.path),
      method: c.req.method,
      errorName: err.name,
      errorMessage: safeErrorMessage(err),
      causeMessage: err.cause instanceof Error ? safeErrorMessage(err.cause) : undefined,
    });
  } else {
    // Surface the real error to local developers via console, not the response body.
    console.error("unhandled", err);
  }
  return c.json({ error: { code: ErrorCodes.Internal, message } }, 500);
}
