import nodemailer from 'nodemailer';
const env = process.env;

export function mailReady() {
  const port = Number(env.SMTP_PORT || 587);
  return Boolean(
    env.SMTP_HOST &&
    env.SMTP_FROM &&
    env.APP_URL &&
    (!env.SMTP_USER || env.SMTP_PASS?.trim()) &&
    Number.isInteger(port) &&
    port > 0 &&
    port <= 65535,
  );
}

export function mailTransport() {
  if (!mailReady()) throw Error('Missing SMTP configuration');
  const port = Number(env.SMTP_PORT || 587);
  return nodemailer.createTransport({
    host: env.SMTP_HOST,
    port,
    secure: port === 465,
    requireTLS: true,
    connectionTimeout: 10000,
    socketTimeout: 20000,
    auth: env.SMTP_USER
      ? { user: env.SMTP_USER, pass: env.SMTP_PASS }
      : undefined,
  });
}
