# visibility-marketing

**Growth orchestration, policy enforcement, and agentic growth API** for the Visibility platform.

This is the **Manifesting layer** in the Four-M model: it orchestrates subject journeys, executes multi-channel growth actions, enforces suppression and send policies, and exposes the agentic API that the `growth-agent` worker calls to drive agent-led product adoption.

## Architecture

```
growth-agent (Matrikz)
        │  agentic API (/api/agentic/*)
        ▼
visibility-marketing  ←── Analytics (upstream signals)
        │
        ├── Policy engine (suppression, frequency, risk-gating)
        ├── Multi-channel execution (email + Skrip SMS/push/WhatsApp)
        ├── Attribution & outcome loop (D1 agent_action_outcomes)
        └── Cron pipeline (due emails, reputation, outbox, identity reconciliation)
        │
        ▼
Skrip (message-manufacturer-platform)  — Manufacturing / delivery
```

## Route Lanes

Access is enforced by `src/lib/route-lanes.ts` across six lanes:

| Lane      | Auth               | Namespace                  |
|-----------|--------------------|----------------------------|
| admin     | `ADMIN_TOKEN`      | `/api/admin/*`             |
| user      | signed user header | `/api/user/*`              |
| system    | `SYSTEM_TOKEN`     | `/api/system/*`            |
| webhook   | HMAC signature     | `/webhooks/*`              |
| agentic   | `AGENT_TOKEN` + scopes | `/api/agentic/*`       |
| brand     | that brand's own key   | `/api/brands/:slug/events` |

## Brands

A brand is something this worker promotes by email. Visibility is one; others are added through the admin API, with no code change or release. A brand is not a catalogue item: prices and stock belong to uni-cloud's product truth engine.

| Each brand has its own | All brands share |
|---|---|
| sender, reply-to, links and sign-off | the do-not-email list: one unsubscribe covers every brand |
| emails, which can be edited, and series | the brake that stops cold emails when bounces or complaints rise |
| contacts and where they stand | the minimum gap between cold emails to one company |
| event key | the unsubscribe page |

A brand's daily cold-email limit is its own if it sends from its own domain. Affiliates, revenue figures and analytics reports are for Visibility only.

**The page for this is `/admin/brands`** on the worker's address. Sign in with `ADMIN_TOKEN`. It shows whether a brand's emails are working, adds and edits brands, writes emails with a live preview and a test send, and switches series and brands on and off. The page holds no data itself; the key you type is kept in that browser tab only and checked on every request. It is the same key as every other admin endpoint, so share it with care. It also opens through visibility-analytics' `scripts/admin-browser-proxy.mjs`, next to the Marketing Command Center, at `/marketing/admin/brands`; the proxy adds the key, so there is no sign-in.

The same steps through the API (`Authorization: Bearer <ADMIN_TOKEN>`):

1. Verify the sender's domain with the email provider (Brevo).
2. `POST /api/admin/brands` with `slug`, `name`, `senderName`, `senderEmail`, `homeUrl`, and optionally `replyTo`, `appUrl`, `pricingUrl`, `signOff`.
3. `PUT /api/admin/brands/:slug/emails/:key` with `subject` and `html` for each email. `.../preview` shows it and `.../test` sends it to one address.
4. `POST /api/admin/brands/:slug/sequences` with `name`, `event` and `steps: [{ emailKey, delayDays }]`, then `PUT .../sequences/:id` with `{ "active": true }`. `DELETE` removes one that is off and has never been used.
5. `POST /api/admin/brands/:slug/event-key`, and give the key to the brand's app (see `IO_CONTRACTS.md`).
6. `PUT /api/admin/brands/:slug` with `{ "status": "active" }`. This is refused, with a list of what is missing, until the brand can send. `"paused"` stops all its emails.

Emails can use `{{firstName}}` or any other field from the event, `{{firstName|there}}` for text to use when there is no value, and `{{brandName}}`, `{{signOff}}`, `{{homeUrl}}`, `{{appUrl}}`, `{{pricingUrl}}`, `{{email}}`. An email with a gap is cancelled, not sent. An unsubscribe footer is added unless the email has its own `{{unsubscribe}}`.

**Results** (`GET /api/admin/brands/:slug/results?days=90`) counts people emailed, what happened to each email, and who signed up or bought afterwards, including others at a company that was emailed. A click on Unsubscribe is not counted as a click. An email counts as arrived or refused only when Brevo has said so; one with no report is left out of percentages, not counted as unopened. Brevo's webhook records this as it happens. For older emails, "Load past results" on the page reads Brevo's own log through `POST /api/admin/emails/history` (send back the `cursor` until it is `null`; repeating it is safe, and it sends nothing and changes no contacts). Replies are counted only if Brevo is set up to receive them. For brands other than Visibility it also lists who replied, clicked or opened, so that someone can write to them.

**Invitations** (`shop.listing_published`) go to people who asked for nothing, so they are sent with more care than other emails. They leave between 10:00 and 18:00 India time, spread over the day, up to the brand's daily limit (50 if it has none), and to one address at a company every three days. Addresses known to exist go first, and one in five goes to an address nobody has confirmed. When more than 5% bounce within seven days, only the confirmed ones still go.

An address is confirmed by asking its own mail server. The worker cannot do that, so run `scripts/verify-addresses.mjs` on a network that allows outgoing mail (many home connections do not; a phone's hotspot has worked), and then `scripts/glitr-push-contacts.mjs`, which reads what it found. Before any cold email or invitation the worker itself checks for misspelt addresses and domains that take no mail.

**An email that cannot be sent waits.** A fault on our side is tried again within minutes, and for most of a day. When Brevo takes none of a brand's mail (the key is wrong or missing, the credits are used up, the account is suspended), nothing is marked as failed: the queue stays as it is, Results says what is wrong, and one run every half hour tries again. When Brevo breaks down halfway the email may have left, so it waits an hour for a report and is then tried once more. Only an address that Brevo itself refuses fails at once.

**The do-not-email list** is on the same page. People who unsubscribe, report spam or whose mail server refuses us are added by themselves, and so are addresses that can never be right. Adding someone by hand also cancels what is waiting for them. Only what we added ourselves can be taken off again.

The Copilot in visibility-analytics hears of new results as they happen. "Copy past results to the Copilot", at the end of the Visibility brand's Results, gives it the earlier ones through `POST /api/admin/emails/history/copy` (the same `cursor` rule; repeating it is safe, and it sends nothing and changes no contacts). Release visibility-analytics first: an older version refuses them.

Apply migrations `0024_brands.sql`, `0025_email_outcomes.sql`, `0026_unsubscribe_clicks.sql` and `0027_clodo_subjects.sql` before deploying the code that needs them. 0025 also corrects emails marked "failed" between May and December 2026 that had in fact been sent, and 0026 stops earlier clicks on Unsubscribe from counting as interest. Before going back to code older than that, pause every other brand: the older code would send their emails under Visibility's name.

## Agentic API (`/api/agentic/*`)

All endpoints require `Authorization: Bearer <AGENT_TOKEN>` and appropriate scope.

| Method | Path                              | Scope(s)                          |
|--------|-----------------------------------|-----------------------------------|
| GET    | `/api/agentic/growth-signals`     | `signals:read`                    |
| GET    | `/api/agentic/subjects/:id/context` | `subjects:read`                 |
| POST   | `/api/agentic/actions/propose`    | `actions:propose`                 |
| POST   | `/api/agentic/actions/dry-run`    | `actions:dry_run`                 |
| POST   | `/api/agentic/actions/execute`    | `actions:execute_low_risk` / `actions:execute_high_risk` |
| GET    | `/api/agentic/actions/:id`        | `actions:read`                    |
| GET    | `/api/agentic/actions/:id/audit`  | `actions:read`                    |
| GET    | `/api/agentic/actions/:id/trace`  | `actions:read`                    |

## Cron Pipeline (`*/5 * * * *`)

Each tick (unconditionally, via `ctx.waitUntil`):

1. `processDueEmails` — flush warm + campaign queues
2. `captureReputationSnapshot` — email domain health into KV
3. `dispatchOutboxBatch` — fan-out pending Skrip channel messages
4. `reconcilePendingIdentities` — resolve unresolved subject tokens
5. `markStaleAgentActions` → re-evaluate low-risk stuck actions
6. `attributeAgentActionOutcomes` — write conversion/engagement into `agent_action_outcomes`
7. KV cron snapshot — `cron:snapshot:latest` + dated key (always runs, independent of #6)

## Service Bindings

| Binding         | Target worker                     | Required |
|-----------------|-----------------------------------|----------|
| `DB`            | D1 database                       | always   |
| `KV_MARKETING`  | KV namespace                      | always   |
| `ANALYTICS`     | `visibility-analytics`            | always   |
| `AI_ENGINE`     | `growth-agent`                    | optional |
| `SKRIP_SERVICE` | `message-manufacturer-platform`   | optional |

## Required Secrets (Production)

Core auth: `ADMIN_TOKEN`, `ADMIN_TOKEN_ROLLOVER`, `SYSTEM_TOKEN`, `SYSTEM_TOKEN_ROLLOVER`,
`AGENT_TOKEN`, `AGENT_TOKEN_ROLLOVER`, `WEBHOOK_TOKEN`, `WEBHOOK_TOKEN_ROLLOVER`,
`AFFILIATE_AUTH_SECRET`, `WEBHOOK_SIGNING_SECRET`, `EMAIL_API_KEY`

AI Engine: `INTERNAL_SECRET`, `INTERNAL_SECRET_ROLLOVER`

Skrip: `SKRIP_SERVICE_TOKEN`, `SKRIP_WEBHOOK_SIGNING_SECRET`
(optional overrides: `SKRIP_BASE_URL`, `SKRIP_SIGNING_SECRET`)

See `docs/setup/SECRETS_RUNBOOK.md` for provisioning commands.

## Running Locally

```bash
pnpm install
pnpm dev          # starts wrangler dev
pnpm typecheck    # TypeScript validation
pnpm test         # vitest unit suite
```

## Deployment

```bash
pnpm deploy --env staging
pnpm deploy --env production
```

Or use the activation checklist script to verify secrets and migrations first:

```bash
node scripts/activate.mjs
```
