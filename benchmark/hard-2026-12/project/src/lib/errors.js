/** An error the caller can act on. `code` is stable; the message is for people. */
export class DomainError extends Error {
  constructor(code, message = code, details = {}) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    Object.assign(this, details);
  }
}

export function fail(code, message, details) {
  throw new DomainError(code, message, details);
}
