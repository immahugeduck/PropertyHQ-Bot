import { normalizePhoneNumber } from '../src/twilio.js';

export default function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'method_not_allowed' });
  }

  return res.status(200).json({
    status: 'ok',
    service: 'maintenance-triage-agent',
    phase: 1,
    twilioConfigured: Boolean(process.env.TWILIO_AUTH_TOKEN),
    twilioNumberSet: Boolean(String(process.env.TWILIO_NUMBER ?? '').trim()),
    twilioNumberValid: Boolean(normalizePhoneNumber(process.env.TWILIO_NUMBER)),
    twilioAccountSidSet: Boolean(process.env.TWILIO_ACCOUNT_SID),
    propertyHqConfigured: Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY),
    coordinatorEnabled: process.env.COORDINATOR_ENABLED === 'true',
    modelProvider: 'openai',
    modelName: process.env.COORDINATOR_MODEL || 'gpt-4.1-mini',
    modelKeyConfigured: Boolean(String(process.env.OPENAI_API_KEY || '').replace(/\s+/g,'')),
    agentPhoneWebhookConfigured: Boolean(process.env.AGENTPHONE_WEBHOOK_SECRET),
    inkboxWebhookConfigured: Boolean(process.env.INKBOX_WEBHOOK_SECRET),
    skipcallsWebhookConfigured: Boolean(process.env.SKIPCALLS_WEBHOOK_SECRET)
  });
}
