/** Only these readable errors cross the HTTP boundary; raw provider errors stay private. */
export class AppError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
    this.name = 'AppError';
  }
}

/** Reject invalid input without exposing implementation details. */
export function requireValue(condition: unknown, code: string, message: string, status = 400): asserts condition {
  if (!condition) throw new AppError(code, message, status);
}

/** Require a JSON object before inspecting fields supplied by a client or model. */
export function object(value: unknown): Record<string, unknown> {
  requireValue(value !== null && typeof value === 'object' && !Array.isArray(value), 'INVALID_INPUT', 'Expected a JSON object.');
  return value as Record<string, unknown>;
}

/** Accept short, nonempty identifiers or messages at the application boundary. */
export function text(value: unknown, name: string, max = 16_000): string {
  requireValue(typeof value === 'string' && value.trim().length > 0 && value.length <= max,
    'INVALID_INPUT', `${name} must be nonempty text of at most ${max} characters.`);
  return value;
}
