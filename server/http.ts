import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AgentController } from './agent/controller.js';
import { AppError, object } from '../shared/errors.js';
import type { SessionView } from './types.js';

/** HTTP translates requests and responses; the controller owns the agent loop. */
type Controller = Pick<AgentController, 'chat' | 'approve' | 'getSession'>;
const MAX_BODY_BYTES = 64 * 1024;

/** Read a bounded JSON object without allowing large request bodies into session memory. */
async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const source = await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let tooLarge = false;

    request.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        reject(new AppError('BODY_TOO_LARGE', 'Request body must be at most 64 KiB.', 413));
      }
      if (!tooLarge) chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });

  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    throw new AppError('INVALID_JSON', 'Send a valid JSON request body.');
  }
  return object(value);
}

/** Every route returns JSON, including errors; session snapshots are never cached. */
function respond(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(body));
}

/** Expose the assignment's three endpoints through Node's built-in HTTP server. */
export function createHttpServer(controller: Controller) {
  return createServer(async (request, response) => {
    let sessionId: string | undefined;
    let approvalId: string | undefined;
    try {
      const path = new URL(request.url ?? '/', 'http://localhost').pathname;
      const sessionRoute = /^\/session\/([^/]+)$/.exec(path);

      if (request.method === 'GET' && sessionRoute) {
        try {
          sessionId = decodeURIComponent(sessionRoute[1]!);
        } catch {
          throw new AppError('INVALID_PATH', 'The session ID in the URL is invalid.');
        }
        respond(response, 200, controller.getSession(sessionId));
        return;
      }

      if (request.method === 'POST' && (path === '/chat' || path === '/approve')) {
        const body = await readBody(request);
        if (typeof body.sessionId === 'string') sessionId = body.sessionId;
        if (path === '/approve' && typeof body.approvalId === 'string') approvalId = body.approvalId;
        const result = path === '/chat' ? await controller.chat(body) : await controller.approve(body);
        respond(response, 200, result);
        return;
      }

      throw new AppError('NOT_FOUND', 'Use POST /chat, POST /approve, or GET /session/:id.', 404);
    } catch (cause) {
      const error = cause instanceof AppError
        ? cause
        : new AppError('INTERNAL_ERROR', 'An unexpected server error occurred.', 500);

      // Retain usable state when an action fails, so the terminal can show safe next actions.
      let state: Partial<SessionView> = {};
      if (sessionId) {
        try {
          state = controller.getSession(sessionId);
          // A later LLM failure must not hide the runner's committed outcome or attempt count.
          if (approvalId) state.operation = state.operations?.find(operation => operation.id === approvalId);
        } catch { /* An unknown session has no snapshot. */ }
      }
      respond(response, error.status, { ...state, error: { code: error.code, message: error.message } });
    }
  });
}
