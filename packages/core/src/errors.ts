/**
 * The one error base class shared by every Kuro package (ADR-0016 §3).
 *
 * `@kuro/core` is pure, so it cannot throw transport-shaped errors itself; it
 * defines the shape instead. The Daemon catches `DomainError` in one place and
 * renders `{ status, code, message }` as an `ApiErrorBody`, so no route needs
 * its own error mapping.
 */

/** HTTP status codes a domain failure may legitimately map to. */
export type DomainErrorStatus = 400 | 401 | 403 | 404 | 409 | 500 | 503;

/** A refusal or failure the Daemon can answer with a typed HTTP response. */
export class DomainError extends Error {
  readonly status: DomainErrorStatus;
  readonly code: string;

  constructor(status: DomainErrorStatus, code: string, message: string) {
    super(message);
    this.name = new.target.name;
    this.status = status;
    this.code = code;
  }
}

/** The one error envelope every HTTP route answers with. */
export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    issues?: { path: string; message: string }[];
  };
}
