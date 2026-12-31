import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import webhook from '../api/skipcalls/webhook.js';
import lookup from '../api/skipcalls/lookup.js';
import { normalizeSkipCallsEvent, verifySkipCallsSignature } from '../src/skipcalls.js';

const SECRET = 'skipcalls-test-secret';
const TRIAGE = '+13175550000';

// Fixtures copied from the SkipCalls webhook sample payloads
// (listIntegrations event samples), with the receptionist renamed to Ash.
const callCompleted = () => ({
  incomingCall: {
    id: '770e8400-e29b-41d4-a716-446655440002',
    title: 'Leaking water heater',
    status: 'PROCESSED',
    createdAt: '2026-11-25T17:00:00.000Z',
    startedAt: '2026-11-25T17:00:00.000Z',
    finishedAt: '2026-11-25T17:04:00.000Z',
    duration: 3,
    callerName: 'Jane Doe',
    abandoned: false,
    answeredBy: 'Receptionist (Ash)',
    url: 'https://app.skipcalls.com/incoming-calls/770e8400-e29b-41d4-a716-446655440002'
  },
  contact: { id: 'cc0e8400-e29b-41d4-a716-446655440006', firstName: 'Jane', lastName: 'Doe', phoneNumber: '+13175551234', email: 'jane@example.com', lifecycleStage: 'lead' },
  businessContext: { recommendedNextAction: 'Call Jane back to schedule the repair' },
  agent: { id: '2abc1272-3a5d-4c3a-b25a-b7a337c347bc', name: 'Ash', description: 'Personal receptionist' },
  phoneNumber: { fromNumber: '+13175551234', toNumber: '+19064777234', country: 'US' },
  transcript: [
    { from: 'agent', text: 'Thanks for calling, this is Ash.' },
    { from: 'user', text: 'Hi, my water heater is leaking in unit 3.' }
  ],
  summary: { full: 'Jane called about a leaking water heater and asked for a visit this week.', short: null },
  recordingUrl: 'https://app.skipcalls.com/recordings/sample.mp3',
  dataCollectionResults: [
    { field: 'unit', description: 'Unit number', type: 'STRING', value: { value: '3' } }
  ],
  evaluationResults: [],
  event: 'INCOMING_CALL_COMPLETED',
  timestamp: '2026-12-31T18:43:37.732Z',
  webhookId: '220e8400-e29b-41d4-a716-446655440070'
});

const smsReceived = () => ({
  smsConversation: { id: 'aa0e8400-e29b-41d4-a716-446655440040', status: 'ACTIVE', messageCount: 3 },
  smsMessage: { id: 'bb0e8400-e29b-41d4-a716-446655440041', content: 'The kitchen sink is clogged', direction: 'INBOUND', status: 'DELIVERED', mediaAttachments: [] },
  agent: { id: '2abc1272-3a5d-4c3a-b25a-b7a337c347bc', name: 'Ash' },
  phoneNumber: { fromNumber: '+13175551234', toNumber: '+19064777234' },
  contact: { id: 'cc0e8400-e29b-41d4-a716-446655440006', firstName: 'Jane', lastName: 'Doe', phoneNumber: '+13175551234' },
  event: 'SMS_RECEIVED',
  timestamp: '2026-12-31T18:43:38.699Z',
  webhookId: '220e8400-e29b-41d4-a716-446655440070'
});

const appointmentBooked = () => ({
  appointment: {
    id: 'ff0e8400-e29b-41d4-a716-446655440060',
    title: 'Water heater repair - Jane Doe',
    description: 'Leaking water heater in the garage',
    startTime: '2026-11-29T17:00:00.000Z',
    endTime: '2026-11-29T18:00:00.000Z',
    durationMinutes: 60,
    timezone: 'America/Indiana/Indianapolis',
    guestName: 'Jane Doe',
    guestPhone: '+13175551234',
    sourceType: 'INBOUND_CALL'
  },
  sourceCall: { id: '770e8400-e29b-41d4-a716-446655440002', type: 'incoming', summary: 'Jane called about a leaking water heater.', phoneNumber: '+13175551234' },
  contact: { id: 'cc0e8400-e29b-41d4-a716-446655440006', firstName: 'Jane', lastName: 'Doe', phoneNumber: '+13175551234' },
  agent: { id: '2abc1272-3a5d-4c3a-b25a-b7a337c347bc', name: 'Ash' },
  event: 'APPOINTMENT_BOOKED',
  timestamp: '2026-12-31T18:43:39.615Z',
  webhookId: '220e8400-e29b-41d4-a716-446655440070'
});

function responseSpy() {
  return {
    statusCode: null,
    body: null,
    headers: {},
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    send(body) { this.body = body; return this; }
  };
}

function sign(raw, secret = SECRET) {
  return crypto.createHmac('sha256', secret).update(raw).digest('hex');
}

function request(payload, { headers = {}, signed = true, signatureHeader = 'x-webhook-signature', parsed = false } = {}) {
  const raw = Buffer.from(JSON.stringify(payload));
  const h = { 'content-type': 'application/json', ...headers };
  if (signed) h[signatureHeader] = sign(raw);
  return { method: 'POST', url: '/api/skipcalls/webhook', body: parsed ? JSON.parse(raw.toString()) : raw, headers: h };
}

const ENV_KEYS = ['SKIPCALLS_WEBHOOK_SECRET', 'SKIPCALLS_AGENT_ID', 'SKIPCALLS_TRIAGE_NUMBER', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'TWILIO_NUMBER', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN'];

async function withEnv(vars, fn) {
  const prev = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, vars);
  const prevFetch = globalThis.fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = prevFetch;
    for (const k of ENV_KEYS) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

// Minimal Property HQ REST stub: records writes so tests can assert what
// intake filed.
function stubPropertyHq({ tenant = true, duplicate = false } = {}) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: u, method, body });
    const reply = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
    if (u.includes('/triage_settings')) return reply(200, [{ user_id: 'user-1', twilio_number: TRIAGE, maintenance_phone: null, manager_phone: null }]);
    if (u.includes('/tenants?')) return reply(200, tenant ? [{ id: 'tenant-1', first_name: 'Jane', last_name: 'Doe', property_id: 'prop-1' }] : []);
    if (u.includes('/sms_messages') && method === 'POST') return duplicate ? reply(409, { message: 'duplicate' }) : reply(201, [{ id: 'msg-1' }]);
    if (u.includes('/maintenance_requests') && method === 'POST') return reply(201, [{ id: 'req-1', job_number: 1042, urgency: body.urgency }]);
    if (u.includes('/maintenance_requests')) return reply(200, []);
    if (u.includes('/properties')) return reply(200, [{ name: 'Oak', address: '12 Oak', city: 'Town' }]);
    return reply(200, []);
  };
  return calls;
}

const DB_ENV = { SKIPCALLS_WEBHOOK_SECRET: SECRET, SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'service-role-test', SKIPCALLS_TRIAGE_NUMBER: TRIAGE };

test('SkipCalls signature is hex HMAC-SHA256 of the raw body', () => {
  const raw = Buffer.from('{"event":"INCOMING_CALL_COMPLETED"}');
  assert.equal(verifySkipCallsSignature(raw, sign(raw), SECRET), true);
  assert.equal(verifySkipCallsSignature(raw, `sha256=${sign(raw)}`, SECRET), true);
  assert.equal(verifySkipCallsSignature(raw, sign(raw, 'other'), SECRET), false);
});

test('a correctly signed completed call is filed as a maintenance request', () =>
  withEnv(DB_ENV, async () => {
    const calls = stubPropertyHq();
    const res = responseSpy();
    await webhook(request(callCompleted()), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.received, true);
    assert.equal(res.body.filed, true);
    assert.equal(res.body.jobNumber, 1042);
    assert.equal(res.body.tenantMatched, true);
    assert.equal(res.body.verification, 'signature');

    const settings = calls.find((c) => c.url.includes('/triage_settings'));
    assert.ok(settings.url.includes(encodeURIComponent(TRIAGE)), 'uses SKIPCALLS_TRIAGE_NUMBER for the Property HQ account');
    const inbound = calls.find((c) => c.url.includes('/sms_messages') && c.method === 'POST');
    assert.equal(inbound.body.channel, 'voice');
    assert.equal(inbound.body.from_number, '+13175551234');
    assert.equal(inbound.body.twilio_sid, 'skipcalls-call-770e8400-e29b-41d4-a716-446655440002');
    assert.match(inbound.body.body, /water heater is leaking in unit 3/);
    assert.match(inbound.body.body, /Call summary: Jane called about a leaking water heater/);
    assert.match(inbound.body.body, /Unit number: 3/);
    const created = calls.find((c) => c.url.includes('/maintenance_requests') && c.method === 'POST');
    assert.ok(created, 'maintenance request created');
    assert.equal(created.body.source, 'voice');
    assert.equal(created.body.tenant_id, 'tenant-1');
    assert.match(created.body.title, /via call/);
  }));

test('X-SkipCalls-Signature and a pre-parsed JSON body also verify', () =>
  withEnv(DB_ENV, async () => {
    stubPropertyHq();
    const res = responseSpy();
    await webhook(request(callCompleted(), { signatureHeader: 'x-skipcalls-signature', parsed: true }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.filed, true);
  }));

test('a shared-secret custom header is accepted when no signature is sent', () =>
  withEnv(DB_ENV, async () => {
    stubPropertyHq();
    const res = responseSpy();
    await webhook(request(callCompleted(), { signed: false, headers: { 'x-skipcalls-secret': SECRET } }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.verification, 'shared_secret');
  }));

test('a bad signature is rejected with 401 and nothing is filed', () =>
  withEnv(DB_ENV, async () => {
    const calls = stubPropertyHq();
    const res = responseSpy();
    const req = request(callCompleted(), { signed: false });
    req.headers['x-webhook-signature'] = sign(Buffer.from(JSON.stringify(callCompleted())), 'wrong-secret');
    await webhook(req, res);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.error, 'invalid_signature');
    assert.equal(calls.length, 0);
  }));

test('an unsigned request is rejected with 401', () =>
  withEnv(DB_ENV, async () => {
    const calls = stubPropertyHq();
    const res = responseSpy();
    await webhook(request(callCompleted(), { signed: false }), res);
    assert.equal(res.statusCode, 401);
    assert.equal(calls.length, 0);
  }));

test('a bad signature is not rescued by a correct shared-secret header', () =>
  withEnv(DB_ENV, async () => {
    stubPropertyHq();
    const res = responseSpy();
    const req = request(callCompleted(), { signed: false, headers: { 'x-skipcalls-secret': SECRET, 'x-webhook-signature': 'deadbeef' } });
    await webhook(req, res);
    assert.equal(res.statusCode, 401);
  }));

test('without SKIPCALLS_WEBHOOK_SECRET the endpoint refuses to run', () =>
  withEnv({}, async () => {
    const res = responseSpy();
    await webhook(request(callCompleted()), res);
    assert.equal(res.statusCode, 503);
  }));

test('GET is rejected with 405', () =>
  withEnv(DB_ENV, async () => {
    const res = responseSpy();
    await webhook({ method: 'GET', headers: {} }, res);
    assert.equal(res.statusCode, 405);
  }));

test('a repeated delivery is reported as a duplicate', () =>
  withEnv(DB_ENV, async () => {
    stubPropertyHq({ duplicate: true });
    const res = responseSpy();
    await webhook(request(callCompleted()), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.duplicate, true);
    assert.equal(res.body.filed, false);
  }));

test('abandoned calls and unhandled events are acknowledged but not filed', () =>
  withEnv(DB_ENV, async () => {
    const calls = stubPropertyHq();
    const abandoned = callCompleted();
    abandoned.incomingCall.abandoned = true;
    abandoned.transcript = [{ from: 'agent', text: 'Hello?' }];
    let res = responseSpy();
    await webhook(request(abandoned), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.filed, false);
    assert.equal(res.body.reason, 'abandoned_call');

    res = responseSpy();
    await webhook(request({ event: 'INCOMING_CALL_STARTED', incomingCall: { id: 'x' } }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.reason, 'unhandled_event');
    assert.equal(calls.filter((c) => c.method === 'POST').length, 0);
  }));

test('SKIPCALLS_AGENT_ID ignores events from another receptionist', () =>
  withEnv({ ...DB_ENV, SKIPCALLS_AGENT_ID: 'some-other-agent' }, async () => {
    const calls = stubPropertyHq();
    const res = responseSpy();
    await webhook(request(callCompleted()), res);
    assert.equal(res.body.reason, 'other_receptionist');
    assert.equal(calls.length, 0);
  }));

test('an inbound SkipCalls text is filed through SMS intake', () =>
  withEnv(DB_ENV, async () => {
    const calls = stubPropertyHq();
    const res = responseSpy();
    await webhook(request(smsReceived()), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.filed, true);
    const inbound = calls.find((c) => c.url.includes('/sms_messages') && c.method === 'POST');
    assert.equal(inbound.body.channel, 'sms');
    assert.equal(inbound.body.twilio_sid, 'skipcalls-sms-bb0e8400-e29b-41d4-a716-446655440041');
    assert.equal(inbound.body.body, 'The kitchen sink is clogged');
  }));

test('a booking is mapped with the guest phone and appointment time', () => {
  const item = normalizeSkipCallsEvent(appointmentBooked());
  assert.equal(item.action, 'intake');
  assert.equal(item.from, '+13175551234');
  assert.equal(item.channel, 'voice');
  assert.equal(item.sid, 'skipcalls-appointment-ff0e8400-e29b-41d4-a716-446655440060');
  assert.match(item.message, /Appointment booked through SkipCalls for Sun, Nov 29/);
  assert.match(item.message, /Leaking water heater in the garage/);
});

test('call mapping prefers the caller words and falls back to the summary', () => {
  const item = normalizeSkipCallsEvent(callCompleted());
  assert.equal(item.from, '+13175551234');
  assert.equal(item.to, '+19064777234');
  assert.equal(item.callerName, 'Jane Doe');
  const noTranscript = callCompleted();
  noTranscript.transcript = [];
  assert.equal(normalizeSkipCallsEvent(noTranscript).message.startsWith('Call summary:'), true);
});

test('mid-call lookup returns the tenant and open requests with the shared secret', () =>
  withEnv(DB_ENV, async () => {
    stubPropertyHq();
    const res = responseSpy();
    await lookup({ method: 'GET', url: '/api/skipcalls/lookup?phone=3175551234', headers: { authorization: `Bearer ${SECRET}` } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.known, true);
    assert.equal(res.body.tenantFirstName, 'Jane');
    assert.deepEqual(res.body.openRequests, []);
  }));

test('mid-call lookup rejects a missing secret', () =>
  withEnv(DB_ENV, async () => {
    const res = responseSpy();
    await lookup({ method: 'GET', url: '/api/skipcalls/lookup?phone=3175551234', headers: {} }, res);
    assert.equal(res.statusCode, 401);
  }));
