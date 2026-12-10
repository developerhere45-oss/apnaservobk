# Support automation setup

Implemented: OpenAI replies, support/contact automation, workload-based employee assignment, employee inbox, automatic app/push reply notifications, Meta WhatsApp webhooks and text replies, human takeover, delivery history and retry of confirmed failures. Existing booking notifications and scheduled campaigns retain their existing services.

## Setup

Deploy backend and admin changes together. Configure backend `OPENAI_API_KEY` and `OPENAI_MODEL` (a Responses API compatible model available to your account). Configure `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_GRAPH_VERSION` (a supported vNN.N version for your Meta app). Secrets never belong in frontend variables.

Configure Meta's HTTPS callback as `https://YOUR-BACKEND/api/webhooks/whatsapp`, enter the verify token, and subscribe to messages. The receiver validates raw-body HMAC SHA-256 and receiving phone-number ID.

Open Admin > AI Assistant. Add verified support knowledge, select language and employee capacity, enable workflows and save as super admin. Automation defaults off. Employees must be active, have handleChats permission and belong to support, operations or general.

## App/contact contract

Existing POST `/api/users/support-tickets/sync` accepts `serverBot: true`. Replies appear asynchronously in the existing ticket conversation and notifications. Clients must poll their ticket endpoint or respond to support notifications. Clients with serverBot false retain their client-side bot. Released clients that do not opt in need a mobile update; mobile repositories are not modified here.

Authenticated POST `/api/users/contact` accepts the same message/clientMessageId/ticketId fields and forces customer identity, contact category and server bot mode. It uses the app support conversation, not email/SMS. Website forms must call it with a Firebase token.

WhatsApp conversations remain separate from app accounts. A supplied phone number never grants booking/account access. Only verified knowledge and the current customer message go to OpenAI; provider response storage is disabled. The model cannot change bookings, payments or refunds.

## Operations

The worker polls every 15 seconds, processes up to 30 active tickets updated within seven days, and uses one-minute ticket leases. Eligible unassigned tickets are allocated by open workload with a per-employee cap. Admins see all conversations; employees see only their assignments in Support Inbox. Sensitive requests, provider failures or missing AI credentials request human review and raise priority. Staff replies pause AI; Resume AI releases takeover.

Outbox keys and deterministic app notification IDs prevent duplicate database entries. External push/network delivery cannot provide exactly-once guarantees. Failed jobs can be retried in admin. Interrupted or ambiguous sends become uncertain and require provider verification before any operational resend.

WhatsApp free text is sent only within 24 hours of the latest inbound message. Outside this window sends are marked failed; wait for a new inbound message before retrying. Outbound template campaigns outside the window are not implemented. Meta delivery receipts appear in the log.

Automatic support notifications use factual templates. The draft tool prepares optional campaign text; existing notification scheduling handles campaigns.

## Tests and rollout

Run `node --test scripts/ai-draft.test.js scripts/support-automation.test.js` for isolated MongoDB tests with mocked providers. Run `npm run check` for backend syntax. Frontend: `npx prisma generate`, `npx tsc --noEmit`, targeted ESLint and `npm run build`.

After adding keys, verify a real Meta test recipient, app support message, employee takeover and push notification before rollout. Mocks do not validate credentials, billing, Meta subscriptions or physical-device delivery.
