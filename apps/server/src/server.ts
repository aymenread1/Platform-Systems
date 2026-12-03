import { fileURLToPath } from 'node:url';
import nodemailer from 'nodemailer';
import { buildApp } from './app.ts';
import {
  checkSmtpUrl,
  listenScope,
  parseCertKeys,
  parseHost,
  parseOrigins,
  parsePublicBase,
  parseTrustProxy,
} from './config.ts';
import { connectDb } from './db/client.ts';
import { installFatalHandlers } from './fatal.ts';
import { createMailer } from './modules/auth/mailer.ts';
import { keyId } from './modules/certificates/token.ts';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

const production = process.env.NODE_ENV === 'production';
const sql = connectDb(required('DATABASE_URL'));
const allowedOrigins = parseOrigins(process.env.APP_ORIGIN);
const hmacKey = Buffer.from(required('OTP_HMAC_KEY'));
if (hmacKey.length < 32) throw new Error('OTP_HMAC_KEY must be at least 32 bytes');
const certKeys = parseCertKeys(
  process.env.CERT_VERIFY_KEY,
  process.env.CERT_VERIFY_KEY_PREVIOUS,
  hmacKey,
);
const trustProxy = parseTrustProxy(process.env.TRUST_PROXY, production);
// HOST: the listen address, 0.0.0.0 when unset (config.ts parseHost; RUNBOOK §1, §3).
const host = parseHost(process.env.HOST);
const mailer = createMailer(
  nodemailer.createTransport(checkSmtpUrl(required('SMTP_URL'), production)),
  required('MAIL_FROM'),
);
const webRoot = production ? fileURLToPath(new URL('../../web/dist', import.meta.url)) : undefined;

const app = await buildApp({
  sql,
  webRoot,
  logger: true,
  trustProxy,
  allowedOrigins,
  hsts: production,
  auth: { hmacKey, mailer, certKeys },
  chromiumPath: process.env.PDF_CHROMIUM_PATH || undefined,
  publicBaseUrl: parsePublicBase(
    process.env.PUBLIC_BASE_URL,
    allowedOrigins[0] as string,
    production,
  ),
});

// RUNBOOK §10: an uncaught exception or unhandled rejection is logged (fatal) and exits with 1.
installFatalHandlers({
  on: (event, listener) => process.on(event, listener),
  log: app.log,
  exit: (code) => process.exit(code),
});

app.log.info(
  {
    certKeyId: keyId(certKeys.current),
    certPreviousKeyId: certKeys.previous ? keyId(certKeys.previous) : null,
  },
  'certificate verify keys',
);

let closing = false;
async function shutdown(signal: string): Promise<void> {
  if (closing) return;
  closing = true;
  app.log.info({ signal }, 'shutting down');
  await app.close();
  await sql.end({ timeout: 5 });
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    shutdown(signal).then(
      () => process.exit(0),
      (err: unknown) => {
        app.log.error({ err }, 'shutdown failed');
        process.exit(1);
      },
    );
  });
}

const port = Number(process.env.PORT ?? 3000);
await app.listen({ port, host });
app.log.info({ host, port, scope: listenScope(host) }, 'listen address');
