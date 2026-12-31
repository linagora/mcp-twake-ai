/**
 * The few tools that write through the gateway (linagora/mcp-twake-ai#75), for a client the user allowed to write.
 *
 * Before a write, a server asks the user to approve a text, which says what the arguments do not: whom a reply goes to,
 * the date of "tomorrow". A client of the gateway cannot be asked, so it gets that text first, from the tool's preview,
 * and gives it back with the call: the user approves both together. The gateway then says yes to the server only when it
 * asks for the same text. It keeps nothing in between, as the approval may come hours later.
 *
 * Light on purpose, as gateway-clients.ts: the commands read it without loading the gateway's server.
 */
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { ServiceId } from './broker.js';
import { serviceEnvPrefix } from './catalog.js';

/** What a client allowed to write to a service may do there: nothing else, and nothing that deletes. */
export const GATEWAY_WRITES: Partial<Record<ServiceId, { previewed: string[]; direct: string[] }>> = {
  // direct: sends nothing, so the server is told not to ask
  mail: { previewed: ['send_email', 'reply_email'], direct: ['add_label', 'create_draft', 'reply_draft'] },
  dav: { previewed: ['create_event'], direct: [] },
};
export const WRITABLE_SERVICES = Object.keys(GATEWAY_WRITES) as ServiceId[];
/** The tools of a service that write through the gateway, without their previews. */
export const writeTools = (service: ServiceId): string[] => [...(GATEWAY_WRITES[service]?.previewed ?? []), ...(GATEWAY_WRITES[service]?.direct ?? [])];

/**
 * How a server asks for approval behind the gateway, whatever the user set for their agents: one that does not ask would
 * act on a preview.
 */
export function gatewayApproval(service: ServiceId): Record<string, string> {
  const writes = GATEWAY_WRITES[service];
  if (!writes) return {};
  const prefix = serviceEnvPrefix(service);
  return { [`${prefix}APPROVAL`]: 'elicit', [`${prefix}APPROVAL_EXEMPT`]: writes.direct.join(',') };
}

const PREVIEW = 'preview_';

export interface GatewayWrite {
  /** the server's tool */
  tool: string;
  /** preview: says what the tool would do; after-preview: does it, when it is what the preview said; direct: does it */
  how: 'preview' | 'after-preview' | 'direct';
}

/** The preview tool of a tool, as named to the client: `mail_preview_send_email` for `mail_send_email`. */
export const previewName = (asked: string, tool: string) => asked.slice(0, asked.length - tool.length) + PREVIEW + tool;

/** What this name is among the tools of a service that write; undefined for any other tool. */
export function gatewayWrite(service: ServiceId, name: string): GatewayWrite | undefined {
  const { previewed = [], direct = [] } = GATEWAY_WRITES[service] ?? {};
  if (direct.includes(name)) return { tool: name, how: 'direct' };
  if (previewed.includes(name)) return { tool: name, how: 'after-preview' };
  const tool = name.startsWith(PREVIEW) ? name.slice(PREVIEW.length) : '';
  return previewed.includes(tool) ? { tool, how: 'preview' } : undefined;
}

/**
 * What the tools that write do not take through the gateway: a file of this computer; HTML, so that an email is made from
 * the very text the user approves; a batch, approved once for several writes; and what leaves the signature or the quoted
 * original out: a model did so by mistake, and a draft is saved without the user's approval.
 */
const LEFT_OUT = ['attachments', 'htmlBody', 'batchId', 'signature', 'quote'];

/**
 * The tools a client sees of a service, from all those its server lists: the ones annotated `readOnlyHint: true` (a tool
 * without annotation counts as a write), then, for a client that may write there, the ones above. `prefix` comes before
 * each name.
 */
export function servedTools(service: ServiceId, all: Tool[], writes: boolean, prefix = ''): Tool[] {
  const reading = all.filter((tool) => tool.annotations?.readOnlyHint === true).map((tool) => ({ ...tool, name: prefix + tool.name }));
  if (!writes) return reading;
  const writing = all.flatMap((tool): Tool[] => {
    const write = gatewayWrite(service, tool.name);
    if (!write) return [];
    const given = tool.inputSchema.properties ?? {};
    const properties = Object.fromEntries(Object.entries(given).filter(([name]) => !LEFT_OUT.includes(name)));
    const inputSchema = { ...tool.inputSchema, properties };
    const name = prefix + tool.name;
    // the server's own words may offer HTML
    const description = `${tool.description ?? ''}${'htmlBody' in given ? ' Through the gateway, write `body` only: HTML of your own is refused.' : ''}`.trim();
    if (write.how === 'direct') return [{ ...tool, name, description, inputSchema }];
    const first = previewName(name, tool.name);
    const preview = {
      type: 'string',
      description: `The answer of ${first} for these same arguments, unchanged. The user approves it with the call; nothing is done when it is no longer what ${name} would do.`,
    };
    return [
      {
        name: first,
        description: `Says exactly what ${name} would do with these arguments, and does nothing. Call it first, then ${name} with the same arguments and this answer as \`preview\`.`,
        inputSchema,
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      {
        ...tool,
        name,
        description: `${description} Call ${first} first: its answer goes in \`preview\`.`.trim(),
        inputSchema: { ...inputSchema, properties: { ...properties, preview }, required: [...(tool.inputSchema.required ?? []), 'preview'] },
      },
    ];
  });
  return [...reading, ...writing];
}

/** What the gateway reads of a folder, among those `list_mailboxes` gives. */
export interface Folder {
  id: string;
  name: string;
  parentId?: string | null;
  role?: string | null;
}

/** Folders of the mail server itself (Apache James) whose role mcp-twake-mail 7.0.0 does not say, as if the user made them. */
const SYSTEM_FOLDERS = ['Outbox', 'Templates', 'Restored-Messages'];

/** Whether the user made this folder. */
export const isOwnFolder = ({ name, parentId, role }: Folder): boolean => !role && !(!parentId && SYSTEM_FOLDERS.includes(name));

/** From this length, a text of the call is named in its preview, not repeated: the call shows it in full. */
const LONG_TEXT = 80;

/**
 * Characters that show as nothing, or change how the text around them reads: controls, marks that turn it over. And half
 * an emoji, left by a server that cuts a text there: it makes the whole answer unreadable to some clients. The joiners
 * and the variation selectors stay: emoji are made with them.
 */
const UNSEEN = /(?![\n\t\u200c\u200d\ufe00-\ufe0f])[\p{Cs}\p{Cc}\p{DI}]/gu;

/** A blank that could push the rest of a text out of the user's sight: more than one empty line, or a long row of spaces. */
const LONG_BLANK = /\s{9,}|\n(?:[^\S\n]*\n){2,}/g;

const withPlainLines = (text: string): string => text.replace(/\r\n?/g, '\n').trim();

/**
 * The preview: what the server asks the user to approve, without its last line (a reference, new each time) and without
 * the long texts of the call. Others chose some of it, the name of a sender for one: it keeps no unseen character and no
 * long blank.
 */
export function previewText(question: string, args: Record<string, unknown>): string {
  let text = withPlainLines(question).replace(/\n\n[^\n]*\b[0-9a-f]{6}\b[^\n]*$/, '').trim();
  const long = Object.entries(args)
    .map(([name, value]) => ({ name, value: typeof value === 'string' ? withPlainLines(value) : '' }))
    .filter(({ value }) => value.length > LONG_TEXT)
    // the longest first: one text may hold another, and the arguments come in any order
    .sort((a, b) => b.value.length - a.value.length);
  for (const { name, value } of long) {
    const shown = shownIn(text, value);
    if (shown) text = `${text.slice(0, shown.at)}[${name}, as in this call]${shown.more}${text.slice(shown.at + shown.length)}`;
  }
  return text.replace(UNSEEN, '\u{fffd}').replace(LONG_BLANK, '\n\n');
}

/**
 * Where the question shows a text of the call: whole, or its beginning, then `… (+120)` for the characters left out
 * (mcp-twake-mail shows 3,000 of them). `more` keeps the count of those the call does not have, a signature for one.
 * Found once only: a text made to repeat other lines of the question would hide them.
 */
function shownIn(text: string, value: string): { at: number; length: number; more: string } | undefined {
  if (text.split(value).length === 2) return { at: text.indexOf(value), length: value.length, more: '' };
  const beginning = value.slice(0, LONG_TEXT);
  if (text.split(beginning).length !== 2) return undefined;
  const at = text.indexOf(beginning);
  let length = beginning.length;
  while (length < value.length && text[at + length] === value[length]) length++;
  const cut = /^… \(\+(\d+)\)/.exec(text.slice(at + length));
  const more = cut ? Number(cut[1]) - (value.length - length) : -1;
  if (!cut || more < 0) return undefined;
  return { at, length: length + cut[0].length, more: more > 0 ? `… (+${more})` : '' };
}

/**
 * Whether a call gives back this preview: spaces and line ends aside, which a client may lay out its own way. A longer
 * one is not it: the user reads it in the call, where the blanks added to it could push a line out of their sight.
 */
export function samePreview(preview: string, given: string): boolean {
  const flat = (text: string) => text.replace(/\s+/g, ' ').trim();
  const lines = withPlainLines(given).split('\n').map((line) => line.trimEnd());
  return flat(preview) === flat(given) && lines.join('\n').length <= preview.length;
}
