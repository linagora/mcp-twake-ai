import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const sdk = (module: string) => pathToFileURL(join(fileURLToPath(new URL('../../node_modules/@modelcontextprotocol/sdk/dist/esm/', import.meta.url)), module)).href;

/**
 * Both mcp-twake-mail and mcp-twake-dav, as far as a write goes: the same tools, and the user's approval asked before it,
 * unless the environment says not to. What the arguments do not say (whom a reply goes to, the day "tomorrow" is) comes
 * from the file FAKE_ACCOUNT, read at each call; each call of a tool that writes adds a line to FAKE_CALLS, and each
 * write one to FAKE_WRITES.
 */
const FAKE_APPROVING_MCP = `import { appendFileSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { McpServer } from '${sdk('server/mcp.js')}';
import { StdioServerTransport } from '${sdk('server/stdio.js')}';
import { z } from '${pathToFileURL(fileURLToPath(new URL('../../node_modules/zod/index.js', import.meta.url))).href}';

const mcp = new McpServer({ name: 'fake', version: '1' });
const text = (value, isError) => ({ content: [{ type: 'text', text: value }], ...(isError ? { isError } : {}) });
/** Read again when a test is writing it. */
function account() {
  for (;;) {
    try {
      return JSON.parse(readFileSync(process.env.FAKE_ACCOUNT, 'utf8'));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms ?? 0));
const exempt = (process.env.JMAP_APPROVAL_EXEMPT ?? '').split(',');
const READS = { readOnlyHint: true };
const WRITES = { readOnlyHint: false, destructiveHint: false };
const ask = async (message) => (await mcp.server.elicitInput({ message, requestedSchema: { type: 'object', properties: {} } })).action;

/** The write, once the user said yes to these lines. */
async function gated(tool, mode, lines, args) {
  appendFileSync(process.env.FAKE_CALLS, tool + '\\n');
  const now = account();
  await pause(now.askAfterMs);
  while (account().held) await pause(20);
  if (mode !== 'client' && !exempt.includes(tool) && !now.neverAsks) {
    const ref = randomBytes(3).toString('hex');
    const message = [...lines, '', 'Ref. ' + ref + ' · Accept to do it now, refuse to cancel.'].join('\\n');
    const action = await ask(message);
    if (action !== 'accept') return text('Not done: the user refused this action (' + action + ').');
    if (now.asksTwice) return text('Asked again: ' + (await ask(message)));
  }
  appendFileSync(process.env.FAKE_WRITES, JSON.stringify({ tool, args, lines }) + '\\n');
  if (now.diesOnce) process.exit(1);
  return text(tool + ' done');
}
const mail = (tool, lines, args) => gated(tool, process.env.JMAP_APPROVAL, lines, args);
const body = { body: z.string().optional(), htmlBody: z.string().optional(), attachments: z.array(z.string()).optional(), batchId: z.string().optional(), signature: z.boolean().optional(), quote: z.boolean().optional() };
/** The text as the question shows it: its beginning, when it is long. */
const shown = (value = '') => 'Text: ' + (value.length > 3000 ? value.slice(0, 3000) + '… (+' + (value.length - 3000) + ')' : value);

mcp.registerTool('get_email', { annotations: READS }, async () => text(account().asksToRead ? await ask('Read it?') : 'an e-mail'));
mcp.registerTool('list_mailboxes', { annotations: READS }, async () => {
  if (account().noFolders) return text('The mail server does not answer.', true);
  const folder = (id, name, role = null, parentId = null) => ({ id, name, role, parentId });
  // as mcp-twake-mail 7.0.0 gives them: the server's own Outbox has no role
  return text(JSON.stringify([folder('inbox', 'INBOX', 'inbox'), folder('trash', 'Trash', 'trash'), folder('outbox', 'Outbox'), folder('todo', 'To do'), folder('models', 'Templates', null, 'todo')]));
});
mcp.registerTool('send_email', { description: 'Sends an e-mail.', inputSchema: { to: z.array(z.string()), subject: z.string(), ...body }, annotations: WRITES }, async (args) => {
  if (args.to.length === 0) return text('No recipient.', true);
  return mail('send_email', ['Twake Mail: Send an e-mail', 'To: ' + args.to.join(', '), 'Subject: ' + args.subject, shown(args.body)], args);
});
mcp.registerTool('reply_email', { description: 'Answers an e-mail.', inputSchema: { originalEmailId: z.string(), ...body }, annotations: WRITES }, async (args) =>
  mail('reply_email', ['Twake Mail: Send a reply', 'From: Jane DOE <jdoe@example.com>', 'To: ' + account().replyTo, 'Subject: Re: Budget', shown(args.body)], args));
mcp.registerTool('add_label', { inputSchema: { emailId: z.string(), mailboxId: z.string() }, annotations: WRITES }, async (args) => mail('add_label', ['Twake Mail: Add a label'], args));
mcp.registerTool('create_draft', { description: 'Saves a draft: pass htmlBody for rich formatting.', inputSchema: { subject: z.string(), ...body }, annotations: WRITES }, async (args) => mail('create_draft', ['Twake Mail: Create a draft'], args));
mcp.registerTool('reply_draft', { inputSchema: { originalEmailId: z.string(), ...body }, annotations: WRITES }, async (args) => mail('reply_draft', ['Twake Mail: Create a reply draft'], args));
mcp.registerTool('delete_email', { inputSchema: { emailId: z.string() }, annotations: { readOnlyHint: false, destructiveHint: true } }, async (args) => mail('delete_email', ['Twake Mail: Move to the trash'], args));
mcp.registerTool('create_event', { description: 'Creates an event.', inputSchema: { title: z.string(), start: z.string() }, annotations: WRITES }, async (args) =>
  gated('create_event', process.env.DAV_APPROVAL, ['Twake Calendar: Create an event', 'Title: ' + args.title, 'When: ' + args.start.replace('tomorrow', account().tomorrow)], args));
await mcp.connect(new StdioServerTransport());
`;

export interface FakeAccount {
  /** whom a reply goes to */
  replyTo: string;
  /** the day "tomorrow" is */
  tomorrow: string;
  /** the server waits this long before it asks */
  askAfterMs?: number;
  /** the server asks only once this is over */
  held?: boolean;
  /** the server writes without asking */
  neverAsks?: boolean;
  /** the server asks once more after a yes, and answers what it was told */
  asksTwice?: boolean;
  /** the server asks before it reads, and answers what it was told */
  asksToRead?: boolean;
  /** the server cannot list the folders */
  noFolders?: boolean;
  /** the server stops right after its next write, before it answers */
  diesOnce?: boolean;
}

/** The fake server in `dir`, the account it reads, the calls it got and what it wrote. */
export async function approvingMcp(dir: string) {
  const server = join(dir, 'approving.mjs');
  const files = { FAKE_ACCOUNT: join(dir, 'account.json'), FAKE_CALLS: join(dir, 'calls.txt'), FAKE_WRITES: join(dir, 'writes.jsonl') };
  await writeFile(server, FAKE_APPROVING_MCP);
  await writeFile(files.FAKE_CALLS, '');
  await writeFile(files.FAKE_WRITES, '');
  const account = (now: Partial<FakeAccount> = {}) => writeFile(files.FAKE_ACCOUNT, JSON.stringify({ replyTo: 'Bob <bob@example.com>', tomorrow: '2027-01-13', ...now }));
  await account();
  return {
    server,
    env: files,
    /** replaces what the account is, the rest as at first */
    account,
    /** the tools that write it was asked to run, previews included */
    received: async () => (await readFile(files.FAKE_CALLS, 'utf8')).split('\n').filter(Boolean),
    writes: async () =>
      (await readFile(files.FAKE_WRITES, 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { tool: string; args: Record<string, unknown>; lines: string[] }),
  };
}
