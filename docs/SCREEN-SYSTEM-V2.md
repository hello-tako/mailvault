# MailVault — Screen System v2

## Product frame

**Quiet Vault / Editorial Inbox**. MailVault should feel like a calm private room for domains the customer owns, not a security control panel. Every screen uses the Vault Atelier v2 tokens and keeps one clear next action.

## Screen map

| Surface | Primary job | Layout |
| --- | --- | --- |
| Landing | Explain private mail and prove the product | Editorial hero + interactive inbox preview |
| Pricing | Make the plan decision legible | Four cards, comparison matrix, FAQ |
| Sign in / Register | Start with low-friction identity | Centered auth portal, 44px controls |
| Invite accept | Confirm workspace context | Invite card + single primary action |
| Onboarding: Connect | Connect the first domain | Stepper, DNS checklist, copy actions |
| Onboarding: Preflight | Verify MX/SPF/DKIM/DMARC | Live scorecard, retry and help |
| Onboarding: Alias | Choose the first mailbox | Alias preview, domain badge, validation |
| Onboarding: Ready | Enter the inbox with confidence | Completion summary + Open inbox |
| Inbox | Triage mail quickly | Desktop rail/list/reader; mobile list/detail |
| Message detail | Read, verify, act | Sender trust row, OTP extraction, reply actions |
| Compose | Send from the right domain | Alias picker, recipient chips, draft state |
| Search | Find a message without losing context | Search field, filters, result list |
| Domains | Operate owned domains | Domain cards, status, DNS drawer |
| Access | Manage sessions and passkeys | Session table, revoke, passkey setup |
| Notifications | Control signal volume | Grouped toggles with examples |
| Appearance | Choose paper/graphite and density | Preview first, then controls |
| Data & export | Preserve ownership | Export, retention, deletion with confirmation |
| Console overview | See system health at a glance | Calm metrics, recent activity, next action |
| Admin / audit | Review organization events | Filterable timeline, immutable event detail |
| Error / empty / offline | Explain state and recovery | One sentence, one recovery action |

## Responsive contract

- **Desktop (>=1024px):** rail + list + reader for inbox; persistent section navigation in settings.
- **Tablet (640–1023px):** collapsible rail; list and reader remain separable.
- **Mobile (<640px):** one-hand list, bottom navigation, 44px targets, compose FAB, detail as a pushed route.
- Never hide the current domain, unread count, or recovery action at a breakpoint.
- Preserve focus after drawers close and announce async DNS/status changes.

## Motion contract

- 120ms for hover/focus.
- 200ms for rows, drawers, and panel transitions.
- 360ms for landing reveal only.
- Respect prefers-reduced-motion: reduce; no essential information depends on motion.
