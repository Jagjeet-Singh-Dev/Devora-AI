import * as prompts from '@clack/prompts';
import { Stopped } from '../orchestrator/context.js';
import type { Ui } from '../ui.js';

/** Strips terminal escape sequences, so file or command content cannot disguise an approval screen. */
export const printable = (text: string) => text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');

function answered<T>(value: T): Exclude<T, symbol> {
  if (prompts.isCancel(value)) throw new Stopped('Cancelled.');
  return value as Exclude<T, symbol>;
}

export const terminalUi: Ui = {
  info: (message) => prompts.log.info(printable(message)),
  show: (title, body) => {
    prompts.log.step(printable(title));
    console.log(printable(body));
  },
  confirm: async (question) => answered(await prompts.confirm({ message: printable(question), initialValue: false })),
  select: async <T extends string>(question: string, options: { value: T; label: string }[]) =>
    answered(await prompts.select({ message: question, options: options as any })) as T,
  text: async (question) => (answered(await prompts.text({ message: printable(question), defaultValue: '' })) ?? '').trim(),
};
