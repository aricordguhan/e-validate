// An error that the central error handler turns into a JSON response.
// details (optional) is sent to the client as-is: use only data that is safe to show (no secrets, no other owners).
export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
