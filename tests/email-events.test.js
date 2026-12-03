/**
 * Tests for SES bounce / complaint handling (routes/emailEvents.js, services/snsVerify.js).
 * Uses the same throwaway database as auth-and-account.test.js.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://vision_app:devapp@127.0.0.1:5433/vision_test';
process.env.EMAIL_MODE = 'log';
process.env.NODE_ENV = 'test';

const TOPIC = 'arn:aws:sns:ap-south-1:191926569224:vision-ses-events';
process.env.SES_EVENTS_TOPIC_ARN = TOPIC;

const { verifySnsMessage, stringToSign, isSnsUrl } = require('../services/snsVerify');
const { handleSesEvent } = require('../routes/emailEvents');
const db = require('../db');
const emailService = require('../services/emailService');

// A self-signed test certificate stands in for AWS's
let key;
let cert;
before(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snstest-'));
  const k = path.join(dir, 'k.pem');
  const c = path.join(dir, 'c.pem');
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  fs.writeFileSync(k, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  try {
    execFileSync('openssl', ['req', '-new', '-x509', '-key', k, '-out', c, '-days', '1', '-subj', '/CN=sns-test'], { stdio: 'ignore' });
  } catch {
    // Windows without openssl on PATH: use Git's
    execFileSync('C:/Program Files/Git/usr/bin/openssl.exe', ['req', '-new', '-x509', '-key', k, '-out', c, '-days', '1', '-subj', '/CN=sns-test'], { stdio: 'ignore' });
  }
  key = privateKey;
  cert = fs.readFileSync(c, 'utf8');
});
after(() => db.close());

const CERT_URL = 'https://sns.ap-south-1.amazonaws.com/SimpleNotificationService-test.pem';
const getCert = async (url) => { assert.equal(url, CERT_URL); return cert; };

function signed(fields, version = '2') {
  const msg = {
    Type: 'Notification', MessageId: crypto.randomUUID(), TopicArn: TOPIC, Timestamp: new Date().toISOString(),
    SignatureVersion: version, SigningCertURL: CERT_URL, ...fields,
  };
  msg.Signature = crypto.createSign(version === '2' ? 'RSA-SHA256' : 'RSA-SHA1').update(stringToSign(msg)).sign(key, 'base64');
  return msg;
}

test('accepts a genuine message (signature versions 1 and 2)', async () => {
  for (const v of ['1', '2']) {
    assert.equal(await verifySnsMessage(signed({ Message: '{}' }, v), { allowedTopicArns: [TOPIC], getCert }), true);
  }
});

test('refuses a changed message, another topic, a foreign certificate host and an old message', async () => {
  const opts = { allowedTopicArns: [TOPIC], getCert };
  const tampered = signed({ Message: '{"a":1}' });
  tampered.Message = '{"a":2}';
  await assert.rejects(verifySnsMessage(tampered, opts), /bad signature/);

  await assert.rejects(verifySnsMessage(signed({ Message: '{}', TopicArn: 'arn:aws:sns:ap-south-1:999999999999:evil' }), opts), /unknown topic/);

  const foreign = signed({ Message: '{}' });
  foreign.SigningCertURL = 'https://sns.ap-south-1.amazonaws.com.evil.com/x.pem';
  await assert.rejects(verifySnsMessage(foreign, opts), /not from Amazon SNS/);

  const old = signed({ Message: '{}', Timestamp: new Date(Date.now() - 5 * 3600e3).toISOString() });
  await assert.rejects(verifySnsMessage(old, opts), /too old/);
});

test('only https links on AWS SNS hosts count as SNS links', () => {
  assert.equal(isSnsUrl('https://sns.ap-south-1.amazonaws.com/?Action=ConfirmSubscription'), true);
  assert.equal(isSnsUrl('http://sns.ap-south-1.amazonaws.com/'), false);
  assert.equal(isSnsUrl('https://evil.com/sns.ap-south-1.amazonaws.com'), false);
});

test('hard bounce and complaint block the address; a temporary bounce does not', async () => {
  const id = crypto.randomBytes(4).toString('hex');
  const hard = `hard.${id}@example.com`;
  const soft = `soft.${id}@example.com`;
  const spam = `Spam.${id}@Example.com`;

  let r = await handleSesEvent({ notificationType: 'Bounce', bounce: { bounceType: 'Permanent', bounceSubType: 'General', bouncedRecipients: [{ emailAddress: hard }] } });
  assert.equal(r.action, 'suppressed');
  r = await handleSesEvent({ notificationType: 'Bounce', bounce: { bounceType: 'Transient', bounceSubType: 'MailboxFull', bouncedRecipients: [{ emailAddress: soft }] } });
  assert.equal(r.action, 'logged');
  r = await handleSesEvent({ notificationType: 'Complaint', complaint: { complainedRecipients: [{ emailAddress: spam }] } });
  assert.equal(r.reason, 'complaint');
  assert.equal((await handleSesEvent({ notificationType: 'Delivery' })).action, 'ignored');

  const rows = await db.query('select email, reason from auth.email_suppressions where email like $1 order by email', [`%.${id}@example.com`]);
  assert.deepEqual(rows.rows, [{ email: hard, reason: 'bounce' }, { email: spam.toLowerCase(), reason: 'complaint' }]);

  // The email service skips them from now on
  assert.equal((await emailService.resetPassword({ to: hard, name: 'x', link: 'https://x' })).reason, 'suppressed');
  assert.equal((await emailService.resetPassword({ to: soft, name: 'x', link: 'https://x' })).sent, true);
});
