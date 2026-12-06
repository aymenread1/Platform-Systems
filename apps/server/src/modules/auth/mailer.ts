import type { SendMailOptions } from 'nodemailer';

export interface Mailer {
  sendOtp(to: string, code: string): Promise<void>;
}

interface Transport {
  sendMail(msg: SendMailOptions): Promise<unknown>;
}

const SUBJECT = 'رمز الدخول | Sign-in code — Banking English Hub';

/** Plain-text OTP mail: no links or HTML, so there is nothing to phish with or click. */
export function createMailer(transport: Transport, from: string): Mailer {
  return {
    async sendOtp(to, code) {
      const text = [
        `رمز الدخول: ${code}`,
        'صالح لمدة 10 دقائق ولمرة واحدة. لا تشاركه مع أحد.',
        '',
        `Your sign-in code: ${code}`,
        'Valid for 10 minutes, single use. Do not share it.',
      ].join('\n');
      await transport.sendMail({ from, to, subject: SUBJECT, text });
    },
  };
}
