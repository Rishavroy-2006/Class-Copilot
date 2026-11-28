import fs from 'fs';
import path from 'path';

/**
 * Reads a server-only environment variable, falling back to the root ../.env
 * file during local development when dashboard/ runs as a subdirectory.
 */
export function getServerEnv(key: string): string | undefined {
  if (process.env[key]) return process.env[key];
  try {
    const envPath = path.resolve(process.cwd(), '../.env');
    if (fs.existsSync(envPath)) {
      const content = fs.readFileSync(envPath, 'utf-8');
      const match = content.match(new RegExp(`^${key}=(.*)$`, 'm'));
      if (match) return match[1].trim();
    }
  } catch {
    // Ignore filesystem errors in serverless environments
  }
  return undefined;
}
