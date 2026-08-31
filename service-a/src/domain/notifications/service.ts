// Notification dispatch: resolve the recipient, render the template, fan
// out to channels.
import { pool } from '../../lib/db.js';
import { logger } from '../../lib/logger.js';
import { renderTemplate } from './templates.js';
import { EmailChannel, SmsChannel, type Channel } from './channels.js';

const channels: Channel[] = [new EmailChannel(), new SmsChannel()];

export interface NotificationPayload {
  template: string;
  user_id: string;
  correlation_id: string;
  data: Record<string, unknown>;
}

/**
 * Deliver one notification across all channels. Email failure fails the
 * job (so BullMQ retries delivery); stub-channel failures only log — a
 * broken nice-to-have channel must not block the channel that matters.
 */
export async function dispatchNotification(payload: NotificationPayload): Promise<void> {
  const user = await pool.query(`SELECT email FROM users WHERE id = $1`, [payload.user_id]);
  if (user.rowCount === 0) {
    // User deleted between event and delivery: nothing sensible to retry.
    logger.warn({ userId: payload.user_id }, 'notification recipient no longer exists');
    return;
  }
  const recipient = { userId: payload.user_id, email: user.rows[0].email as string };
  const message = renderTemplate(payload.template, payload.data);

  for (const channel of channels) {
    try {
      await channel.send(recipient, message);
      logger.info(
        { channel: channel.name, template: payload.template, correlationId: payload.correlation_id },
        'notification sent',
      );
    } catch (err) {
      if (channel.name === 'email') throw err;
      logger.error({ channel: channel.name, err: (err as Error).message }, 'channel send failed');
    }
  }
}
