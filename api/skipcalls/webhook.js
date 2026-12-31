import { verifySkipCallsRequest, normalizeSkipCallsEvent } from '../../src/skipcalls.js';
import { classifyMaintenanceRequest } from '../../src/triage.js';
import { auditEvent } from '../../src/audit.js';
import { recordInbound } from '../../src/intake.js';
import { normalizePhoneNumber } from '../../src/twilio.js';

// SkipCalls AI receptionist webhook receiver.
//
// SkipCalls (dashboard webhook) POSTs nested JSON after an answered incoming
// call (INCOMING_CALL_COMPLETED), an inbound text (SMS_RECEIVED), or a booking
// (APPOINTMENT_BOOKED). Each verified event is turned into the same
// { From, To, CallSid/MessageSid } shape the Twilio handlers use and passed to
// recordInbound, so a SkipCalls call becomes a Property HQ maintenance request
// (tenant match, job number, maintenance/manager alerts) exactly like a
// Twilio call or text.
//
// Verification (SKIPCALLS_WEBHOOK_SECRET):
//   - X-Webhook-Signature or X-SkipCalls-Signature: hex HMAC-SHA256 of the raw body
//   - or X-SkipCalls-Secret / Authorization: Bearer <secret> (custom header)
// Without the secret the endpoint refuses to run (503).
//
// Vercel may pre-parse a JSON body into an object. The HMAC is computed over
// the exact bytes when they are available; for a pre-parsed body it is
// computed over JSON.stringify(body), which matches SkipCalls' compact JSON.

export const config = { api: { bodyParser: false } };

const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;

async function readRawStream(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_WEBHOOK_BODY_BYTES) {
      const error = new Error('payload_too_large');
      error.code = 'PAYLOAD_TOO_LARGE';
      throw error;
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

async function readBody(req) {
  const b = req.body;
  if (Buffer.isBuffer(b)) return { raw: b, payload: undefined };
  if (typeof b === 'string') return { raw: Buffer.from(b, 'utf8'), payload: undefined };
  if (b && typeof b === 'object') return { raw: Buffer.from(JSON.stringify(b), 'utf8'), payload: b, reserialized: true };
  return { raw: await readRawStream(req), payload: undefined };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'method_not_allowed' });
  }

  const secret = String(process.env.SKIPCALLS_WEBHOOK_SECRET ?? '').trim();
  if (!secret) {
    console.error('SKIPCALLS_WEBHOOK_SECRET is not configured');
    return res.status(503).json({ error: 'webhook_not_configured' });
  }

  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    if (error.code === 'PAYLOAD_TOO_LARGE') return res.status(413).json({ error: 'payload_too_large' });
    throw error;
  }
  if (body.raw.length > MAX_WEBHOOK_BODY_BYTES) return res.status(413).json({ error: 'payload_too_large' });

  const check = verifySkipCallsRequest({ rawBody: body.raw, headers: req.headers, secret });
  if (!check.verified) {
    auditEvent({ event: 'skipcalls.webhook', channel: 'unknown', conversationId: null, severity: null, category: null, verified: false });
    return res.status(401).json({ error: 'invalid_signature' });
  }

  let payload = body.payload;
  if (payload === undefined) {
    try {
      payload = JSON.parse(body.raw.toString('utf8'));
    } catch {
      return res.status(400).json({ error: 'invalid_json' });
    }
  }
  if (!payload || typeof payload !== 'object') return res.status(400).json({ error: 'invalid_json' });

  const item = normalizeSkipCallsEvent(payload);

  const onlyAgent = String(process.env.SKIPCALLS_AGENT_ID ?? '').trim();
  if (onlyAgent && item.agentId && item.agentId !== onlyAgent) {
    return res.status(200).json({ received: true, filed: false, event: item.event, reason: 'other_receptionist' });
  }

  if (item.action !== 'intake') {
    auditEvent({ event: `skipcalls.${item.event ?? 'unknown'}`, channel: 'unknown', conversationId: item.sid ?? null, severity: null, category: null, verified: true });
    return res.status(200).json({ received: true, filed: false, event: item.event, reason: item.reason });
  }

  const triage = classifyMaintenanceRequest(item.message);
  auditEvent({
    event: `skipcalls.${item.event}`,
    channel: item.channel,
    conversationId: item.sid,
    severity: triage.severity,
    category: triage.category,
    verified: true
  });

  // recordInbound finds the Property HQ account through the triage_settings
  // row for the number that was called. The SkipCalls number is not that row
  // unless it was added there, so SKIPCALLS_TRIAGE_NUMBER can name the
  // existing Property HQ triage number to file SkipCalls calls under.
  const triageNumber =
    normalizePhoneNumber(process.env.SKIPCALLS_TRIAGE_NUMBER) ??
    item.to ??
    normalizePhoneNumber(process.env.TWILIO_NUMBER);

  const params = {
    From: item.from,
    To: triageNumber ?? '',
    ...(item.channel === 'voice' ? { CallSid: item.sid } : { MessageSid: item.sid })
  };

  let intake = null;
  let intakeError = null;
  try {
    intake = await recordInbound({ params, message: item.message, triage, channel: item.channel });
  } catch (error) {
    intakeError = error.message;
    console.error(JSON.stringify({ type: 'intake_error', source: 'skipcalls', error: error.message }));
  }

  const duplicate = intake?.duplicate === true;
  const filed = Boolean(intake && !duplicate);

  return res.status(200).json({
    received: true,
    event: item.event,
    filed,
    duplicate,
    propertyHqConfigured: intake !== null || duplicate,
    jobNumber: intake?.jobNumber ?? null,
    isNewRequest: intake?.isNewRequest ?? null,
    tenantMatched: intake?.tenantMatched ?? null,
    severity: triage.severity,
    category: triage.category,
    verification: check.method,
    ...(intakeError ? { intakeError: 'intake_failed' } : {})
  });
}
