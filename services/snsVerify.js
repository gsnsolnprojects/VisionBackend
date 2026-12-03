/**
 * Checks that a message posted to us really comes from Amazon SNS (signature check with
 * AWS's own certificate) and from OUR topic. Anyone could create their own SNS topic and
 * point it at our address, so the topic ARN check matters as much as the signature.
 *
 * https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html
 */
const crypto = require('crypto');

const SNS_HOST = /^sns\.[a-z0-9-]+\.amazonaws\.com$/;
const certCache = new Map();

/** Only AWS's own SNS hosts, over https (also used for the subscription confirm link) */
function isSnsUrl(value, { pem = false } = {}) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !SNS_HOST.test(url.hostname)) return false;
    return pem ? url.pathname.endsWith('.pem') : true;
  } catch {
    return false;
  }
}

async function fetchCert(url) {
  if (certCache.has(url)) return certCache.get(url);
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`certificate download failed (HTTP ${res.status})`);
  const pem = await res.text();
  if (!pem.includes('BEGIN CERTIFICATE')) throw new Error('not a certificate');
  if (certCache.size > 20) certCache.clear();
  certCache.set(url, pem);
  return pem;
}

/** The exact text AWS signed, by message type */
function stringToSign(msg) {
  const keys = msg.Type === 'Notification'
    ? ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type']
    : ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'];
  return keys
    .filter((k) => !(k === 'Subject' && msg.Subject == null))
    .map((k) => `${k}\n${msg[k]}\n`)
    .join('');
}

/**
 * Throws unless the message is a genuine SNS message from one of `allowedTopicArns`.
 * `getCert` can be replaced in tests.
 */
async function verifySnsMessage(msg, { allowedTopicArns, getCert = fetchCert } = {}) {
  if (!msg || typeof msg !== 'object') throw new Error('not an SNS message');
  if (!['Notification', 'SubscriptionConfirmation', 'UnsubscribeConfirmation'].includes(msg.Type)) {
    throw new Error(`unexpected message type ${msg.Type}`);
  }
  if (!allowedTopicArns?.length || !allowedTopicArns.includes(msg.TopicArn)) {
    throw new Error(`message from an unknown topic ${msg.TopicArn}`);
  }
  if (!isSnsUrl(msg.SigningCertURL, { pem: true })) throw new Error('certificate is not from Amazon SNS');
  const algorithm = msg.SignatureVersion === '2' ? 'RSA-SHA256' : msg.SignatureVersion === '1' ? 'RSA-SHA1' : null;
  if (!algorithm) throw new Error(`unsupported signature version ${msg.SignatureVersion}`);

  const cert = await getCert(msg.SigningCertURL);
  const ok = crypto.createVerify(algorithm).update(stringToSign(msg), 'utf8').verify(cert, String(msg.Signature || ''), 'base64');
  if (!ok) throw new Error('bad signature');

  // Refuse old replays (SNS retries for up to about an hour)
  const age = Date.now() - Date.parse(msg.Timestamp);
  if (!Number.isFinite(age) || age > 2 * 60 * 60 * 1000) throw new Error('message too old');
  return true;
}

module.exports = { verifySnsMessage, isSnsUrl, stringToSign };
