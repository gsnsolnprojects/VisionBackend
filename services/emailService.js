/**
 * Sends the app's emails (verify email, reset password, sign-in link, invites, join requests).
 *
 * EMAIL_MODE=ses  -> Amazon SES (production). The server's IAM role needs ses:SendEmail.
 * EMAIL_MODE=smtp -> our own mailbox (vision_m@gsnsoln.com on mail.gsnsoln.com:465) while SES is
 *                    not approved. Needs SMTP_PASS; SMTP_HOST/PORT/USER/FROM have defaults below.
 * EMAIL_MODE=log  -> print the email to the console instead (local development, tests).
 * Default: ses in production, log otherwise.
 *
 * Addresses that bounced or complained (auth.email_suppressions) are skipped.
 */
const { SESv2Client, SendEmailCommand } = require('@aws-sdk/client-sesv2');
const nodemailer = require('nodemailer');
const db = require('../db');

const FROM = process.env.EMAIL_FROM || 'Vision-M Studio <noreply@gsnsoln.in>';
const REPLY_TO = process.env.EMAIL_REPLY_TO || 'vision_m@gsnsoln.com';
const BRAND_URL = 'https://visionm.gsnsoln.in';

let ses = null;
let smtp = null;
const SMTP_USER = process.env.SMTP_USER || 'vision_m@gsnsoln.com';
const SMTP_FROM = process.env.SMTP_FROM || `Vision-M Studio <${SMTP_USER}>`;
function smtpTransport() {
  if (!smtp) {
    const port = Number(process.env.SMTP_PORT || 465);
    smtp = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'mail.gsnsoln.com',
      port,
      secure: port === 465,
      auth: { user: SMTP_USER, pass: process.env.SMTP_PASS },
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 30000,
    });
  }
  return smtp;
}
function mode() {
  return process.env.EMAIL_MODE || (process.env.NODE_ENV === 'production' ? 'ses' : 'log');
}

/** Last emails sent in log mode (used by tests) */
const outbox = [];

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function layout(title, bodyHtml) {
  return `<!doctype html><html><body style="margin:0;padding:24px;background:#f4f6f5;font-family:Arial,Helvetica,sans-serif;color:#1f2723">
<table role="presentation" width="100%" style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:8px;padding:28px">
<tr><td>
<h2 style="margin:0 0 16px;font-size:20px">${escapeHtml(title)}</h2>
${bodyHtml}
<p style="margin:28px 0 0;font-size:12px;color:#6b746f">GSN Solutions · <a href="${BRAND_URL}" style="color:#6b746f">visionm.gsnsoln.in</a></p>
</td></tr></table></body></html>`;
}

function button(href, label) {
  return `<p style="margin:22px 0"><a href="${escapeHtml(href)}" style="display:inline-block;padding:11px 20px;background:#202725;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:bold">${escapeHtml(label)}</a></p>
<p style="font-size:12px;color:#6b746f">If the button doesn't work, copy this link into your browser:<br><span style="word-break:break-all">${escapeHtml(href)}</span></p>`;
}

async function isSuppressed(email) {
  try {
    const row = await db.one('select 1 from auth.email_suppressions where email = lower($1)', [email]);
    return !!row;
  } catch (err) {
    console.warn('[email] suppression check failed, sending anyway:', err.message);
    return false;
  }
}

/** Send one email. Returns { sent: boolean, reason? } and never throws for delivery problems. */
async function sendEmail({ to, subject, html, text }) {
  if (!to) return { sent: false, reason: 'no recipient' };
  if (await isSuppressed(to)) {
    console.warn(`[email] not sending to suppressed address ${to}`);
    return { sent: false, reason: 'suppressed' };
  }
  if (mode() === 'log') {
    outbox.push({ to, subject, html, text, at: new Date() });
    if (outbox.length > 50) outbox.shift();
    console.log(`\n[email:log] To: ${to}\n[email:log] Subject: ${subject}\n[email:log] ${text}\n`);
    return { sent: true, mode: 'log' };
  }
  if (mode() === 'smtp') {
    try {
      await smtpTransport().sendMail({ from: SMTP_FROM, replyTo: REPLY_TO, to, subject, html, text });
      return { sent: true, mode: 'smtp' };
    } catch (err) {
      console.error(`[email] SMTP send to ${to} failed:`, err.code || err.name, err.message);
      return { sent: false, reason: err.message };
    }
  }
  try {
    if (!ses) ses = new SESv2Client({ region: process.env.SES_REGION || 'ap-south-1' });
    await ses.send(new SendEmailCommand({
      FromEmailAddress: FROM,
      ReplyToAddresses: [REPLY_TO],
      Destination: { ToAddresses: [to] },
      Content: {
        Simple: {
          Subject: { Data: subject, Charset: 'UTF-8' },
          Body: { Html: { Data: html, Charset: 'UTF-8' }, Text: { Data: text, Charset: 'UTF-8' } },
        },
      },
    }));
    return { sent: true, mode: 'ses' };
  } catch (err) {
    console.error(`[email] SES send to ${to} failed:`, err.name, err.message);
    return { sent: false, reason: err.message };
  }
}

// ---- Templates ---------------------------------------------------------------

function verifyEmail({ to, name, link }) {
  const hi = name ? `Hi ${escapeHtml(name)},` : 'Hi,';
  return sendEmail({
    to,
    subject: 'Confirm your email for Vision-M Studio',
    html: layout('Confirm your email', `<p>${hi}</p><p>Thanks for signing up for Vision-M Studio. Please confirm your email address to finish creating your account. This link expires in 24 hours.</p>${button(link, 'Confirm email')}<p>If you didn't sign up, you can ignore this email.</p>`),
    text: `${name ? `Hi ${name},` : 'Hi,'}\n\nConfirm your email for Vision-M Studio (link expires in 24 hours):\n${link}\n\nIf you didn't sign up, ignore this email.`,
  });
}

function resetPassword({ to, name, link }) {
  const hi = name ? `Hi ${escapeHtml(name)},` : 'Hi,';
  return sendEmail({
    to,
    subject: 'Reset your Vision-M Studio password',
    html: layout('Reset your password', `<p>${hi}</p><p>We received a request to reset the password for your Vision-M Studio account. This link works once and expires in 1 hour.</p>${button(link, 'Choose a new password')}<p>If you didn't ask for this, you can ignore this email; your password won't change.</p>`),
    text: `${name ? `Hi ${name},` : 'Hi,'}\n\nReset your Vision-M Studio password (link works once, expires in 1 hour):\n${link}\n\nIf you didn't ask for this, ignore this email.`,
  });
}

function magicLogin({ to, link }) {
  return sendEmail({
    to,
    subject: 'Your Vision-M Studio sign-in link',
    html: layout('Sign in to Vision-M Studio', `<p>Use this link to sign in. It works once and expires in 1 hour.</p>${button(link, 'Sign in')}<p>If you didn't ask for this, you can ignore this email.</p>`),
    text: `Sign in to Vision-M Studio (link works once, expires in 1 hour):\n${link}`,
  });
}

function organisationInvite({ to, companyName, inviterName, link }) {
  const who = inviterName ? escapeHtml(inviterName) : 'An admin';
  return sendEmail({
    to,
    subject: `You're invited to join ${companyName} on Vision-M Studio`,
    html: layout(`Join ${companyName}`, `<p>${who} invited you to join the organisation <strong>${escapeHtml(companyName)}</strong> on Vision-M Studio. The invite expires in 24 hours.</p>${button(link, 'Accept invite')}<p>If you weren't expecting this, you can ignore this email.</p>`),
    text: `${inviterName || 'An admin'} invited you to join ${companyName} on Vision-M Studio (expires in 24 hours):\n${link}`,
  });
}

function joinRequestToAdmin({ to, requesterName, requesterEmail, companyName, link }) {
  return sendEmail({
    to,
    subject: `Join request for ${companyName}`,
    html: layout('New join request', `<p><strong>${escapeHtml(requesterName || 'Someone')}</strong> (${escapeHtml(requesterEmail || '')}) asked to join <strong>${escapeHtml(companyName)}</strong>.</p><p>Sign in to approve or reject the request.</p>${button(link, 'Review request')}`),
    text: `${requesterName || 'Someone'} (${requesterEmail || ''}) asked to join ${companyName}. Review it here:\n${link}`,
  });
}

function joinRequestApproved({ to, name, companyName, link }) {
  const hi = name ? `Hi ${escapeHtml(name)},` : 'Hi,';
  return sendEmail({
    to,
    subject: `You've joined ${companyName} on Vision-M Studio`,
    html: layout('Request approved', `<p>${hi}</p><p>Your request to join <strong>${escapeHtml(companyName)}</strong> has been approved.</p>${button(link, 'Open Vision-M Studio')}`),
    text: `Your request to join ${companyName} on Vision-M Studio was approved:\n${link}`,
  });
}

/** "6 Dec, 4:30 pm" in India time */
function indiaTime(date) {
  return new Date(date).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true,
  });
}

function trialStarted({ to, name, companyName, endsAt, link }) {
  const hi = name ? `Hi ${escapeHtml(name)},` : 'Hi,';
  const until = indiaTime(endsAt);
  return sendEmail({
    to,
    subject: 'Your 1-day free trial of Vision-M Studio has started',
    html: layout('Your free trial has started', `<p>${hi}</p><p><strong>${escapeHtml(companyName || 'Your organisation')}</strong> can use Vision-M Studio free until <strong>${escapeHtml(until)} (India time)</strong>.</p><p>In your trial you can:</p><ul><li>Try GSN's sample datasets and the guided Level 1</li><li>Upload 1 dataset of your own (up to 50 images) and label it</li><li>Train 2 nano models</li><li>Test them on up to 100 images</li></ul><p>Everything you make stays in your account. Subscribe any time to keep going.</p>${button(link, 'Open Vision-M Studio')}`),
    text: `${name ? `Hi ${name},` : 'Hi,'}\n\n${companyName || 'Your organisation'} can use Vision-M Studio free until ${until} (India time).\n\nIn your trial: GSN sample datasets and the guided Level 1, 1 dataset of your own (up to 50 images), 2 nano training runs and 100 image predictions.\n\nEverything you make stays in your account. Subscribe any time to keep going.\n${link}`,
  });
}

function trialEndingSoon({ to, companyName, endsAt, link }) {
  const until = indiaTime(endsAt);
  return sendEmail({
    to,
    subject: 'Your Vision-M Studio free trial ends in a few hours',
    html: layout('Your free trial ends soon', `<p>The free trial for <strong>${escapeHtml(companyName || 'your organisation')}</strong> ends at <strong>${escapeHtml(until)} (India time)</strong>.</p><p>Your datasets, labels and models stay saved. Subscribe to keep training and testing without a break.</p>${button(link, 'Choose a plan')}`),
    text: `The free trial for ${companyName || 'your organisation'} ends at ${until} (India time). Your datasets, labels and models stay saved. Subscribe to keep going:\n${link}`,
  });
}

function trialEnded({ to, companyName, link }) {
  return sendEmail({
    to,
    subject: 'Your Vision-M Studio free trial has ended. Your model is waiting',
    html: layout('Your free trial has ended', `<p>The free trial for <strong>${escapeHtml(companyName || 'your organisation')}</strong> is over.</p><p>Nothing has been deleted: your datasets, labels and trained models are saved in your account. You can still view them. Subscribe to train and test again, and everything opens straight away.</p>${button(link, 'Subscribe and continue')}`),
    text: `The free trial for ${companyName || 'your organisation'} is over. Your datasets, labels and trained models are saved. Subscribe to train and test again:\n${link}`,
  });
}

module.exports = {
  sendEmail,
  trialStarted,
  trialEndingSoon,
  trialEnded,
  verifyEmail,
  resetPassword,
  magicLogin,
  organisationInvite,
  joinRequestToAdmin,
  joinRequestApproved,
  outbox,
  escapeHtml,
};
