import { verifySkipCallsRequest } from '../../src/skipcalls.js';
import { supabaseConfig, supabaseRequest, eq } from '../../src/supabase.js';
import { normalizePhoneNumber } from '../../src/twilio.js';

// Optional mid-call lookup for a SkipCalls Agent Function (HTTP tool).
// Read-only: given a caller's phone number, says whether that number belongs
// to a tenant on file and lists that tenant's open maintenance requests.
// It never creates or changes anything; tickets are filed by the post-call
// webhook at /api/skipcalls/webhook.
//
// Auth: same SKIPCALLS_WEBHOOK_SECRET, sent by SkipCalls as a custom header
// (X-SkipCalls-Secret or Authorization: Bearer <secret>).
// Input: GET ?phone=+1... or POST JSON { "phone": "+1..." }.

export const config = { api: { bodyParser: false } };

async function readJson(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  let raw = '';
  if (Buffer.isBuffer(req.body)) raw = req.body.toString('utf8');
  else if (typeof req.body === 'string') raw = req.body;
  else for await (const chunk of req) raw += chunk.toString('utf8');
  if (!raw.trim()) return {};
  try { return JSON.parse(raw); } catch { return null; }
}

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'method_not_allowed' });
  }

  const secret = String(process.env.SKIPCALLS_WEBHOOK_SECRET ?? '').trim();
  if (!secret) return res.status(503).json({ error: 'lookup_not_configured' });

  const check = verifySkipCallsRequest({ rawBody: Buffer.from(''), headers: req.headers, secret });
  // A signature header is meaningless for a lookup with no signed body, so
  // only the shared-secret header/bearer form is accepted here.
  const hasSignature = req.headers['x-webhook-signature'] || req.headers['x-skipcalls-signature'];
  if (hasSignature || !check.verified || check.method !== 'shared_secret') {
    return res.status(401).json({ error: 'unauthorized' });
  }

  const url = new URL(req.url, 'https://localhost');
  let phoneInput = url.searchParams.get('phone');
  if (req.method === 'POST') {
    const body = await readJson(req);
    if (body === null) return res.status(400).json({ error: 'invalid_json' });
    phoneInput = body.phone ?? body.phoneNumber ?? phoneInput;
  }
  const phone = normalizePhoneNumber(phoneInput);
  if (!phone) return res.status(400).json({ error: 'invalid_phone' });

  const db = supabaseConfig();
  if (!db) return res.status(503).json({ error: 'property_hq_not_configured' });

  const triageNumber = normalizePhoneNumber(process.env.SKIPCALLS_TRIAGE_NUMBER) ?? normalizePhoneNumber(process.env.TWILIO_NUMBER);
  if (!triageNumber) return res.status(503).json({ error: 'triage_number_not_configured' });

  const settingsRes = await supabaseRequest(db, `triage_settings?select=user_id,timezone&twilio_number=${eq(triageNumber)}&limit=1`);
  const settings = settingsRes.ok && Array.isArray(settingsRes.data) ? settingsRes.data[0] : null;
  if (!settings) return res.status(503).json({ error: 'no_triage_settings_for_number' });

  const tenantRes = await supabaseRequest(
    db,
    `tenants?select=id,first_name,last_name,property_id,status&user_id=${eq(settings.user_id)}&phone_e164=${eq(phone)}&order=status.asc,created_at.desc&limit=1`
  );
  const tenant = tenantRes.ok && Array.isArray(tenantRes.data) ? tenantRes.data[0] ?? null : null;
  if (!tenant) {
    return res.status(200).json({ known: false, phone, message: 'This number is not on file as a tenant.' });
  }

  const [propRes, jobsRes] = await Promise.all([
    tenant.property_id
      ? supabaseRequest(db, `properties?select=name,address,city&id=${eq(tenant.property_id)}&limit=1`)
      : Promise.resolve({ ok: true, data: [] }),
    supabaseRequest(
      db,
      `maintenance_requests?select=job_number,title,status,urgency,scheduled_at&tenant_id=${eq(tenant.id)}&status=in.(open,in_progress)&order=created_at.desc&limit=5`
    )
  ]);
  const property = propRes.ok && Array.isArray(propRes.data) ? propRes.data[0] ?? null : null;
  const jobs = jobsRes.ok && Array.isArray(jobsRes.data) ? jobsRes.data : [];

  return res.status(200).json({
    known: true,
    phone,
    tenantFirstName: tenant.first_name ?? null,
    property: property ? [property.name, property.address, property.city].filter(Boolean).join(', ') || null : null,
    openRequests: jobs.map((j) => ({
      jobNumber: j.job_number ?? null,
      title: j.title ?? null,
      status: j.status ?? null,
      urgency: j.urgency ?? null,
      scheduledAt: j.scheduled_at ?? null
    }))
  });
}
