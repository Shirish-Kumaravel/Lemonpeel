import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { loadPort } from '../shared/config.js';
import { AppError } from '../shared/errors.js';
import type { SessionView } from '../shared/types.js';

/** Wrap prompts and questions to the terminal width, retaining readable paragraph breaks. */
function wrap(value: string, indent = ''): string {
  const width = Math.max(12, Math.min(stdout.columns || 88, 88) - indent.length);
  return value.split('\n').flatMap(paragraph => {
    const lines: string[] = [];
    let line = '';
    for (let word of paragraph.trim().split(/\s+/)) {
      if (line && line.length + word.length + 1 > width) { lines.push(line); line = ''; }
      while (word.length > width) { lines.push(word.slice(0, width)); word = word.slice(width); }
      line += `${line ? ' ' : ''}${word}`;
    }
    lines.push(line);
    return lines.map(item => `${indent}${item}`);
  }).join('\n');
}

/** Show the agent's reply and paid gate; status summaries are requested through chat. */
function display(view: SessionView): void {
  const operation = view.operation;
  if (operation && operation.attempts > 0) {
    const attempts = `${operation.attempts} attempt${operation.attempts === 1 ? '' : 's'}`;
    if (operation.status === 'succeeded') console.log(`The run completed in ${attempts}.`);
    else if (operation.status === 'failed') console.log(`The run failed after ${attempts}.`);
  }

  if (view.approvalId) {
    console.log('\nTool: run_node');
    const node = view.canvas.find(item => item.id === view.nodeId);
    if (node) {
      console.log(`\n${node.type === 'image' ? 'Image' : 'Video'} prompt`);
      console.log(wrap(node.prompt, '   '));
    }
    // Paid decisions show backend-owned numbers, independently of the agent's wording.
    if (typeof view.cost === 'number') {
      console.log(`\nAvailable: ${view.credits} credits`);
      console.log(`This run: ${view.cost} credits`);
      console.log(`After success: ${view.credits - view.cost} credits`);
    }
    console.log('\nUp to two automatic retries are included in this cost.');
    console.log('\n1. Approve');
    console.log('2. Decline');
  }

  console.log(`\n${wrap(view.message)}`);
}

/** Recognize a session snapshot, including snapshots carried by HTTP error replies. */
function isView(value: unknown): value is SessionView {
  const item = value as Partial<SessionView> | null;
  return !!item && typeof item.sessionId === 'string'
    && typeof item.status === 'string'
    && Array.isArray(item.canvas) && typeof item.credits === 'number' && typeof item.reserved === 'number';
}

/** Run one interactive client; an optional argument reconnects to a known session. */
async function main(): Promise<void> {
  const baseUrl = `http://localhost:${loadPort()}`;
  const terminal = createInterface({ input: stdin, output: stdout });
  const sessionId = process.argv[2] || randomUUID();
  let exiting = false;

  /** Treat EOF and the explicit exit command as a clean local client exit. */
  async function ask(prompt: string): Promise<string> {
    try {
      const answer = (await terminal.question(prompt)).trim();
      if (answer.toLowerCase() === 'exit') exiting = true;
      return answer;
    } catch {
      exiting = true;
      return 'exit';
    }
  }

  /** A node decision accepts only numbered controls; invalid input never reaches the agent. */
  async function askNodeDecision(): Promise<boolean | undefined> {
    while (!exiting) {
      const choice = await ask('\nEnter 1 or 2: ');
      if (exiting) return;
      if (choice === '1') return true;
      if (choice === '2') return false;
      console.log('Please enter 1 to approve or 2 to decline.');
    }
  }

  /** Read a response without printing while an in-flight request's spinner may be active. */
  async function request(path: string, body?: unknown): Promise<unknown> {
    const response = await fetch(`${baseUrl}${path}`, body === undefined ? undefined : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return response.json();
  }

  /** Report readable HTTP errors and preserve any current session snapshot they include. */
  function readReply(result: unknown): SessionView | undefined {
    const error = (result as { error?: { message?: string } })?.error;
    if (error?.message) console.log(`\n${error.message}`);
    return isView(result) ? result : undefined;
  }

  /** Recover by inspecting the same session; never silently resubmit a paid request. */
  async function inspectUntilConnected(): Promise<SessionView | undefined> {
    while (!exiting) {
      try { return readReply(await request(`/session/${encodeURIComponent(sessionId)}`)); }
      catch {
        console.log('\nCannot reach the backend. Start it with npm start in another terminal.');
        console.log('Press Enter to check this session again, or type exit to leave.');
        await ask('\n> ');
      }
    }
    return undefined;
  }

  /** Show temporary activity only on a terminal, clearing it before any response or error. */
  async function send(path: string, body: unknown): Promise<SessionView | undefined> {
    const frames = ['|', '/', '-', '\\'];
    let frame = 0;
    let spinner: ReturnType<typeof setInterval> | undefined;
    if (stdout.isTTY) {
      const draw = () => stdout.write(`\r${frames[frame++ % frames.length]} Working`);
      draw();
      spinner = setInterval(draw, 150);
    }

    /** Cleanup is idempotent because normal replies, failures and finally all pass through it. */
    function stopSpinner(): void {
      if (!spinner) return;
      clearInterval(spinner);
      spinner = undefined;
      stdout.write(`\r${' '.repeat(9)}\r`);
    }

    try {
      const result = await request(path, body);
      stopSpinner();
      return readReply(result);
    } catch {
      stopSpinner();
      console.log('\nThe connection was interrupted. Checking the session before continuing.');
      return await inspectUntilConnected();
    } finally {
      stopSpinner();
    }
  }

  console.log(`LemonPeel terminal | Session: ${sessionId}`);
  console.log('Describe what you want and reply naturally as we go. Type exit to leave.');
  let view: SessionView | undefined;
  let firstPrompt = true;

  try {
    if (process.argv[2]) view = await inspectUntilConnected();
    while (!exiting) {
      // Read-only inspection can follow an operation that outlived its original connection.
      if (view?.status === 'processing') {
        await delay(1000);
        view = await inspectUntilConnected();
        continue;
      }

      if (view) display(view);
      if (view?.approvalId) {
        const approve = await askNodeDecision();
        if (approve === undefined) break;
        // The number maps straight to a gate decision without model interpretation.
        view = await send('/approve', { sessionId, approvalId: view.approvalId, approve });
        continue;
      }
      const message = await ask(firstPrompt ? '\nWhat would you like to create?\n> ' : '\n> ');
      firstPrompt = false;
      if (exiting) break;
      if (!message) continue;

      // All proposals, changes and go-aheads are ordinary conversation.
      view = await send('/chat', { sessionId, message });
    }
  } finally {
    terminal.close();
  }
}

main().catch(error => {
  console.error(error instanceof AppError ? error.message : 'The terminal client stopped unexpectedly. Reconnect using the printed session ID.');
  process.exitCode = 1;
});
