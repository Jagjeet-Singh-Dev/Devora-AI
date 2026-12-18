import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';

const SECRET_NAMES = [
  /^\.env/i, /\.env$/i, /\.(pem|key|p12|pfx|keystore|jks|ppk|gpg|asc)$/i, /^service[-_]?account.*\.json$/i, /^id_(rsa|dsa|ecdsa|ed25519)/i,
  /^auth\.json$/i, /^\.credentials\.json$/i, /^credentials(\.|$)/i, /^secrets?\.(json|ya?ml|php|ini|toml)$/i,
  /^wp-config\.php$/i, /^\.(npmrc|netrc|htpasswd|pgpass)$/i,
];

export const isSecretPath = (file: string) => SECRET_NAMES.some((re) => re.test(path.basename(file)));

/** Follows symlinks on the part of the path that exists, so links cannot escape. */
function realpath(target: string): string {
  if (existsSync(target)) return realpathSync(target);
  const parent = path.dirname(target);
  return parent === target ? target : path.join(realpath(parent), path.basename(target));
}

/** Returns the repo-relative path, or throws with the reason it is not allowed. */
export function checkPath(root: string, file: string, mode: 'read' | 'write'): string {
  const absolute = path.resolve(root, file);
  const real = realpath(absolute);
  const relative = path.relative(realpathSync(root), real);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`${file} is outside the repository`);
  }
  if (isSecretPath(real) || isSecretPath(absolute)) throw new Error(`${file} is a secret file and is blocked`);
  const parts = relative.split(path.sep);
  if (mode === 'write' && parts.includes('.git')) throw new Error('.git is never writable');
  if (mode === 'write' && parts.includes('.devora')) throw new Error('.devora holds your rules and is never writable');
  return relative;
}
