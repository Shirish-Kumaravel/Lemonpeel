import { config as loadEnv } from 'dotenv';
import { AppError } from './errors.js';

// Explicit shell settings take precedence over the root .env file.
loadEnv({ quiet: true });

/** Parse numeric settings once and reject invalid values early. */
export function positiveNumber(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = Number(env[name]?.trim() || fallback);
  if (!Number.isFinite(value) || value <= 0) {
    throw new AppError('CONFIGURATION_ERROR', `${name} must be a positive number.`, 503);
  }
  return value;
}

/** Client and server use the same validated localhost port. */
export function loadPort(env: NodeJS.ProcessEnv = process.env): number {
  const port = positiveNumber(env, 'PORT', 3000);
  if (!Number.isInteger(port) || port > 65535) {
    throw new AppError('CONFIGURATION_ERROR', 'PORT must be an integer between 1 and 65535.', 503);
  }
  return port;
}

