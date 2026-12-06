// Fields our middleware adds to every Express request.
declare global {
  namespace Express {
    interface Request {
      /** set by middleware/requestId.ts; also sent back as X-Request-Id and added to every log line */
      requestId: string;
      /** the signed-in user; set by the auth middleware in A03 */
      user?: { id: string; roles: string[] };
    }
  }
}

export {};
