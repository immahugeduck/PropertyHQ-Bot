import crypto from 'node:crypto';
import { normalizePhoneNumber } from './twilio.js';

/**
 * SkipCalls AI receptionist -> Property HQ maintenance intake.
 *
 * SkipCalls dashboard webhooks POST nested JSON. When the webhook has a
 * signing secret, SkipCalls adds an HMAC-SHA256 (hex) signature of the raw
 * body. The developer docs name the header X-Webhook-Signature; the Make.com
 * page names it X-SkipCalls-Signature. Both are accepted, plus an optional
 * "sha256=" prefix. SkipCalls can also send custom headers, so a shared-secret
 * header (X-SkipCalls-Secret or Authorization: Bearer) is accepted as a
 * fallback for webhooks that have no signing secret.
 */

export const SKIPCALLS_HANDLED_EVENTS = Object.freeze([
  'INCOMING_CALL_COMPLETED',
  'SMS_RECEIVED',
  'APPOINTMENT_BOOKED'
]);

const MAX_MESSAGE_CHARS = 4000;

function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ''), 'utf8');
  const right = Buffer.from(String(b ?? ''), 'utf8');
  if (!left.length || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

export function skipCallsSignature(rawBody, secret) {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

export function verifySkipCallsSignature(rawBody, signature, secret) {
  if (!secret || !rawBody || !signature) return false;
  const given = String(signature).trim().replace(/^sha256=/i, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(given)) return false;
  const expected = skipCallsSignature(rawBody, secret);
  return crypto.timingSafeEqual(Buffer.from(given, 'hex'), Buffer.from(expected, 'hex'));
}

function header(headers, name) {
  const value = headers?.[name];
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Returns { verified, method } where method is 'signature', 'shared_secret',
 * or null. A present but invalid signature always fails, even if a shared
 * secret header is also present.
 */
export function verifySkipCallsRequest({ rawBody, headers = {}, secret }) {
  if (!secret) return { verified: false, method: null };
  const signature = header(headers, 'x-webhook-signature') ?? header(headers, 'x-skipcalls-signature');
  if (signature) {
    const ok = verifySkipCallsSignature(rawBody, signature, secret);
    return { verified: ok, method: ok ? 'signature' : null };
  }
  const shared = header(headers, 'x-skipcalls-secret');
  if (shared && safeEqual(shared, secret)) return { verified: true, method: 'shared_secret' };
  const auth = String(header(headers, 'authorization') ?? '');
  const bearer = auth.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  if (bearer && safeEqual(bearer, secret)) return { verified: true, method: 'shared_secret' };
  return { verified: false, method: null };
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function clip(value) {
  const v = String(value ?? '').trim();
  return v.length > MAX_MESSAGE_CHARS ? v.slice(0, MAX_MESSAGE_CHARS) : v;
}

function contactName(contact, fallback) {
  const name = [text(contact?.firstName), text(contact?.lastName)].filter(Boolean).join(' ');
  return name || text(fallback) || null;
}

function collectedDetails(results) {
  if (!Array.isArray(results)) return [];
  return results
    .map((r) => {
      const value = r?.value && typeof r.value === 'object' ? r.value.value : r?.value;
      if (value === undefined || value === null || value === '') return null;
      const label = text(r.description) || text(r.field);
      const rendered = typeof value === 'string' ? value.trim() : JSON.stringify(value);
      return label ? `${label}: ${rendered}` : rendered;
    })
    .filter(Boolean);
}

function formatWhen(iso, timezone) {
  const date = new Date(iso);
  if (!iso || Number.isNaN(date.getTime())) return text(iso) || null;
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: timezone || 'America/Indiana/Indianapolis',
      weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

/**
 * Map a SkipCalls dashboard webhook payload to one maintenance intake item.
 *
 * Returns { event, action, reason, channel, from, to, sid, message, ... }.
 * action is 'intake' when the event should be filed, otherwise 'ignore'.
 */
export function normalizeSkipCallsEvent(payload) {
  const event = text(payload?.event).toUpperCase();
  const base = { event: event || null, action: 'ignore', reason: null, agentId: payload?.agent?.id ?? null };

  if (payload?.test === true) return { ...base, reason: 'test_delivery' };

  if (event === 'INCOMING_CALL_COMPLETED') {
    const call = payload.incomingCall ?? {};
    const turns = Array.isArray(payload.transcript) ? payload.transcript : [];
    const callerWords = turns
      .filter((t) => t && t.from === 'user' && text(t.text))
      .map((t) => text(t.text));
    const summary = text(payload.summary?.full) || text(payload.summary?.short);
    const details = collectedDetails(payload.dataCollectionResults);
    const from = normalizePhoneNumber(payload.phoneNumber?.fromNumber) ?? normalizePhoneNumber(payload.contact?.phoneNumber);

    if (call.abandoned === true && callerWords.length === 0) {
      return { ...base, reason: 'abandoned_call', callId: call.id ?? null };
    }

    const parts = [];
    if (callerWords.length) parts.push(callerWords.join(' '));
    if (summary && summary !== callerWords.join(' ')) parts.push(`Call summary: ${summary}`);
    if (!callerWords.length && !summary && text(call.title)) parts.push(text(call.title));
    if (details.length) parts.push(`Details collected: ${details.join('; ')}`);
    const message = clip(parts.join('\n'));

    return {
      ...base,
      action: message && from ? 'intake' : 'ignore',
      reason: !from ? 'missing_caller_number' : !message ? 'no_call_content' : null,
      channel: 'voice',
      from,
      to: normalizePhoneNumber(payload.phoneNumber?.toNumber),
      sid: call.id ? `skipcalls-call-${call.id}` : null,
      callId: call.id ?? null,
      callerName: contactName(payload.contact, call.callerName),
      callUrl: text(call.url) || null,
      message
    };
  }

  if (event === 'SMS_RECEIVED') {
    const sms = payload.smsMessage ?? {};
    const from = normalizePhoneNumber(payload.phoneNumber?.fromNumber) ?? normalizePhoneNumber(payload.contact?.phoneNumber);
    const message = clip(sms.content);
    const inbound = !sms.direction || String(sms.direction).toUpperCase() === 'INBOUND';
    return {
      ...base,
      action: inbound && message && from ? 'intake' : 'ignore',
      reason: !inbound ? 'outbound_text' : !from ? 'missing_sender_number' : !message ? 'empty_text' : null,
      channel: 'sms',
      from,
      to: normalizePhoneNumber(payload.phoneNumber?.toNumber),
      sid: sms.id ? `skipcalls-sms-${sms.id}` : null,
      callerName: contactName(payload.contact),
      message
    };
  }

  if (event === 'APPOINTMENT_BOOKED') {
    const appt = payload.appointment ?? {};
    const source = payload.sourceCall ?? {};
    const from = normalizePhoneNumber(appt.guestPhone) ?? normalizePhoneNumber(source.phoneNumber) ?? normalizePhoneNumber(payload.contact?.phoneNumber);
    const when = formatWhen(appt.startTime, appt.timezone);
    const parts = [`Appointment booked through SkipCalls${when ? ` for ${when}` : ''}.`];
    if (text(appt.title)) parts.push(text(appt.title));
    if (text(appt.description)) parts.push(text(appt.description));
    if (text(source.summary)) parts.push(`Call summary: ${text(source.summary)}`);
    return {
      ...base,
      action: from ? 'intake' : 'ignore',
      reason: from ? null : 'missing_guest_number',
      channel: 'voice',
      from,
      to: null,
      sid: appt.id ? `skipcalls-appointment-${appt.id}` : null,
      callId: source.id ?? null,
      callerName: contactName(payload.contact, appt.guestName || source.callerName),
      appointmentStart: text(appt.startTime) || null,
      message: clip(parts.join('\n'))
    };
  }

  return { ...base, reason: event ? 'unhandled_event' : 'missing_event' };
}
