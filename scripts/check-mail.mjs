import dotenv from 'dotenv';
import { mailReady, mailTransport } from '../dist/src/mail.js';
// Report configuration provenance, never raw credentials or server replies.
const env = process.env;
const inherited = new Set(Object.keys(env));
const file = dotenv.config({ quiet: true }).parsed || {};
const mailbox = 'info@hamrahsarmayeh.com';
for (const [name, expected] of Object.entries({
  SMTP_HOST: 'mail.hamrahsarmayeh.com',
  SMTP_PORT: '465',
  SMTP_USER: mailbox,
  SMTP_FROM: mailbox,
  SMTP_PASS: null,
})) {
  const value = env[name];
  const source = inherited.has(name) ? 'environment' : name in file ? '.env' : 'unset';
  const status = !value ? 'missing' : expected === null ? 'set'
    : value === expected ? 'matches' : 'different';
  console.log(name, status, source);
  if (inherited.has(name) && Object.hasOwn(file, name) && value !== file[name])
    console.warn(name, 'environment overrides a different .env value');
  if (value && (value !== value.trim() || /^(['"]).*\1$/.test(value)))
    console.warn(name, 'check surrounding whitespace or literal quotes');
}
if (!mailReady()) {
  console.error(
    'Incomplete SMTP configuration. Check APP_URL, SMTP_HOST, SMTP_FROM, SMTP_PORT and SMTP_PASS for authenticated SMTP.',
  );
  process.exitCode = 1;
} else {
  const transport = mailTransport();
  try {
    await transport.verify();
    console.log(
      'SMTP connection and authentication verified. No message sent.',
    );
  } catch (e) {
    const code = /^E[A-Z_]{1,24}$/.test(e.code) ? e.code : 'connection error';
    console.error('SMTP verification failed:', code);
    if (Number.isInteger(e.responseCode)) console.error('SMTP reply:', e.responseCode);
    const status = /^\d{3}[ -]([245]\.\d{1,3}\.\d{1,3})\b/.exec(e.response || '');
    if (status) console.error('Enhanced status:', status[1]);
    process.exitCode = 1;
  } finally {
    transport.close();
  }
}
