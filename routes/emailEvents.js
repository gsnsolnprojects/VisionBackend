/**
 * POST /api/email-events — Amazon SES bounces and complaints, delivered by Amazon SNS.
 *
 * Addresses that hard-bounce (don't exist) or mark our email as spam go into
 * auth.email_suppressions; services/emailService.js never sends to them again.
 * Temporary bounces (mailbox full, server busy) are only logged.
 *
 * Public route: every message is checked (AWS signature + our topic) before anything happens.
 * SNS posts JSON with Content-Type text/plain, so the body is read as text here.
 */
const express = require('express');
const db = require('../db');
const { verifySnsMessage, isSnsUrl } = require('../services/snsVerify');

const router = express.Router();

function allowedTopics() {
  return String(process.env.SES_EVENTS_TOPIC_ARN || 'arn:aws:sns:ap-south-1:191926569224:vision-ses-events')
    .split(',').map((s) => s.trim()).filter(Boolean);
}

async function suppress(email, reason, details) {
  const address = String(email || '').trim().toLowerCase();
  if (!address || !address.includes('@')) return;
  await db.query(
    `insert into auth.email_suppressions (email, reason, details) values ($1, $2, $3)
     on conflict (email) do update set reason = excluded.reason, details = excluded.details, created_at = now()`,
    [address, reason, details]
  );
  console.warn(`[email-events] ${address} suppressed (${reason})`);
}

/** Returns what was done, for the log and the tests */
async function handleSesEvent(event) {
  const type = event?.notificationType || event?.eventType;
  if (type === 'Bounce') {
    const b = event.bounce || {};
    const recipients = (b.bouncedRecipients || []).map((r) => r.emailAddress);
    if (b.bounceType !== 'Permanent') {
      console.warn(`[email-events] temporary bounce (${b.bounceType}/${b.bounceSubType}) for ${recipients.join(', ')}`);
      return { action: 'logged', recipients };
    }
    for (const r of b.bouncedRecipients || []) {
      await suppress(r.emailAddress, 'bounce', { bounceSubType: b.bounceSubType, diagnostic: r.diagnosticCode || null, at: b.timestamp });
    }
    return { action: 'suppressed', reason: 'bounce', recipients };
  }
  if (type === 'Complaint') {
    const c = event.complaint || {};
    const recipients = (c.complainedRecipients || []).map((r) => r.emailAddress);
    for (const email of recipients) {
      await suppress(email, 'complaint', { feedbackType: c.complaintFeedbackType || null, at: c.timestamp });
    }
    return { action: 'suppressed', reason: 'complaint', recipients };
  }
  return { action: 'ignored', type };
}

router.post('/', express.text({ type: '*/*', limit: '256kb' }), async (req, res) => {
  let msg;
  try {
    msg = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    await verifySnsMessage(msg, { allowedTopicArns: allowedTopics() });
  } catch (err) {
    console.warn('[email-events] refused message:', err.message);
    return res.status(403).json({ error: 'Not a valid message' });
  }

  try {
    if (msg.Type === 'SubscriptionConfirmation') {
      if (!isSnsUrl(msg.SubscribeURL)) throw new Error('confirm link is not from Amazon SNS');
      const r = await fetch(msg.SubscribeURL, { signal: AbortSignal.timeout(10000) });
      console.log(`[email-events] subscription to ${msg.TopicArn} confirmed (HTTP ${r.status})`);
      return res.json({ ok: true });
    }
    if (msg.Type === 'Notification') {
      const result = await handleSesEvent(JSON.parse(msg.Message));
      return res.json({ ok: true, ...result });
    }
    return res.json({ ok: true });
  } catch (err) {
    // 500 makes SNS retry later
    console.error('[email-events] could not handle message:', err.message);
    return res.status(500).json({ error: 'Could not handle message' });
  }
});

module.exports = router;
module.exports.handleSesEvent = handleSesEvent;
