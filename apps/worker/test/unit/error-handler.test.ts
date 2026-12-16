import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppError, handleError } from "../../src/lib/errors";

/**
 * A 500 must be diagnosable from the server log and say nothing to the client. Production
 * used to log neither: the only record of an exception was its status code, so a database
 * rejecting every request looked identical to a bug in the handler.
 */
function appThrowing(err: unknown): Hono {
  const app = new Hono();
  app.onError(handleError);
  app.get("/boom", () => {
    throw err;
  });
  return app;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("an unhandled error in production", () => {
  it("answers generically and logs the reason server-side", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await appThrowing(new Error("D1_ERROR: D1 DB is overloaded.")).fetch(
      new Request("http://vault.test/boom", { headers: { authorization: "Bearer super-secret-token" } }),
      { ENVIRONMENT: "production" },
    );

    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error).toEqual({ code: "INTERNAL_ERROR", message: "Internal server error" });
    expect(JSON.stringify(body)).not.toContain("overloaded");

    expect(spy).toHaveBeenCalledTimes(1);
    const line = String(spy.mock.calls[0]?.[0]);
    expect(line).not.toContain("super-secret-token");
    const logged = JSON.parse(line) as Record<string, unknown>;
    expect(logged).toMatchObject({
      level: "error",
      event: "unhandled_error",
      path: "/boom",
      method: "GET",
      errorName: "Error",
    });
    expect(String(logged.errorMessage)).toContain("D1 DB is overloaded");
  });

  it("logs the cause, which is where a D1 rejection hides its detail", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const err = new Error("query failed");
    err.cause = new Error("D1 DB is overloaded. Too many resources consumed within a 10 second window.");
    await appThrowing(err).fetch(new Request("http://vault.test/boom"), { ENVIRONMENT: "production" });

    const logged = JSON.parse(String(spy.mock.calls[0]?.[0])) as Record<string, unknown>;
    expect(String(logged.causeMessage)).toContain("Too many resources consumed");
  });
});

describe("an AppError", () => {
  it("keeps its own status and message, and is not an incident to log", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await appThrowing(new AppError(404, "NOT_FOUND", "Message not found")).fetch(
      new Request("http://vault.test/boom"),
      { ENVIRONMENT: "production" },
    );
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { message: string } }).error.message).toBe("Message not found");
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("an unhandled error in development", () => {
  it("still tells the developer what actually threw", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await appThrowing(new Error("the real reason")).fetch(
      new Request("http://vault.test/boom"),
      { ENVIRONMENT: "development" },
    );
    expect(((await res.json()) as { error: { message: string } }).error.message).toBe("the real reason");
  });
});