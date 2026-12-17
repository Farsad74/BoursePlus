import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { mailReady, mailTransport } from '../dist/src/mail.js';

const to = process.env.ADMIN_EMAIL?.trim().toLowerCase();
const from = process.env.SMTP_FROM?.trim();
const singleAddress = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i;
if (!mailReady() || !singleAddress.test(to || '') || !singleAddress.test(from || '')) {
  console.error('Check ADMIN_EMAIL, APP_URL and SMTP configuration. No message sent.');
  process.exitCode = 1;
} else {
  const transport = mailTransport();
  const ref = randomUUID().slice(0, 8);
  console.log('Test reference:', ref, new Date().toISOString());
  try {
    const result = await transport.sendMail({
      from, to, envelope: { from, to: [to] },
      subject: 'Market SMTP test ' + ref,
      text: 'این پیام فقط برای بررسی تحویل ایمیل دیده‌بان بازار است.\n' + ref,
    });
    if (!result.accepted?.includes(to)) throw new Error('Recipient not accepted');
    console.log('SMTP accepted. Inbox delivery unconfirmed.');
    console.log('Message-ID:', result.messageId);
    const queue = /\b(?:id=|queued as )([\w-]+)/i.exec(result.response);
    if (queue) console.log('Queue ID:', queue[1]);
  } catch (error) {
    console.error('Submission failed:', /^E[A-Z_]+$/.test(error.code) ? error.code : 'unknown');
    if (Number.isInteger(error.responseCode)) console.error('SMTP reply:', error.responseCode);
    process.exitCode = 1;
  } finally {
    transport.close();
  }
}
