# MailVault Brand Book V2 — Quiet Signal

Status: first implementation baseline  
Branch: `brand-redesign`

## Positioning

**MailVault is private mail for the domains you own.**

The product should feel calm, precise, discreet and owner-controlled. It is a private mailbox, not a cybersecurity dashboard and not an AI toy.

## Brand idea

**Quiet Vault / Editorial Inbox**

Marketing can use editorial composition, tactile paper and restrained motion. The authenticated product stays dense, readable and operational.

## Voice

Use:
- private
- clear
- owner-controlled
- persistent
- your domain
- keep control

Avoid:
- sovereign infrastructure
- military-grade
- hacker
- magic
- AI-first language where a user benefit is clearer

## Visual system

- Graphite / ink: `#090B0F`
- Dark surface: `#11151C`
- Paper: `#F6F3ED`
- Emerald signal: `#10B981`
- Light emerald: `#047857`
- Amber: warning and finance
- Blue: work and information
- Violet: focus and AI
- Rose: personal and danger

Emerald is the brand signal, not the universal status color.

## Typography

- Display: Plus Jakarta Sans Variable
- UI: Inter Variable
- OTP/code: JetBrains Mono Variable

## Logo direction

A folded envelope inside a calm architectural vault arch. Avoid padlock and shield clichés. The mark must remain recognizable at favicon size.

## Motion

Use a small, reusable set:
- 120ms focus and hover
- 200ms row and panel transitions
- 360ms landing reveals
- blur crossfade
- text reveal
- number ticker
- shimmer loader
- subtle grid drift

Every motion must honor `prefers-reduced-motion`.

## Surface rules

Landing:
- generous whitespace
- editorial asymmetry
- product UI as the hero
- restrained paper texture

Console:
- clear hierarchy
- minimal decoration
- one emerald primary action
- no heavy glassmorphism

Mobile:
- one-hand inbox
- 44px minimum targets
- bottom navigation
- floating compose action

## Acceptance criteria

- Dark and light themes remain WCAG AA.
- Brand names and copy stay in sync across EN and VI.
- Landing and app shell share the same token source.
- Motion is testable and removable.
- No API, storage or Cloudflare binding changes are required for the visual rebrand.
