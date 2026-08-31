// Message templates, all in one registry — never hardcoded strings inside
// business logic. Each template renders a channel-agnostic Message that
// channels adapt (email uses subject+html, SMS/push would use `short`).
export interface Message {
  subject: string;
  text: string;
  html: string;
  /** One-line form for constrained channels (SMS/push). */
  short: string;
}

type TemplateData = Record<string, unknown>;

/** Format integer paise as a rupee string for human-facing copy. */
function rupees(paise: unknown): string {
  const n = typeof paise === 'number' ? paise : 0;
  return `₹${(n / 100).toFixed(2)}`;
}

/** Shared HTML shell so every email looks consistent. */
function shell(title: string, bodyHtml: string): string {
  return `<div style="font-family:sans-serif;max-width:560px;margin:0 auto">
  <h2 style="color:#222">${title}</h2>
  ${bodyHtml}
  <p style="color:#888;font-size:12px">Try-On Commerce · This is a transactional message.</p>
</div>`;
}

export const templates: Record<string, (data: TemplateData) => Message> = {
  /** Order paid and confirmed. */
  order_confirmed: (data) => {
    const total = rupees(data.total_paise);
    return {
      subject: `Order confirmed — ${total}`,
      text: `Your order ${data.order_id} is confirmed. Total: ${total}. We'll let you know when it ships.`,
      html: shell(
        'Your order is confirmed 🎉',
        `<p>Order <code>${data.order_id}</code> is paid and confirmed.</p><p><b>Total:</b> ${total}</p><p>We'll let you know when it ships.</p>`,
      ),
      short: `Order confirmed (${total})`,
    };
  },

  /** Payment attempt failed. */
  payment_failed: (data) => ({
    subject: 'Payment failed — your order is still reserved',
    text: `Payment for order ${data.order_id} failed${data.error ? `: ${data.error}` : ''}. Your items are still reserved — you can retry payment from your orders page.`,
    html: shell(
      'Payment failed',
      `<p>Payment for order <code>${data.order_id}</code> didn't go through${data.error ? ` (<i>${data.error}</i>)` : ''}.</p><p>Your items are still reserved — you can retry payment from your orders page.</p>`,
    ),
    short: 'Payment failed — retry available',
  }),

  /** Order cancelled. */
  order_cancelled: (data) => ({
    subject: 'Order cancelled',
    text: `Order ${data.order_id} has been cancelled. Reserved items were released.`,
    html: shell(
      'Order cancelled',
      `<p>Order <code>${data.order_id}</code> has been cancelled and reserved items released.</p>`,
    ),
    short: 'Order cancelled',
  }),

  /** Refund completed. */
  order_refunded: (data) => {
    const total = rupees(data.total_paise);
    return {
      subject: `Refund processed — ${total}`,
      text: `Your refund of ${total} for order ${data.order_id} has been processed. It may take a few days to reach your account.`,
      html: shell(
        'Refund processed',
        `<p>Your refund of <b>${total}</b> for order <code>${data.order_id}</code> has been processed.</p><p>It may take a few days to reach your account.</p>`,
      ),
      short: `Refund processed (${total})`,
    };
  },

  /** Virtual try-on finished successfully. */
  tryon_ready: (data) => ({
    subject: 'Your virtual try-on is ready ✨',
    text: `Your try-on image is ready: ${data.result_image_url}`,
    html: shell(
      'Your try-on is ready ✨',
      `<p>See how it looks on you:</p><p><a href="${data.result_image_url}">View your try-on image</a></p>`,
    ),
    short: 'Your try-on image is ready',
  }),

  /** Virtual try-on failed terminally. */
  tryon_failed: () => ({
    subject: "We couldn't generate your try-on",
    text: 'Sorry — we could not generate your virtual try-on this time. Please try again with a clear, front-facing photo.',
    html: shell(
      "We couldn't generate your try-on",
      '<p>Sorry — we could not generate your virtual try-on this time.</p><p>Please try again with a clear, front-facing photo.</p>',
    ),
    short: 'Try-on generation failed',
  }),
};

/** Render a template by name; unknown names are a contract violation. */
export function renderTemplate(name: string, data: TemplateData): Message {
  const template = templates[name];
  if (!template) throw new Error(`unknown notification template: ${name}`);
  return template(data);
}
