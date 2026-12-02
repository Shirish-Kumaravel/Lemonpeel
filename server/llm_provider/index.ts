import { loadConfig } from '../config.js';
import { createCiscoLlm } from './cisco.js';
import type { CallLlm } from './types.js';

let provider: CallLlm | undefined;

/** The rest of the repo calls this function and never imports a provider SDK. */
export const callLlm: CallLlm = async request => {
  provider ??= createCiscoLlm(loadConfig());
  return provider(request);
};
