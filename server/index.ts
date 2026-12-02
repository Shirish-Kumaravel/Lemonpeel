import { AgentController } from './agent/controller.js';
import { loadPort } from '../shared/config.js';
import { AppError } from '../shared/errors.js';
import { createHttpServer } from './http.js';
import { callLlm } from './llm_provider/index.js';

/** Start the local backend; credentials are checked lazily on the first model request. */
function main(): void {
  let port: number;
  try { port = loadPort(); }
  catch (error) {
    console.error(error instanceof AppError ? error.message : 'The backend configuration is invalid.');
    process.exitCode = 1;
    return;
  }

  const server = createHttpServer(new AgentController({ callLlm }));
  server.on('error', () => {
    console.error(`Could not start the backend on port ${port}. Check whether it is already in use.`);
    process.exitCode = 1;
  });
  server.listen(port, 'localhost', () => console.log(`LemonPeel backend: http://localhost:${port}`));

  // Let an in-flight operation finish instead of abandoning its credit reservation.
  process.once('SIGINT', () => server.close());
  process.once('SIGTERM', () => server.close());
}

main();
