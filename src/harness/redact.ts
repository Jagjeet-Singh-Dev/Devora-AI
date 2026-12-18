const PATTERNS = [/sk-ant-[\w-]{10,}/g, /gh[pousr]_\w{20,}/g, /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g];

export function redact(text: string, secrets: string[] = []): string {
  let out = text;
  for (const value of secrets) if (value.length >= 4) out = out.split(value).join('[REDACTED]');
  for (const pattern of PATTERNS) out = out.replace(pattern, '[REDACTED]');
  return out;
}
