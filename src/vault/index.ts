import { Entry } from '@napi-rs/keyring';

/** Secrets live only in the OS keyring. Scope is "global" or a repo id. */
const entry = (scope: string, name: string) => new Entry('devora-ai', `${scope}/${name}`);

export function setSecret(scope: string, name: string, value: string): void {
  entry(scope, name).setPassword(value);
}

export function getSecret(scope: string, name: string): string | undefined {
  return entry(scope, name).getPassword() ?? undefined;
}

export function removeSecret(scope: string, name: string): void {
  entry(scope, name).deletePassword();
}

export const API_KEY = 'ANTHROPIC_API_KEY';
export const apiKey = () => getSecret('global', API_KEY) ?? process.env[API_KEY];
