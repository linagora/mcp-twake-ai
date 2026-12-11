import { rm, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { planEntries, type EntryAction } from './agents/entries.js';
import { AGENT_IDS, isAgentId, type AgentAdapter, type AgentId } from './agents/types.js';
import { COZY_KEYS, matrixKey, OIDC_REFRESH_KEY } from './grants.js';
import { openVault } from './vault.js';
import type { TwakeAiConfig } from './config.js';
import { gatewayFile, gatewayLog, gatewayStateFile, gatewayStopFile } from './gateway-clients.js';
import { prefixDir } from './installer.js';
import { journalFile } from './journal.js';
import type { AppPaths } from './paths.js';

/** For every agent mcp-twake-ai wrote into: removing its entries (wanted: none). */
export async function uninstallPlan(config: TwakeAiConfig, adapters: Record<AgentId, AgentAdapter>): Promise<{ adapter: AgentAdapter; owned: Record<string, string>; actions: EntryAction[] }[]> {
  const plans = [];
  for (const [agent, record] of Object.entries(config.agents ?? {})) {
    if (!isAgentId(agent) || Object.keys(record.entries).length === 0) continue;
    const adapter = adapters[agent];
    plans.push({ adapter, owned: record.entries, actions: planEntries(await adapter.read(), {}, record.entries) });
  }
  return plans;
}

/**
 * Removes the private prefix, the configuration, the secrets file, the cache and the journal; the Chat stores on request.
 * keepConfig: entries left in agents stay recorded, so that uninstall --force can still remove them.
 * keepGatewayState: a gateway that did not stop can still be stopped, by the token in its state.
 */
export async function removeFiles(paths: AppPaths, deleteChatStores: boolean, keepConfig = false, keepGatewayState = false): Promise<string[]> {
  // only what mcp-twake-ai put there: the cache or state folder may be shared (XDG_CACHE_HOME = XDG_DATA_HOME, TWAKE_AI_HOME=$HOME)
  // the gateway's clients go whatever is kept: nothing remains to let them in
  const targets = [
    prefixDir(paths),
    ...(keepConfig ? [] : [paths.configFile]),
    gatewayFile(paths),
    ...(keepGatewayState ? [] : [gatewayStateFile(paths)]),
    gatewayStopFile(paths),
    gatewayLog(paths),
    paths.vaultFile,
    paths.tokensDir,
    journalFile(paths),
    `${journalFile(paths)}.1`,
    paths.locksDir,
  ];
  if (deleteChatStores) targets.push(join(paths.dataDir, 'chat'));
  for (const target of targets) await rm(target, { recursive: true, force: true });
  // then its own folders, once empty
  for (const dir of [paths.cacheDir, paths.stateDir, paths.dataDir, paths.configDir]) await rmdir(dir).catch(() => undefined);
  return targets;
}

/** Without a readable configuration: deletes every secret mcp-twake-ai could have kept, in the keychain and in the file. */
export async function forgetSecrets(paths: AppPaths): Promise<void> {
  const keys = [OIDC_REFRESH_KEY, ...Object.values(COZY_KEYS), ...AGENT_IDS.flatMap((agent) => [matrixKey(agent, 'access_token'), matrixKey(agent, 'refresh_token')])];
  for (const kind of ['keyring', 'file'] as const) {
    try {
      const vault = await openVault(kind, paths);
      for (const key of keys) await vault.delete(key).catch(() => undefined);
    } catch {
      // that vault is not available on this computer
    }
  }
}
