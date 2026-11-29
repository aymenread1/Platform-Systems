import assert from 'node:assert/strict';
import { test } from 'node:test';
import nodemailer from 'nodemailer';
import { createMailer } from '../../apps/server/src/modules/auth/mailer.ts';

test('FR-01: OTP mail is plain text to the user, carries the code and no link or HTML', async () => {
  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true });
  const raw: string[] = [];
  const mailer = createMailer(
    {
      sendMail: async (msg) => {
        const info = await transport.sendMail(msg);
        raw.push(String(info.message));
        return info;
      },
    },
    'Banking English Hub <no-reply@hub.test>',
  );
  await mailer.sendOtp('trainee@bank.sa', '042917');
  assert.equal(raw.length, 1);
  const message = raw[0] ?? '';
  assert.match(message, /^To: trainee@bank\.sa\r?$/m);
  assert.match(message, /^From: Banking English Hub <no-reply@hub\.test>\r?$/m);
  assert.match(message, /042917/);
  assert.doesNotMatch(message, /text\/html/i);
  assert.doesNotMatch(message, /https?:\/\//i);
});

test('FR-01: mailer propagates transport failures to the caller', async () => {
  const mailer = createMailer(
    {
      sendMail: async () => {
        throw new Error('smtp down');
      },
    },
    'no-reply@hub.test',
  );
  await assert.rejects(mailer.sendOtp('trainee@bank.sa', '000000'), /smtp down/);
});
