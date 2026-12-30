/**
 * Cedar (https://github.com/hanneshapke/cedar) in the guided setup. It starts no server and reaches them over HTTP only:
 * it gets the Twake.ai services from the gateway. Its settings hold its secrets, so setup writes nothing there and says
 * what to enter.
 */
import { cedarConfig, isDirectory, pathOf, type Place } from './agents/locations.js';
import type { ServiceId } from './broker.js';
import { GATEWAY_AUDIENCE, gatewayAnswers, loadGatewayClients, mayWriteTo } from './gateway-clients.js';
import { serviceInstalled, type ServicePlace } from './gateway-service.js';
import { t, type Lang } from './i18n.js';
import type { AppPaths } from './paths.js';

/** The client id suggested for Cedar, as `twake-ai-agents` is mcp-twake-ai's own: an administrator may have chosen another. */
export const CEDAR_CLIENT_ID = 'twake-cedar-mcp';

/** Whether Cedar's app has run on this computer. */
export const cedarDetected = (place: Place): Promise<boolean> => isDirectory(pathOf(place).dirname(cedarConfig(place)));

/**
 * The client id to suggest: the one Cedar was allowed with before, when its name says so. A damaged list of clients is
 * the plan's to report, and only once Cedar is chosen: the other agents do not need it.
 */
export async function suggestedCedarClient(paths: AppPaths): Promise<string> {
  const allowed = await loadGatewayClients(paths).catch(() => ({}));
  return Object.keys(allowed).find((clientId) => /cedar/i.test(clientId)) ?? CEDAR_CLIENT_ID;
}

/** What setup will do for Cedar, laid out as the agents' plans. */
export async function cedarPlan(lang: Lang, clientId: string, services: ServiceId[], url: string, place: ServicePlace): Promise<string> {
  const allowed = (await loadGatewayClients(place.paths))[clientId];
  const before = allowed?.services;
  const same = before !== undefined && before.length === services.length && services.every((service) => before.includes(service));
  const line = (symbol: string, name: string, words: string) => `  ${symbol} ${name.padEnd(16)} ${words}\n`;
  const gateway = (await serviceInstalled(place)) ? line('~', t(lang, 'cedarGateway'), t(lang, 'cedarGatewayRestarts')) : line('+', t(lang, 'cedarGateway'), t(lang, 'cedarGatewayStarts'));
  const lists = { services: services.join(', '), before: before?.join(', ') ?? '' };
  // setup gives no right to write: it says what the client keeps of it, and what goes with a service left out
  const kept = mayWriteTo(allowed, services);
  const lost = mayWriteTo(allowed).filter((service) => !kept.includes(service));
  const writes = `${kept.length > 0 ? t(lang, 'cedarStillWrites', { services: kept.join(', ') }) : ''}${lost.length > 0 ? t(lang, 'cedarNoLongerWrites', { services: lost.join(', ') }) : ''}`;
  const client =
    before === undefined
      ? line('+', clientId, t(lang, 'cedarMayRead', lists))
      : same
        ? line('=', clientId, t(lang, 'cedarMayReadAlready', lists) + writes)
        : line('~', clientId, t(lang, 'cedarMayReadInstead', lists) + writes);
  return `Cedar (${url})\n${gateway}${client}`;
}

/** Whether the gateway answers, which is all Cedar needs from this computer: a line of setup's checks. */
export async function cedarCheck(lang: Lang, url: string, fetchFn: typeof fetch): Promise<{ ok: boolean; line: string }> {
  const ok = await gatewayAnswers(new URL(url).origin, fetchFn);
  return { ok, line: `${ok ? '✓' : '✗'} Cedar · ${t(lang, ok ? 'cedarAnswered' : 'cedarUnanswered', { address: url })}` };
}

/** What the user does in Cedar, whose app is on this computer or not, and what its client needs at the identity provider. */
export async function cedarSettings(lang: Lang, server: { url: string; clientId: string; issuer: string }, place: Place): Promise<string> {
  const app = (await cedarDetected(place)) ? [t(lang, 'cedarReachApp', { config: cedarConfig(place) })] : [];
  return [t(lang, 'cedarReach'), ...app, t(lang, 'cedarServer', server), t(lang, 'cedarProvider', { audience: GATEWAY_AUDIENCE })].join('\n');
}
