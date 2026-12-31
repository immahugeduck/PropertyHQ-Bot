# Agent HQ

For reusable project/thread context, see the [operating guide and response templates](docs/Property_HQ_Bot_Operating_Guide.md) or save the [plain-text copy](docs/Property_HQ_Bot_Operating_Guide.txt). It includes the tested workflow, message templates, reminder rules and the documented completion-policy difference.

Maintenance coordination agent for Property HQ and First Call Maintenance. **Twilio is the active phone integration.** The coordinator-enabled SMS path uses AI interpretation, controlled actions and persistent Supabase memory.

The agent entry point is `src/agent/runtime.js`. Its versioned instructions and strict model action contract live beside it in `src/agent/`. See [the current architecture](docs/ARCHITECTURE.md) and [conversation guide](docs/AGENT_HQ.md) for the active workflow. The provider and legacy fallback details below describe the original channel integrations.

Phase 1 establishes:
- Twilio SMS/MMS and Voice webhook endpoints (with an alternate AgentPhone endpoint)
- Twilio request-signature verification (`X-Twilio-Signature`)
- normalized inbound message parsing
- deterministic safety-first maintenance triage
- emergency escalation guidance
- structured audit logging
- health endpoint
- automated tests

## Architecture

Caller/Tenant -> Twilio number -> `/api/twilio/sms` or `/api/twilio/voice` -> signature verification -> triage engine -> TwiML response

The triage engine is intentionally deterministic. AI-assisted classification can be layered on later, but safety-critical categories are not delegated to an LLM alone.

- **SMS/MMS** replies immediately with a TwiML `<Message>` containing the triage guidance.
- **Voice** answers with a TwiML `<Gather input="speech">` prompt, then triages the transcribed request and speaks the guidance back with `<Say>`.

## Local setup

1. Install dependencies: `npm install`
2. Copy `.env.example` to `.env.local`
3. Set `TWILIO_AUTH_TOKEN` (from the Twilio Console) so inbound webhook signatures can be verified.
4. Run tests: `npm test`
5. Run locally: `npm run dev`

## Endpoints

- `POST /api/twilio/sms` - Twilio Messaging webhook ("A message comes in")
- `POST /api/twilio/voice` - Twilio Voice webhook ("A call comes in")
- `POST /api/agentphone/webhook` - alternate AgentPhone webhook receiver
- `POST /api/inkbox/imessage` - Inkbox iMessage webhook receiver (triage reply as JSON)
- `POST /api/skipcalls/webhook` - SkipCalls AI receptionist webhook receiver (calls, texts, bookings)
- `GET`/`POST /api/skipcalls/lookup` - optional read-only mid-call tenant/open-request lookup for a SkipCalls Agent Function
- `GET /api/health` - health/configuration check

## SkipCalls AI receptionist (test branch)

SkipCalls answers the phone with an AI receptionist and can POST a webhook after each call. `POST /api/skipcalls/webhook` turns those events into Property HQ maintenance requests through the same `recordInbound` intake the Twilio handlers use (tenant match by phone, job number, maintenance/manager alerts).

### Environment variables

| Name | Required | Purpose |
| --- | --- | --- |
| `SKIPCALLS_WEBHOOK_SECRET` | yes | Verifies each delivery. Use the webhook's signing secret, or a long random value sent by SkipCalls as the custom header `X-SkipCalls-Secret`. Missing -> `503`. |
| `SKIPCALLS_TRIAGE_NUMBER` | recommended | The Property HQ `triage_settings.twilio_number` to file SkipCalls calls under. Defaults to the SkipCalls number that was called, then `TWILIO_NUMBER`. If no `triage_settings` row matches, the event is acknowledged but not filed. |
| `SKIPCALLS_AGENT_ID` | no | Only accept events from this receptionist (`agent.id`). |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | yes, to file requests | Same Property HQ database as the Twilio intake. |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | only for alerts | Maintenance/manager alert texts are still sent through Twilio. Without them the request is still filed, and the alert is logged as not sent. |

### Verification

SkipCalls signs dashboard webhooks with an HMAC-SHA256 of the raw JSON body, hex encoded. The developer docs call the header `X-Webhook-Signature`; the Make.com page calls it `X-SkipCalls-Signature`. Both are accepted (with an optional `sha256=` prefix). If no signature header is present, the endpoint accepts `X-SkipCalls-Secret: <secret>` or `Authorization: Bearer <secret>`. A present but wrong signature is always rejected (`401`).

### Events and fields used

| Event | Filed as | Fields mapped |
| --- | --- | --- |
| `INCOMING_CALL_COMPLETED` | call (`channel`/`source` = `voice`) | caller `phoneNumber.fromNumber` (fallback `contact.phoneNumber`); called number `phoneNumber.toNumber`; id `incomingCall.id` (stored as `skipcalls-call-<id>` for duplicate detection); message = caller turns of `transcript[]` (`from` = `user`) + `summary.full` + `dataCollectionResults[]` (`description`/`field` and `value.value`). Calls with `incomingCall.abandoned` = true and no caller speech are ignored. |
| `SMS_RECEIVED` | text (`sms`) | `smsMessage.content`, `smsMessage.id`, `smsMessage.direction` (only `INBOUND`), `phoneNumber.fromNumber` / `toNumber`. |
| `APPOINTMENT_BOOKED` | call (`voice`), attaches to the tenant's open request from the last 24 h when there is one | `appointment.id`, `appointment.guestPhone` (fallbacks `sourceCall.phoneNumber`, `contact.phoneNumber`), `appointment.startTime` + `appointment.timezone`, `appointment.title`, `appointment.description`, `sourceCall.summary`. |

Other events are acknowledged with `200` and `filed: false`. If a delivery has `"test": true`, it is acknowledged and not filed.

Response: `{ received, event, filed, duplicate, jobNumber, isNewRequest, tenantMatched, severity, category, verification }`.

### SkipCalls setup (needs the account owner's approval)

1. Deploy this branch and set `SKIPCALLS_WEBHOOK_SECRET` (and `SKIPCALLS_TRIAGE_NUMBER`) on that deployment, then redeploy.
2. In SkipCalls, open Integrations -> Webhooks (https://app.skipcalls.com/integration?tab=webhooks) and add a webhook named e.g. "PropertyHQ-Bot (test)".
3. URL: `https://<branch-preview-or-deployment>/api/skipcalls/webhook`.
4. Events: `INCOMING_CALL_COMPLETED`, plus `SMS_RECEIVED` and `APPOINTMENT_BOOKED` if wanted. Limit it to receptionist Ash if offered.
5. Set a signing secret on the webhook (same value as `SKIPCALLS_WEBHOOK_SECRET`), or add custom header `X-SkipCalls-Secret`.
6. If the preview deployment is protected by Vercel Authentication, SkipCalls cannot reach it; use a protection-bypass or an unprotected deployment.

### Testing

1. `npm test` (includes `test/skipcalls.test.js`).
2. Locally, with the secret set:
   ```
   BODY='{"event":"INCOMING_CALL_COMPLETED","incomingCall":{"id":"local-test-1","abandoned":false},"phoneNumber":{"fromNumber":"+13175551234","toNumber":"+19064777234"},"transcript":[{"from":"user","text":"My kitchen sink is leaking"}],"summary":{"full":"Caller reported a leaking kitchen sink."}}'
   SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$SKIPCALLS_WEBHOOK_SECRET" | awk '{print $2}')
   curl -i -X POST http://localhost:3000/api/skipcalls/webhook -H 'Content-Type: application/json' -H "X-Webhook-Signature: $SIG" --data "$BODY"
   ```
   Expect `200` with `filed: true` when Supabase and the triage number are configured. Changing one character of `SIG` must return `401`.
3. Use SkipCalls' own webhook **Test** button, then place a real call to the SkipCalls number, describe a maintenance problem, and hang up. Check Property HQ for the new request and the response/logs for `filed: true`.

### Optional mid-call lookup

`GET /api/skipcalls/lookup?phone=+1...` or `POST` JSON `{ "phone": "+1..." }`, authenticated with `X-SkipCalls-Secret` or `Authorization: Bearer <SKIPCALLS_WEBHOOK_SECRET>`. Read-only: returns `{ known, tenantFirstName, property, openRequests[] }` for the tenant with that phone. It is not registered in SkipCalls. To use it, create a SkipCalls Agent Function (HTTP tool, PRO plan) that calls it with the caller's number.

## Twilio setup

In the [Twilio Console](https://console.twilio.com) → **Phone Numbers → Manage → Active numbers → your number**:

| Setting | Value |
| --- | --- |
| **Voice — A call comes in** | Webhook, `https://YOUR_DEPLOYMENT/api/twilio/voice`, HTTP POST |
| **Messaging — A message comes in** | Webhook, `https://YOUR_DEPLOYMENT/api/twilio/sms`, HTTP POST |

Then set `TWILIO_AUTH_TOKEN` in your Vercel project environment variables (Production) to your Twilio **Auth Token**. Redeploy so the variable takes effect.

Twilio signs each request with `X-Twilio-Signature` (HMAC-SHA1 over the exact request URL plus the sorted POST parameters). The endpoints reject any request whose signature does not match. If validation fails because the reconstructed URL does not match the host Twilio actually called (custom domain, redirect), set `TWILIO_WEBHOOK_BASE_URL` to the exact base URL Twilio uses (e.g. `https://your-app.vercel.app`).

### STOP / START / HELP keywords

Twilio replies to these keywords itself and still forwards them to `/api/twilio/sms`. The handler recognizes them (whole-message match, any case, or Twilio's `OptOutType` parameter), logs a `twilio.keyword` audit event, and returns an empty TwiML response, so the customer never gets a second reply and keywords never go through triage.

To make Twilio's replies match the A2P campaign registration, enable **Advanced Opt-Out** on the campaign's Messaging Service (Messaging → Services → your service → Opt-Out Management) and set:

| Type | Reply |
| --- | --- |
| Opt-in (START) | First Call Maintenance: You're enrolled in maintenance text alerts. Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to opt out. |
| Help (HELP) | First Call Maintenance: For help with a maintenance request, visit firstcallmaintenance.biz. For emergencies call 911. Msg & data rates may apply. Reply STOP to opt out. |
| Opt-out (STOP) | First Call Maintenance: You're unsubscribed and will receive no further texts. Reply START to resubscribe. |

## Property HQ connection (Supabase)

Set `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` and `TWILIO_ACCOUNT_SID` (use the Property HQ Supabase project) and the Twilio SMS/voice handlers also:

- look up the `triage_settings` row whose `twilio_number` is the number that was texted/called, which says which Property HQ account owns it and who gets alerts;
- log every inbound and outbound message to `sms_messages` (unique `twilio_sid`, so a Twilio retry is detected and ignored);
- match the sender to a tenant by `tenants.phone_e164` and file a `maintenance_requests` row (`source = 'sms'` or `'voice'`), then add "Your request number is #1042" to the reply;
- attach follow-up texts within 24 hours to the tenant's open request instead of opening a new one, raising its urgency if the follow-up is an emergency;
- text every new-request alert to `maintenance_phone`, and emergencies to `manager_phone` as well. Texts from numbers not on file are logged and alert maintenance on their first message of the day.

### Staff replies

Texts from `maintenance_phone` or `manager_phone` are treated as job updates, never as tenant requests:

| Text | Effect |
| --- | --- |
| `1003 tomorrow 2pm`, `1003 fri at 3`, `1003 10/20 8:15am` | Sets `scheduled_at`/`scheduled_date`, status `in_progress`; texts the tenant and the manager line |
| `be there at 12:30` (no job number) | Same, for the open job most recently alerted to that phone |
| `DONE` / `DONE #1003` | Exact uppercase command marks the focused or numbered request completed; texts the tenant and manager once |
| `done`, `DONE 1003`, `DONE` with extra words, or completion synonyms | Ignored; no repair changes, replies or alerts |
| anything else | Replies with a short how-to; nothing changes |

**Answering tenants.** Every alert and forwarded question records who sent it (`sms_messages.reply_to_number`). A longer free-text reply from a staff phone (more than six words, not starting with a job number) goes word for word to the sender of the most recent alert or question sent to that phone in the last 12 hours, as "Maintenance: ...". If that reply names a time, the job is scheduled and the manager line notified; the tenant just gets the tech's own words. Completion requires a separate exact `DONE` or `DONE #1003` command. `1003 <message>` sends a message to job #1003's tenant directly. Staff get a confirmation naming who it went to. `?` returns the how-to (`HELP` is answered by Twilio as an opt-out keyword, so it never reaches the agent). Never text `STOP` from a staff phone: Twilio would opt that phone out of every alert until it texts `START`.

**Shutoff questions.** Water replies tell tenants to shut off the main if they know where it is, and to text back and ask if they don't. A tenant asking where or how to shut the water off is forwarded to `maintenance_phone` (or the question rides on the alert if one is already going out), and the tenant is told maintenance will text back.

Times are read in `triage_settings.timezone`. A bare hour without am/pm is read as working hours (7-11 morning, 12-6 afternoon), and a time already past today with no day given means tomorrow.

All of this is best-effort: if Supabase or the Twilio REST API is down, the tenant still gets the deterministic triage reply. The schema lives in Property HQ (`supabase/migrations/20261014000000_maintenance_triage.sql`). `GET /api/health` reports `propertyHqConfigured`.

## Inkbox AI communications agent (email + iMessage)

This branch adds **Inkbox** as an AI communications channel, separate from the
Twilio phone integration. The agent runs as an Inkbox identity — agent handle
`tenant-coms-agent`, provider display name "Agent-Coms" (the application now signs replies as Agent HQ) — and is driven through the
Inkbox MCP tools rather than an inbound HTTP webhook.

Live channels on this identity (from `inkbox_channel_status_get`):

| Channel | Status |
| --- | --- |
| Email (`tenant-coms-agent@inkboxmail.com`) | active |
| iMessage (shared router) | enabled |
| SMS / voice calling | **not available** — needs a phone number assigned to the identity |

### How it works

Inkbox does not push signed webhooks into this app and does not wake the model
on its own. Instead, on each invocation the agent:

1. reads inbound email/iMessage with the Inkbox MCP read tools
   (`inkbox_conversations_list`, `inkbox_emails_list`, `inkbox_email_get`, …),
2. runs each message through the **same deterministic triage engine**
   (`src/triage.js`) the phone paths use — safety-critical categories are never
   delegated to an LLM alone,
3. formats a reply in First Call Maintenance's voice with `src/inkbox.js`, and
4. sends it back on the same channel (`inkbox_email_reply`,
   `inkbox_imessage_send`).

`src/inkbox.js` holds the pure, testable core of that loop
(`normalizeInboundMessage`, `formatEmailReply`, `formatChatReply`,
`triageInboundMessage`); `test/inkbox.test.js` covers it. Because Inkbox acts
only when invoked, continuous handling requires either a scheduled task/gateway
that runs the agent on a cadence, or the iMessage webhook below.

### iMessage connect flow

Tenants reach the agent over iMessage two ways:

- **Shared router** (from `inkbox_imessage_onboarding_get`): text
  `connect @tenant-coms-agent` to the triage number **+1 650-484-9720** — this
  is Inkbox's shared line for all agents — to link to this agent.
- **Direct line:** **+1 717-660-7624**, the tenant's dedicated line for this
  agent, confirmed by Inkbox's connect flow ("You're now connected to agent
  @tenant-coms-agent. Text them at +17176607624"). `inkbox_channel_status_get`
  still reports `dedicated_number: null` — that API field does not surface the
  dedicated line, but it is live.

### iMessage webhook (`POST /api/inkbox/imessage`)

When Inkbox is configured to POST inbound iMessages, `api/inkbox/imessage.js`
verifies the delivery, runs the shared triage engine, and returns the reply
text as JSON. It reuses `src/inkbox.js`, so quoted-reply stripping and the
photo-only prompt apply here too. `test/inkbox-webhook.test.js` covers it.

- Set `INKBOX_WEBHOOK_SECRET` so `X-Inkbox-Signature` is verified. The endpoint
  refuses to run without it unless `INKBOX_WEBHOOK_ALLOW_UNVERIFIED=true` is set
  explicitly (testing only).
- **Provisional:** the exact signature scheme, inbound field names, and how
  Inkbox consumes the response must be validated against one real delivery
  before production use (same caveat this repo already carries for AgentPhone).
  `verifyInkboxSignature` assumes `sha256=<hex HMAC of the raw body>`.

### Trust boundary

The MCP connection is the authenticated channel, so there is no per-message HMAC
to verify (that is what the Twilio/AgentPhone signature checks are for). Message
content is still untrusted sender-authored text; it is only ever run through the
deterministic regex triage engine and echoed into templated reply text, never
executed or used to build a request.

## Safety model

Phase 1 recognizes explicit emergency signals including suspected gas/CO, fire/smoke, electrical arcing/fire, major active flooding, sewage backup with exposure risk, and immediate life-safety hazards. Emergency responses tell the occupant to prioritize personal safety and appropriate emergency/utility services rather than waiting for maintenance.

This software assists maintenance intake; it is not a substitute for emergency services or qualified on-site diagnosis.

## Conversational maintenance coordinator (opt-in)

The SMS coordinator remembers verified contacts and pending name/address answers,
keeps separate jobs, and lets the tenant select from two or three staff-supplied
appointment windows. AI interprets intent; application and database code enforce
staff roles, ownership and appointment transitions. Emergency guidance bypasses AI.
Existing voice, Inkbox and AgentPhone behavior is preserved.

Implementation/design: `docs/superpowers/specs/2026-11-01-conversation-coordinator-design.md`.
The coordinator is **disabled by default**. Before a separately authorized pilot:

1. Review and apply PropertyHQ's `20261102000000_conversation_coordinator.sql`
   migration using the normal database release process. Do not enable the new
   handler against the old schema. The automated tests use a disposable PGlite
   database, never the configured Supabase project.
2. Verify `triage_settings.maintenance_phone` is the full number ending 9030,
   `manager_phone` ends 6088, and `timezone` is correct. Those are the only staff
   identities. New requests route to maintenance, emergencies/updates to manager;
   appointment choices notify both staff. Staff authority comes from verified
   Twilio sender identity, not AI output or message contents.
3. Set `COORDINATOR_MODEL` if changing the default and verify OpenAI API/model
   access. The environment needs HTTPS access to `api.openai.com`; do not assume
   key presence establishes API access. No live model calls happen in tests.
4. Set a strong `COORDINATOR_DELIVERY_SECRET` securely. Configure a trusted runner
   to POST `/api/coordinator/deliver` with `Authorization: Bearer <secret>` at a
   cadence suitable for timely alerts and drain until `processed` is zero. Each
   call claims at most two messages. This is mandatory: webhook responses enqueue
   staff/tenant notifications but do not send them inline. A scheduler has NOT
   been provisioned automatically. Emergency guidance is immediate; staff alerts
   depend on a functioning delivery runner. Do not enable without monitoring it.
5. After review, separately enable `COORDINATOR_ENABLED=true` and
   `COORDINATOR_OUTBOUND_ENABLED=true`. Enabling flags is NOT deployment or
   migration. Keep disabled for local simulation.

Example staff messages (include a job number when multiple requests exist):

- `What's scheduled today?` / `Update on job 1003?`
- `For 1003 offer Tuesday January 8 10–11am or Wednesday January 9 1–2pm`.
  Include a year or explicit date when ambiguity is possible. The bot asks for
  clarification instead of inventing a time. Staff reviews the interpreted dates and replies `CONFIRM OPTIONS` to publish them. Tenant replies `1` or `2`, reviews the exact date shown, then replies `CONFIRM` to book. Old or replaced proposals cannot silently book a different time.
- `1003 work started`, `1003 waiting on a part`, `DONE #1003`.
- Unknown contact approval: inspect the pending name/address against PropertyHQ,
  then `approve +1... tenant <PropertyHQ tenant UUID>`. A phone/name/address claim
  alone never discloses the existing tenant's records. To remove a mistaken link,
  `unlink +1...`. Unlinking preserves history but requires future verification.

The transaction records inbound text, prepared reply and controlled actions.
Prepared replies and provider-accepted messages are not proof of delivery.
Outbox states: queued → sending → sent/uncertain; revoked private destinations become cancelled. Timeouts and crashes after claim
require operator reconciliation against Twilio logs; do not automatically resend
`sending` or `uncertain` entries. There is no exactly-once guarantee at the carrier.
Keep provider errors and secrets out of tenant replies. Inspect failed workers and
queue age, especially for emergencies. Do not bulk-release an old queue after a
long outage without reviewing its messages and appointment relevance.

`npm test` includes conversation fixtures, cross-role denial, real migration tests,
idempotency, contact approval and scheduling. `npm run check` checks all JS modules.

AI chooses the conversational intent and one relevant missing-detail question. Record, schedule and delivery confirmations use application-controlled wording so model prose cannot claim an action that failed. Known contacts are not asked for their address.

### Conversation walkthrough refinements

Apply the additive `20261102010000_conversation_flow_refinements.sql` after the
coordinator migration before enabling the updated handler. It persists job-specific
availability, entry permission, main-door security and tenant-reported leak pattern.
An omitted fact keeps its earlier value; an explicit refusal replaces earlier
entry permission. Staff messages cannot grant entry permission for the tenant.

A washer leak only while running does not trigger the same question again. A
screen-door report can ask whether the main door still closes and locks, while
already referring the repair. A suspected disposal/drain leak goes toward inspection
and scheduling even if nobody is home to check it. The tenant may update the team
later; diagnosis is never a condition of arranging a visit. The manager receives
the conversation context. Maintenance receives one operational work order after
entry permission, followed by concise material changes when needed.

Staff can offer one specific visit or up to three options. Broad options retain
their label (such as “Wednesday anytime”) and require a specific tenant-selected
time inside the offered hours. Staff reviews parsed dates with CONFIRM OPTIONS;
tenant booking still requires CONFIRM of the displayed exact time. Exact visits
reserve one hour internally for conflict checking; this is not a promised repair
duration. Broad availability uses configured business hours, with morning ending
at noon. Missing or ambiguous hours/dates require clarification.

Staff notifications are queued atomically before the webhook acknowledgement;
actual carrier delivery happens later through the delivery worker. The bot does
not claim those messages have been delivered. Live model wording/interpretation
has not been tested against OpenAI; all automated examples use controlled fixtures.

## Agent HQ: conversation and schedule memory

Agent HQ is First Call Maintenance’s helpful, organized maintenance assistant.
See [the conversation guide](docs/AGENT_HQ.md) for tone, workflows, and examples.

Confirmed job appointments stay in Property HQ’s `maintenance_requests.scheduled_at`
and `scheduled_date`, so they survive restarts and can be recalled in a later text.
No new database schema is required. Staff can text `When is job 1003 scheduled?`
or `remind me about job 1003`. A matched tenant can text `When is my appointment?`
and receives their latest five open requests and saved appointment times.
Tenant recall is scoped to the matched tenant and owning account. Staff recall
uses an explicit job number or the previously alerted open job.

`1003 tomorrow 2pm` saves the appointment using the configured timezone and
notifies the tenant as before. Uncertain or negated updates, time ranges, and
invalid dates ask for a confirmed day/time instead of changing the appointment.
A greeting or acknowledgement on the Property HQ path does not open a repair.
Emergency classification still runs before tenant schedule recall.

Confirmed maintenance visits now receive one check-in at the scheduled time,
asking maintenance to reply when finished. The existing delivery runner generates
it on its next minute tick. Cancellation, rescheduling, completion and changed
entry permission are checked again before delivery; old visits are not replayed.
The clock does not mark work started or finished.
Inkbox replies use the Agent HQ name but do not have Property HQ schedule recall;
the existing Twilio SMS/voice intake provides that database integration.
The Inkbox provider identity and GitHub repository name are unchanged.

### Free delivery scheduling on Vercel Hobby

Use a free cron-job.org account to run the existing authenticated worker once a
minute; the bot itself stays on Vercel Hobby. Generate the scheduler API key under
Settings in https://console.cron-job.org and enter it securely as CRON_JOB_API_KEY
in the cloud environment. The cloud network policy must allow api.cron-job.org.

`NODE_USE_ENV_PROXY=1 node scripts/provision-delivery-job.mjs --dry-run` shows a
redacted plan. Without --dry-run, the helper creates or updates a **disabled** job.
It refuses duplicates and refuses to modify an already enabled worker. It uses
POST, every-minute scheduling, the existing delivery secret and scheduler failure
notifications. It does not change the bot's feature flags or enable delivery.
Never paste secrets into command arguments or source files.

Before enabling that job, deploy and verify the worker's production endpoint,
set the matching coordinator flags/secrets, verify an authenticated empty-queue
request and review the prepared pilot. Scheduler timing can drift and messages
can queue; this is not a guaranteed real-time emergency dispatch service. Existing
immediate emergency guidance remains independent of AI.

OpenAI key copy/paste whitespace is removed in memory before authentication. Keys
are never logged or rewritten. The interpreter allows up to six seconds for a
model response within the service's nine-second deadline; safety replies bypass AI.
Entry permission is derived from an explicit, unqualified tenant statement or a
clear answer to the permission question. Nobody being home is not a refusal, and
conditional/negated permission never grants entry while absent.

### Form intake and role-aware scheduling repair

Apply `20261107000000_workflow_repairs.sql` after the two coordinator migrations.
It bridges future `source=app` inserts to the same account-scoped notification
outbox, with one staff alert and a verified-tenant acknowledgement. SMS/voice
inserts are excluded to prevent duplicates. Updates do not replay initial alerts;
accounts without routing never fall back to another owner's staff. No historical
requests are backfilled. Bot questions and delivered outbound messages retain their
job association so a reply such as “Yes” applies to the right permission question.

Tenant status replies use plain language and never include staff notes or the
staff report layout. An unbooked request can ask maintenance for availability;
repeat scheduling pings are deduplicated per request/day and existing valid options
are shown instead of requesting new ones. Staff queries distinguish this week,
next week, confirmed visits, and requests still waiting for a time. Mock schedules
are labeled as unsaved examples, never presented as real bookings.

Both configured staff phones can add staff-only calendar entries. Example:
“Add supply pickup next Tuesday at 10 AM; no tenant message.” Missing task/time
is collected conversationally. Entries are stored separately from tenant requests,
are visible only to staff, and create no tenant notification. Conflict checks apply
to the relevant staff calendar and maintenance appointment windows. Calendar entries
are records, not automatic timed reminders.

## Permission-led scheduling

Calendar suggestions are private to staff until approved. New ordinary requests are saved and ask permission to enter while nobody is home before maintenance receives a work order. With permission, maintenance receives the compact request and three earliest recorded openings, then can select a visit. Unknown or refused permission stays with the manager for access coordination. A manager can explicitly arrange an attended visit; the tenant must agree to the exact time before maintenance is notified. Unknown or refused unattended permission never authorizes unattended booking. Emergency escalation remains immediate.

Unsent tenant details update the same queued request. Once delivered, only material changes produce concise maintenance updates; unchanged consent, status checks and manager comments do not repeat the work order. Manager comments keep their original author and wording in internal notes, and maintenance context excludes those raw notes. Access instructions from a previous repair cannot supply consent or pet instructions for a newly reported repair.

Suggestions use configured working days/hours, recorded visits, maintenance calendar blocks and portal bookings; staff can replace them. Proposed internal reservations are one hour, not a promised repair duration. A date-only portal booking occupies that day until a precise time is recorded. The bot searches the next fourteen days with at least one-hour lead time. Approval is bound to the exact displayed proposal and conflicts are rechecked atomically, including portal writes. Private suggestions cannot become tenant options merely by asking for alternatives.

Apply additive migration `20261112235510_maintenance_dispatch_gate.sql` after the previously released handoff, manager-review and context migrations before this bot version. Previously applied pilot migrations must not be blindly reapplied. The new migration does not replay messages, grant permission or book existing requests. See [dispatch verification](docs/MAINTENANCE_DISPATCH_RESULTS.md) for examples and release evidence.


## Scheduled maintenance check-ins

For internal request history, a shared waiting-on indicator and capped reminders,
apply `20261116233357_request_notes_followups.sql` in PropertyHQ before the UI
release. See [notes and follow-up behavior](docs/REQUEST_FOLLOWUP_RESULTS.md).
The existing minute runner handles stalled responses during working hours;
Settings controls the waiting interval and request details can pause reminders.

Apply `20261113032510_visit_status_checkins.sql` before this version. The existing
enabled minute delivery runner discovers confirmed visits as they begin and sends
one check-in asking maintenance to reply `DONE` or `DONE #<request number>` when finished.
The tenant receives a completion notice only after verified staff respond. A
progress update keeps the request open; explicit private notes remain internal.

Apply `20261113195720_tenant_closing_strict_done.sql` and then
`20261114001753_completion_notes.sql` for uppercase completion commands with repair
notes and warm tenant closings. For example, `Cleared the toilet with a drain tool. DONE`
or `DONE #1013 Replaced the valve.` records completion and retains the note.
Questions, quoted commands, negative or future completion, conflicting request
numbers and lowercase commands cannot complete a repair. A tenant's plain thank-you closes the exchange without
repeating an old appointment. Completion notices end with: "If anything else
comes up let us know, thank you. Have a good day!"

Check-ins are unique per account, request and exact visit time, independently of
phone routing. Sent, sending and uncertain attempts are consumed; a never-attempted
queued notice can be safely updated or rerouted. The worker rechecks appointment,
access, review scope and destination before sending. See
[check-in verification](docs/VISIT_CHECKIN_RESULTS.md) for tested examples.

The health endpoint reports `coordinatorEnabled`, `modelProvider`, `modelName` and
`modelKeyConfigured`, without returning credentials. The interpreter logs bounded
`agent_model_request` status events without message bodies or keys. Run
`node scripts/verify-model.mjs` in the intended deployment environment to make a
small real inference request through the same interpreter. It prints provider,
model and HTTP success only. A missing or rejected key fails this explicit probe.
