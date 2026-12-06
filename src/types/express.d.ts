// Fields our middleware adds to every Express request.
declare global {
  namespace Express {
    interface Request {
      /** set by middleware/requestId.ts; also sent back as X-Request-Id and added to every log line */
      requestId: string;
      /** the signed-in user, set by middleware/auth.ts from the access token */
      user?: { id: string; roles: string[]; sessionId: string; mustChangePassword: boolean };
    }
  }
}

export {};
