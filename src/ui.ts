/** Everything that needs the user goes through this, so tests can fake it. */
export interface Ui {
  info(message: string): void;
  show(title: string, body: string): void;
  confirm(question: string): Promise<boolean>;
  select<T extends string>(question: string, options: { value: T; label: string }[]): Promise<T>;
  text(question: string): Promise<string>;
}
