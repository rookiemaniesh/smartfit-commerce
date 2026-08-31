// Module augmentation: fields middleware attaches to Express's Request.
import 'express';

declare global {
  namespace Express {
    interface Request {
      /** Set by requireAuth: the verified JWT subject. */
      user?: { id: string; role: 'customer' | 'admin' };
    }
  }
}
