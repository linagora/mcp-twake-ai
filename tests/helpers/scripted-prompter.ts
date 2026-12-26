import { SetupCancelled, type Prompter } from '../../src/prompter.js';

export const CANCEL = Symbol('cancel');

/**
 * Answers the questions in order; CANCEL acts as Escape. Records the questions asked, the notes shown, the choices
 * offered, and what was already ticked or typed.
 */
export function scriptedPrompter(
  answers: unknown[],
): Prompter & { asked: string[]; shown: string[]; offered: Record<string, unknown[]>; suggested: Record<string, unknown> } {
  const queue = [...answers];
  const asked: string[] = [];
  const shown: string[] = [];
  const offered: Record<string, unknown[]> = {};
  const suggested: Record<string, unknown> = {};
  const next = <T>(message: string): T => {
    asked.push(message);
    if (queue.length === 0) throw new Error(`no scripted answer for: ${message}`);
    const answer = queue.shift();
    if (answer === CANCEL) throw new SetupCancelled();
    return answer as T;
  };
  return {
    asked,
    shown,
    offered,
    suggested,
    intro: (title) => void shown.push(title),
    note: (message, title) => void shown.push(title ? `${title}: ${message}` : message),
    outro: (message) => void shown.push(message),
    text: async (o) => {
      suggested[o.message] = o.initialValue;
      const value = next<string>(o.message);
      const problem = o.validate?.(value);
      if (problem) throw new Error(`scripted answer "${value}" is invalid: ${problem}`);
      return value;
    },
    confirm: async (o) => next<boolean>(o.message),
    multiselect: async (o) => {
      offered[o.message] = o.options.map((option) => option.value);
      suggested[o.message] = o.initialValues;
      return next(o.message);
    },
  };
}
