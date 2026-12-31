import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { readPrivateJson, writePrivateFile } from './files.js';
import type { AppPaths } from './paths.js';

export interface CachedToken {
  accessToken: string;
  /** epoch seconds */
  expiresAt: number;
}

/** How long a refused renewal is not asked for again, by any process. Short: a refusal that was not final then costs little. */
const REFUSAL_TTL_S = 30;

/** What the file of a grant holds in place of a token once its renewal was refused. */
interface Refusal {
  /** what the user was told: no secret */
  refused: string;
  /** epoch seconds */
  until: number;
}

const file = (paths: AppPaths, grant: string) => join(paths.tokensDir, `${grant}.json`);

/** What the file of a grant holds; `undefined` when missing or unreadable (the caller then refreshes). */
async function read(paths: AppPaths, grant: string): Promise<Partial<CachedToken & Refusal> | undefined> {
  try {
    return (await readPrivateJson(file(paths, grant))) as Partial<CachedToken & Refusal> | undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** The cached access token of a grant, if there is one. */
export async function readCachedToken(paths: AppPaths, grant: string): Promise<CachedToken | undefined> {
  const token = await read(paths, grant);
  return typeof token?.accessToken === 'string' && typeof token.expiresAt === 'number'
    ? { accessToken: token.accessToken, expiresAt: token.expiresAt }
    : undefined;
}

export async function writeCachedToken(paths: AppPaths, grant: string, token: CachedToken): Promise<void> {
  await writePrivateFile(file(paths, grant), JSON.stringify(token));
}

/** What the user was told when the renewal of a grant was refused, for REFUSAL_TTL_S: then it is worth asking again. */
export async function readRefusal(paths: AppPaths, grant: string, now: number): Promise<string | undefined> {
  const refusal = await read(paths, grant);
  // an end further ahead than that was written before the clock was set back
  return typeof refusal?.refused === 'string' && typeof refusal.until === 'number' && refusal.until > now && refusal.until <= now + REFUSAL_TTL_S
    ? refusal.refused
    : undefined;
}

/** Replaces the cached token of a grant by the refusal of its renewal, until a sign-in or a renewal gives another. */
export async function writeRefusal(paths: AppPaths, grant: string, message: string, now: number): Promise<void> {
  await writePrivateFile(file(paths, grant), JSON.stringify({ refused: message, until: now + REFUSAL_TTL_S } satisfies Refusal));
}

export async function deleteCachedToken(paths: AppPaths, grant: string): Promise<void> {
  await rm(file(paths, grant), { force: true });
}
