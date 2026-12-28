import type { Env } from "../env";

/**
 * One websocket hub per owner.
 *
 * Its whole job is to say "something new happened" to the tabs that are already open, so
 * that the browser can go and ask through the normal authenticated API. Nothing about the
 * message itself crosses this socket — no sender, no subject, no code — which is the same
 * boundary the push notifications honour.
 *
 * The instance id is derived from the owner's email, so two identities on the same team
 * never share a hub even though the payload is only a nudge.
 */
export class MailboxHub implements DurableObject {
  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Env,
  ) {
    if (
      typeof WebSocketRequestResponsePair !== "undefined" &&
      typeof this.state.setWebSocketAutoResponse === "function"
    ) {
      this.state.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'),
      );
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/connect") {
      // `Object.values` on a WebSocketPair is typed as possibly-empty by the Workers
      // types; the runtime always hands back the client/server pair.
      const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
      // Accepted here rather than by the caller: the socket's lifetime belongs to this
      // isolate, and `getWebSockets()` is the authoritative list after a restart.
      this.state.acceptWebSocket(server);
      server.send(JSON.stringify({ type: "hello" }));
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === "/notify") {
      this.broadcast({ type: "new-mail" });
      return new Response("ok", { status: 200 });
    }

    // A send that failed to deliver is worth knowing about while there is still time to
    // try another way — same discipline as new-mail: a type, and nothing else.
    if (url.pathname === "/notify-send-failed") {
      this.broadcast({ type: "send-failed" });
      return new Response("ok", { status: 200 });
    }

    // Agent long-poll: hold the request until mail is committed (`/agent-notify`) or `ms`
    // passes. In memory only — the caller re-queries D1 either way, so losing a waiter to an
    // eviction costs latency, never a message.
    if (url.pathname === "/agent-wait") {
      const ms = Math.min(Math.max(Number(url.searchParams.get("ms")) || 0, 50), 30_000);
      const woke = await new Promise<boolean>((resolve) => {
        const entry = () => {
          clearTimeout(timer);
          resolve(true);
        };
        const timer = setTimeout(() => {
          this.agentWaiters.delete(entry);
          resolve(false);
        }, ms);
        this.agentWaiters.add(entry);
      });
      return Response.json({ woke });
    }

    if (url.pathname === "/agent-notify") {
      const waiters = [...this.agentWaiters];
      this.agentWaiters.clear();
      for (const wake of waiters) wake();
      return Response.json({ woke: waiters.length });
    }

    return new Response("not found", { status: 404 });
  }

  private readonly agentWaiters = new Set<() => void>();

  /** The client pings to keep proxies from idling the socket out; reply so it can tell a
   *  dead connection from a quiet one. Durable Objects Hibernation invokes `webSocketMessage`
   *  (capital S). */
  async webSocketMessage(connection: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return;
    const trimmed = message.trim();
    let isJsonPing = false;
    if (trimmed.startsWith("{")) {
      try {
        isJsonPing = (JSON.parse(trimmed) as { type?: unknown })?.type === "ping";
      } catch {
        isJsonPing = false;
      }
    }
    if (trimmed === "ping" || isJsonPing) {
      try {
        connection.send(isJsonPing ? '{"type":"pong"}' : "pong");
      } catch {
        // A socket that cannot be written to is on its way out anyway.
      }
    }
  }

  async websocketMessage(connection: WebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.webSocketMessage(connection, message);
  }

  webSocketClose(connection: WebSocket, code = 1000, reason = "", _wasClean = true): void {
    try {
      connection.close(code, reason);
    } catch {
      /* already closed */
    }
  }

  websocketClose(connection: WebSocket): void {
    this.webSocketClose(connection);
  }

  webSocketError(connection: WebSocket, _error: unknown): void {
    try {
      connection.close(1011, "websocket error");
    } catch {
      /* already closed */
    }
  }

  /**
   * Best-effort fan-out. A socket that throws on send is terminated rather than left to
   * fail on every future message, and one dead client must never stop the others.
   */
  private broadcast(payload: Record<string, unknown>): void {
    const body = JSON.stringify(payload);
    for (const socket of this.state.getWebSockets()) {
      try {
        socket.send(body);
      } catch {
        try {
          socket.close(1011, "send failed");
        } catch {
          /* already gone */
        }
      }
    }
  }
}

export function hubOwners(env: Env): string[] {
  return (env.ALLOWED_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Derive the Durable Object hub name for an authenticated actor so WebSocket upgrades and
 * broadcast nudges target the exact same instance whether ALLOWED_EMAILS is set or empty.
 */
export function hubNameForActor(env: Env, actorEmail?: string): string {
  const owners = hubOwners(env);
  if (owners.length === 0) return "team";
  const normalized = (actorEmail ?? "").trim().toLowerCase();
  return normalized || "team";
}

/**
 * Nudge every configured owner's open tabs that a send failed to deliver. Same shape and
 * same discipline as new-mail: a type on the socket, and nothing else — no address, no
 * subject, no message id (section 6.4).
 */
export async function notifySendFailed(env: Env): Promise<void> {
  const hub = env.MAILBOX_HUB;
  if (!hub) return;
  const owners = hubOwners(env);
  const targets = owners.length > 0 ? owners : ["team"];
  await Promise.allSettled(
    targets.map((owner) => {
      const stub = hub.get(hub.idFromName(owner));
      return stub.fetch(new Request("https://hub/notify-send-failed", { method: "POST" }));
    }),
  );
}

/**
 * Nudge every configured owner's open tabs. Called after a message is committed, never
 * before: a notification for mail that failed to store would be a lie the inbox then has
 * to take back.
 */
export async function notifyNewMail(env: Env): Promise<void> {
  const hub = env.MAILBOX_HUB;
  if (!hub) return;
  const owners = hubOwners(env);
  // With no allowlist the app is open to the whole Access team, which is one shared
  // mailbox and so one shared hub.
  const targets = owners.length > 0 ? owners : ["team"];
  await Promise.allSettled(
    targets.map((owner) => {
      const stub = hub.get(hub.idFromName(owner));
      return stub.fetch(new Request("https://hub/notify", { method: "POST" }));
    }),
  );
}
