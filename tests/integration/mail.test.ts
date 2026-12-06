// T-02 / FR-01: the OTP mail really leaves over SMTP (Mailpit locally and in CI).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import nodemailer from 'nodemailer';
import { createMailer } from '../../apps/server/src/modules/auth/mailer.ts';

const smtpUrl = process.env.TEST_SMTP_URL ?? '';
const mailpitUrl = process.env.TEST_MAILPIT_URL ?? '';

test('FR-01: OTP mail is delivered over SMTP with the code in the body', async () => {
  assert.ok(smtpUrl && mailpitUrl, 'TEST_SMTP_URL and TEST_MAILPIT_URL are required');
  const to = `t-${randomUUID()}@bank.test`;
  const mailer = createMailer(nodemailer.createTransport(smtpUrl), 'no-reply@hub.test');
  await mailer.sendOtp(to, '581204');
  const search = await fetch(`${mailpitUrl}/api/v1/search?query=${encodeURIComponent(`to:${to}`)}`);
  const found = (await search.json()) as { messages: Array<{ ID: string }> };
  assert.equal(found.messages.length, 1);
  const msg = await fetch(`${mailpitUrl}/api/v1/message/${found.messages[0]?.ID}`);
  const body = (await msg.json()) as { Text: string; HTML: string };
  assert.match(body.Text, /581204/);
  assert.equal(body.HTML, '');
});
