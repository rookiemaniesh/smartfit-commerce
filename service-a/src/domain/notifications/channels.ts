// Notification channels behind one interface, so adding push/SMS later is
// a new implementation, not a refactor. Email is the real channel (SMTP —
// works with Resend, Mailtrap, SES, or any provider's SMTP endpoint);
// SMS is a log-only stub with full interface parity, as allowed by spec.
import nodemailer from 'nodemailer';
import type { Message } from './templates.js';
import { config, requireConfigured } from '../../config.js';
import { logger } from '../../lib/logger.js';

export interface Recipient {
  userId: string;
  email: string;
}

export interface Channel {
  readonly name: string;
  send(recipient: Recipient, message: Message): Promise<void>;
}

/** Real email delivery over SMTP with hard timeouts. */
export class EmailChannel implements Channel {
  readonly name = 'email';
  private transport: nodemailer.Transporter | null = null;

  /** Lazily build the transport so boot doesn't require SMTP config. */
  private getTransport(): nodemailer.Transporter {
    requireConfigured('Email notifications', ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS']);
    if (!this.transport) {
      this.transport = nodemailer.createTransport({
        host: config.SMTP_HOST,
        port: config.SMTP_PORT,
        secure: config.SMTP_PORT === 465,
        auth: { user: config.SMTP_USER, pass: config.SMTP_PASS },
        // No unbounded waits: a hung SMTP server fails the job into the
        // normal retry/backoff path instead of pinning a worker slot.
        connectionTimeout: 10_000,
        socketTimeout: 15_000,
      });
    }
    return this.transport;
  }

  /** Send the email form of a message. */
  async send(recipient: Recipient, message: Message): Promise<void> {
    await this.getTransport().sendMail({
      from: config.EMAIL_FROM,
      to: recipient.email,
      subject: message.subject,
      text: message.text,
      html: message.html,
    });
  }
}

/** Log-only SMS stub: same contract, no delivery. */
export class SmsChannel implements Channel {
  readonly name = 'sms';

  /** "Send" by logging — swap for a Twilio/MSG91 client to go live. */
  async send(recipient: Recipient, message: Message): Promise<void> {
    logger.info({ userId: recipient.userId, sms: message.short }, 'sms channel stub delivery');
  }
}
