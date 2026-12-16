import 'dotenv/config';
import { mailReady, mailTransport } from '../dist/src/mail.js';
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
    console.error('SMTP verification failed:', e.code || 'connection error');
    process.exitCode = 1;
  } finally {
    transport.close();
  }
}
