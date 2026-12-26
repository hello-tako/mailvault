# Private Mail v1 — mobile handoff

This is the API-only handoff for the mobile Agent. It describes the isolated hardening branch at `/workspace/mailvault-upgrade-20261224`; the mobile clone, branch, and PR #47 remain untouched. The contract is not deployed yet.

## Contract and environment

- OpenAPI: [`openapi-v1.yaml`](./openapi-v1.yaml)
- Base origin: the workspace's owner-controlled BYOC Worker origin; never the public code-portal host.
- API prefix: `/api/private-mail/v1`
- Authentication: existing Cloudflare Access identity or native SaaS session. For SaaS sessions, the active account must resolve to an owner/admin workspace membership. No temporary-mail bearer token exists.
- `POST` and `DELETE` require same-origin request validation and the existing `x-mailvault` custom header. Use the platform's existing authenticated API client; do not store credentials in a URL.
- `/api/*` responses are `private, no-store`; clients should still avoid persisting the address or message bodies to analytics, crash reports, logs, notification previews, or durable local caches.

## Endpoint flow

1. `POST /inboxes` with JSON `{ "zoneId": "<workspace-owned ready zone>" }` and a unique `Idempotency-Key` of 16–128 characters. The key is workspace-scoped. Reusing the same key returns the original inbox; after that inbox expires, use a new key to create another.
2. Use `inbox.id` for metadata and message routes. `inbox.expiresAt` is the server deadline; `ttlSeconds` is always 600. Expiration is fixed from creation and does not slide on refresh or read.
3. `GET /inboxes/{id}/messages?limit=50` returns message summaries and an optional opaque `nextCursor`. Pass the cursor unchanged to the next request.
4. `GET /inboxes/{id}/messages/{messageId}` returns parsed plain-text content only.
5. `DELETE /inboxes/{id}` revokes reads immediately and enqueues physical purge. The response's `purge.state` is an asynchronous status, not proof that the content has already been physically removed.

## Client expiry rules

- Treat `expiresAt` as authoritative and stop reading/polling at or after it. Do not extend it client-side, even if a response was just received.
- On HTTP `410` with `PRIVATE_MAIL_EXPIRED`, clear any in-memory message body, close the message view and stop retries. The server also checks expiry on ingress, queue commit, list and detail reads.
- A mailbox detail read can still return metadata such as `state` and `messageCount` after expiry; it does not return message content. Do not interpret metadata as continued access.
- V1 has no WebSocket, push, attachment download, raw EML, HTML message view, outbound send, public anonymous inbox, or URL-based capability. Do not add client fallbacks for these features.
- Keep user-visible wording precise: message access ends at 10 minutes; server-side physical purge runs asynchronously and is tracked separately.

## Fixed server limits

- Three active inboxes per workspace; 20 messages per inbox; inbound quota defaults to 20 messages per inbox lifetime; create quota defaults to 10 per workspace per hour.
- Parsed body is capped at 100,000 characters; attachments are rejected; inbound email size follows the Worker message-size setting (default 20 MiB).
- Feature access is default-closed and limited to exact workspace IDs in the server canary allowlist. No public or production access is enabled by this handoff.

## Integration boundary

The mobile Agent may implement against this OpenAPI contract in its own clone/branch after coordination, but API integration must not assume this branch is deployed. First validate authenticated create/list/read/delete and 600-second cutoff on the private staging canary. Keep the mobile work separate until its owner separately approves integration and release sequencing.
