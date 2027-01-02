# mcp-twake-ai

[![npm version](https://img.shields.io/npm/v/mcp-twake-ai)](https://www.npmjs.com/package/mcp-twake-ai)
[![CI](https://github.com/linagora/mcp-twake-ai/actions/workflows/ci.yml/badge.svg)](https://github.com/linagora/mcp-twake-ai/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](LICENSE)
[![Node.js >= 22.13](https://img.shields.io/badge/node-%3E%3D22.13-brightgreen.svg)](https://nodejs.org/)

<p align="center">
  <img src="assets/banner.png" alt="MCP Twake.ai: sets up the MCP servers of the Twake.ai platform in your AI agents" width="660">
</p>

**One command connects your AI agent to [Twake.ai](https://twake.ai): Mail, Calendar, Drive, Chat, Space and Project, with a single sign-in.**

```bash
npx mcp-twake-ai setup
```

## What is it?

`mcp-twake-ai` sets up the six Twake.ai [Model Context Protocol](https://modelcontextprotocol.io) (MCP) servers in your AI agents (Claude Code, Hermes, Claude Desktop, Cursor and VS Code), opens them to [Cedar](#cedar) through a gateway on your computer, and gives any other agent a ready-made configuration.

You type your email address and sign in once at your Twake.ai identity provider. `mcp-twake-ai` finds your services, writes them into the agents you choose, then stays behind as their token broker: the refresh token sits in your operating system's keychain, and each MCP server gets a fresh access token whenever it needs one. No password or token is written into an agent's configuration.

It also gives you:

- **The servers' command line, with your sign-in**: `mcp-twake-ai call <service> <tool>` and `mcp-twake-ai tools <service>` run the tools of the servers you installed from a terminal or a script. A write you type in a terminal is approved without a question (`--i` asks first); a write started by an agent is refused, since agents write through their MCP tools, which ask you; without a terminal (cron), a write needs `--yes --as <name>`, for a name you allowed once in a terminal with `mcp-twake-ai allow-unattended <name>` (see [From the command line](#from-the-command-line-tools-and-call)).
- **One approval for a series of writes**: `setup` installs the `twake-batch-approval` skill for Claude Code and Hermes. For three writes or more, the agent asks you once for the exact list with the servers' `approve_batch`; in Claude Code, each action of the list has its own yes or no. It then makes each approved call without another question, once, within 15 minutes; anything else asks as usual (see [Use it from Claude Code](#use-it-from-claude-code)).
- **One Twake Chat server per agent**: every client of an agent (two Claude Code windows, the Hermes gateway, `mcp-twake-ai call chat`) joins the Chat server the first one started, so they use Chat at the same time on one device; it stops after 10 minutes without a client (see [One Twake Chat server per agent](#check-sign-out-uninstall)).

## Part of Twake.ai

[Twake.ai](https://twake.ai) is the truly open source and sovereign Digital Workplace developed by [LINAGORA](https://linagora.com): Twake Mail, Twake Calendar, Twake Drive, Twake Chat, Twake Space and Twake Visio with a single account, hosted in France or on your own infrastructure.

`mcp-twake-ai` installs and connects its six open source MCP servers:

| MCP server                                                         | Twake.ai service                        | Protocol          |
| ------------------------------------------------------------------ | --------------------------------------- | ----------------- |
| [mcp-twake-mail](https://github.com/linagora/mcp-twake-mail)       | Twake Mail                              | JMAP              |
| [mcp-twake-dav](https://github.com/linagora/mcp-twake-dav)         | Twake Calendar and contacts             | CalDAV / CardDAV  |
| [mcp-twake-drive](https://github.com/linagora/mcp-twake-drive)     | Twake Drive                             | cozy-stack API    |
| [mcp-twake-chat](https://github.com/linagora/mcp-twake-chat)       | Twake Chat                              | Matrix            |
| [mcp-twake-space](https://github.com/linagora/mcp-twake-space)     | Twake Space (team spaces)               | Twake Space API   |
| [mcp-twake-project](https://github.com/linagora/mcp-twake-project) | Twake Project (projects, boards, tasks) | Twake Project API |

## Requirements

- **Node.js** >= 22.13
- An account on the Twake.ai SaaS
- One of the agents above, or any MCP client for `export`

Your identity provider needs the public OIDC client `twake-ai-agents` (PKCE, `offline_access`, loopback redirect URIs `http://127.0.0.1:8765/callback` to `:8767`, device flow, and the audiences of the Twake.ai backends). It exists on the Twake.ai SaaS; another client can be used with `--client-id` or `TWAKE_AI_OIDC_CLIENT_ID`.

## Start here

Run it in a terminal, from any folder:

```bash
npx mcp-twake-ai setup
```

The guided setup asks a few questions and changes nothing before you confirm. It speaks English (`TWAKE_AI_LANGUAGE=fr` switches it to French), and pressing Escape at any question leaves everything as it was.

**1. Your Twake.ai email address.** It is enough to find your services.

<img src="assets/setup-1-email.png" alt="The banner of mcp-twake-ai setup, then the question: your Twake.ai email address" width="760">

**2. Sign in once.** Your browser opens on your Twake.ai sign-in page. Over SSH, without a display or with `--no-browser`, the terminal shows a code to enter from your phone or another computer instead:

<img src="assets/setup-2-code.png" alt="The services found for jdoe@example.com, then the address to open and the code WDJB-MJHT" width="760">

<img src="assets/setup-3-sso.png" alt="The Device Authorization page of the identity provider, with the code WDJBMJHT ready to authorize" width="620">

**3. Choose the agents and the services.** The agents found on this computer, and the services of your account, are ticked in advance. With [Cedar](#cedar), `setup` also asks its client ID at your identity provider.

<img src="assets/setup-4-choose.png" alt="Claude Code and Cursor chosen; Mail, Calendar, Space and Project ticked among the services" width="760">

**4. Check the plan, and confirm.** Each agent gets one entry per service: `twake-mail`, `twake-dav`…

<img src="assets/setup-5-plan.png" alt="The plan: four twake entries to add in Claude Code and in Cursor, then Apply this plan? Yes" width="760">

**5. Done.** The servers are installed, written into your agents, and each one is started once to check it answers.

<img src="assets/setup-6-done.png" alt="The servers installed and written, each server checked, and what to do to finish in each agent" width="760">

Under `npx`, `mcp-twake-ai` copies itself into its private folder, so that your agents never depend on npx's cache, and puts a `mcp-twake-ai` command in `~/.local/bin` (`%LOCALAPPDATA%\twake-ai\bin` on Windows).

## Use it from Claude Code

Start a new `claude` session: `/mcp` lists the `twake-*` servers. Then ask in plain words. Reads happen at once; every write is shown to you for approval first (illustrative, abridged session):

```text
> What's on my calendar tomorrow? Draft a reply to Pierre's last email with my free slots.

⏺ twake-dav - get_events_in_range (MCP)(when: "tomorrow")
  ⎿  3 events: 09:30 Team stand-up · 11:00 Budget review · 15:00 Call with Acme

⏺ twake-mail - search_emails (MCP)(from: "pierre", limit: 1)
  ⎿  "Workshop next week?" from Pierre Martin, yesterday at 17:42

⏺ twake-mail - create_draft (MCP)(to: ["pierre.martin@example.com"], subject: "Re: Workshop next week?", …)

  ╭─ twake-mail asks for your approval ────────────────╮
  │ Create a draft                                     │
  │ to: pierre.martin@example.com                      │
  │ subject: Re: Workshop next week?                   │
  │                                                    │
  │ ❯ Accept   Decline                                 │
  ╰────────────────────────────────────────────────────╯
  ⎿  Draft saved

⏺ Tomorrow you have the stand-up at 9:30, the budget review at 11:00 and the
  Acme call at 15:00. You are free from 13:00 to 15:00 and after 16:00: the
  reply to Pierre proposing these slots is in your Drafts, ready to send.
```

More to try:

- "Summarize my unread emails from today."
- "Find the latest version of the budget file in my Drive."
- "Which tasks are due this week in the Website project?"
- "Post the meeting notes in the #team room."

`setup` also installs the `twake-batch-approval` skill (in `~/.claude/skills/`, and in Hermes' `skills/` folder): for three writes or more (several tasks, uploads, drafts…), the agent has you approve the exact list once (`approve_batch`), then makes each approved call without another question; anything else asks as usual. `uninstall` removes it, unless you changed it.

## Commands

### Setup without questions

```sh
mcp-twake-ai setup --email jane.doe@example.com --agents detected   # signs in, shows what would change
mcp-twake-ai setup --agents detected                      # shows what would change, writes nothing
mcp-twake-ai setup --agents claude-code,hermes --yes      # writes it
mcp-twake-ai setup --agents cursor --services mail,dav --yes
mcp-twake-ai setup --agents cursor --services mail,dav --yes --env 'dav.DAV_DEFAULT_CALENDAR=Jane Doe'
```

With `--email`, `setup` first signs in to that account if it is not the current one. With `--yes`, it connects Twake Drive and gives each agent its own Twake Chat device when those services are chosen, installs the pinned servers, then writes the agents.

`--env <service>.<VARIABLE>=<value>` adds a variable of your own to a server's environment (`--env` can be repeated). It is kept in `config.json` — never in an agent's file — and every entry, `run`, `status --print-env` and `export` builds it from there. A later sign-in to the same account keeps it; another account starts without it, since several of these variables name a calendar, an address or a prefix of one account. An empty value (`--env dav.DAV_DEFAULT_CALENDAR=`) forgets the variable. Services are `mail`, `dav`, `drive`, `chat`, `space` and `project`. `status --print-env dav` shows the environment a server gets, yours included.

Only a few names are accepted, on the command line and in a `config.json` edited by hand:

- the variables of the server itself — `JMAP_…` for Twake Mail, `DAV_…` for Twake Calendar, `TWAKE_DRIVE_…`, `MATRIX_…`, `TWAKE_SPACE_…`, `TWAKE_PROJECT_…` — for instance `DAV_DEFAULT_CALENDAR` or `JMAP_DEFAULT_FROM`;
- the `USER_…` ones (`USER_LANGUAGE`, `USER_TIMEZONE`);
- `LOG_LEVEL`, the one logging variable the servers document.

Everything else is refused: `PATH`, `HOME`, `TWAKE_AI_HOME`, `LD_PRELOAD`, `NODE_OPTIONS`… have nothing to do with a server, and listing the dangerous names of a process environment one by one is a losing game. Within the accepted prefixes, the names that point at a server, say how to sign in to it or whose account it is (`*_URL`, `*_AUTH_METHOD`, `*_OIDC_ISSUER`, `*_CLIENT_ID`, `MATRIX_USER_ID`) are refused too, since they come from your account, and so are the ones that may carry a secret (`*TOKEN*`, `*SECRET*`, `*PASSWORD*`, `*_API_KEY`), which the keychain and the token broker already handle. The folders for files (`*_DOWNLOAD_DIR`, `*_UPLOAD_DIR`) are refused as well, since Mail, Drive and Chat share `~/Downloads/Twake` for the files they save, send and upload, and so are the names of a file the server reads (`*_PATH`, `*_FILE`). The one exception is `JMAP_SIGNATURE_PATH`, accepted only for a file directly in `~/.mcp-twake-mail/` (for instance `~/.mcp-twake-mail/signature.md`), since Mail appends it to every mail it writes. Without it, Mail takes the signature you set in Twake Mail.

The approval of writes cannot be lifted here: `*_APPROVAL` and `*_APPROVAL_EXEMPT` are refused, since every write is approved by you first, in every agent; `*_APPROVAL_TIMEOUT_MS`, how long the prompt waits, can be set.

Two things to know: a variable set here applies to the service in every agent that runs it (`DAV_DEFAULT_CALENDAR` changes the calendar for all of them), and for Hermes a `*_APPROVAL_TIMEOUT_MS` you set replaces the value mcp-twake-ai chose for it. When a server is started through `run`, the environment the agent already sets for it still wins over the one written here.

| Agent (`--agents`)                | Where                                                                                                   | Approval of writes                            |
| --------------------------------- | ------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| Claude Code (`claude-code`)       | `claude mcp add --scope user`                                                                           | in Claude Code                                |
| Hermes (`hermes`)                 | `config.yaml` in `$HERMES_HOME`, `~/.hermes` (`%LOCALAPPDATA%\hermes` on Windows) or its active profile | in Hermes                                     |
| Claude Desktop (`claude-desktop`) | `claude_desktop_config.json`                                                                            | not supported: reads work, writes are refused |
| Cursor (`cursor`)                 | `~/.cursor/mcp.json`                                                                                    | in Cursor                                     |
| VS Code (`vscode`)                | `Code/User/mcp.json` of the default profile                                                             | in VS Code                                    |

[Cedar](#cedar) is not in this list: it goes through the gateway, which the guided setup installs for it.

- It only changes the entries it wrote. An entry with the same name configured by hand, or changed since, is left alone unless you add `--force`.
- A file is copied to `<file>.bak-<date>` before it changes. Comments and other settings are kept.
- An agent whose write fails is put back as it was; the others are still written.
- Running it again changes nothing. With fewer `--services`, it removes the entries you left out.
- It exits with 1 when something you asked for was not done (an agent not installed, an entry left alone).

### Your calendars, or the ones shared with you too

Twake Calendar reads only your own calendars: mcp-twake-ai sets `DAV_CALENDARS=mine` for every agent, the gateway and `mcp-twake-ai call` included. When the assistant does not name a calendar, the questions about your agenda read your main calendar, as Twake Calendar names it; the assistant can name another of your calendars, but not one a colleague shares with you. Creating or changing an event is not limited. To read the calendars shared with you as well:

```sh
mcp-twake-ai setup --agents claude-code --services mail,dav --yes --env 'dav.DAV_CALENDARS=all'
mcp-twake-ai status --print-env dav   # DAV_CALENDARS=all is in the list
```

- With `dav.DAV_CALENDARS=all`, the assistant can name any calendar or a group of them (`"mine"`, `"writable"`, `"read-only"`).
- `--env 'dav.DAV_DEFAULT_CALENDAR=all'` gives them back too, as it did in 0.6.0: a question that names no calendar then reads every calendar your account can see, as mcp-twake-dav did before 5.0.0. So does a group of shared calendars as the default (`writable`, `shared-write`, `read-only`); `mine`, or the name of one of your calendars, keeps `DAV_CALENDARS=mine`.
- `dav.DAV_DEFAULT_CALENDAR` also takes a calendar's name as Twake Calendar shows it (`dav.DAV_DEFAULT_CALENDAR=Jane Doe`): ask your assistant to list your calendars to see them.
- Give the `--agents` and `--services` you set up (`mcp-twake-ai status` lists the entries): without `--services`, `setup` takes every service of your account, Twake Chat included.
- Start a new session of your agent: the server reads the variables when it starts. A running gateway reads them when it starts again (`mcp-twake-ai gateway stop`, then `mcp-twake-ai gateway start`).
- Every agent that runs Twake Calendar gets them, a new sign-in to the same account keeps them, and `--env dav.DAV_CALENDARS=` forgets the variable, which brings `mine` back.

### Check, sign out, uninstall

```sh
mcp-twake-ai status                                   # session, Drive, every entry, and each server started once
mcp-twake-ai status --no-start                        # the same without starting the servers
mcp-twake-ai status --print-env mail --agent cursor   # the environment run builds for a server
mcp-twake-ai logout                                   # revokes every authorization and forgets the secrets
mcp-twake-ai uninstall                                # shows what it would remove; add --yes to do it
```

- `status` checks the Twake session, Twake Drive, each agent's Chat device (and the gateway's, once a client may use Chat through it), that every entry is the one mcp-twake-ai wrote, and that each server answers through its entry. It exits with 1 when something is wrong, and says what.
- `logout` revokes the session at the identity provider, removes "Twake AI" from the Drive connected devices, signs every Chat device out, then deletes the secrets and the cached tokens.
- `uninstall --yes` removes the entries it wrote (`--force` for those changed by hand), signs out, and deletes the servers, the configuration, the cache and the journal. The Twake Chat stores hold the local index of your messages and the sync of your rooms: they are kept unless you add `--delete-chat-stores`.

**One Twake Chat server per agent.** A Matrix device has one end-to-end encryption store, which one process at a time may use. With mcp-twake-chat 0.7.0 or later, every client of an agent (two Claude Code windows, the Hermes gateway and its desktop, `mcp-twake-ai call chat`) shares one Chat server: the first client starts it, the next ones join it, and it stops on its own after 10 minutes without a client, or when `logout`, `uninstall` or `login --chat` stop it. On Linux and macOS (mcp-twake-chat 0.8.0 and later), it listens on a Unix socket, `<data>/chat/<agent>/server.sock`, in a folder only your account can enter: no TCP port, and no other account of the computer can reach it. On Windows, or when that path would be longer than 100 bytes, it listens on `127.0.0.1` with a token of its own, and proves it holds the token before any client sends it. Either way, the token is kept in `<data>/chat/<agent>/server.json` (its log is `server.log` next to it), and `status` shows it (`shared server: pid …, up since …, device …`, and `socket …` on Linux and macOS). A client that is connected when `login --chat` gives the agent a new device moves to the new device at its next request. With an older mcp-twake-chat, each client starts its own server, as before.

### Any other agent: `export`

```bash
mcp-twake-ai export --agent zed                         # every service found and connected
mcp-twake-ai export --agent cursor --services mail,chat --out ./cursor-config
mcp-twake-ai export --agent zed --raw                   # the servers and their full environment
```

`export` installs the pinned servers into mcp-twake-ai's private folder and writes `mcpServers.json` (Claude Desktop, Cursor, Windsurf, Cline, Gemini CLI…), `vscode-mcp.json`, `hermes.yaml`, `codex.toml`, `claude-code.sh`, one `<service>.env` per service and the `skills/twake-batch-approval/` skill, with a README saying where each goes. No file holds a secret.

### Tokens for your own MCP configuration

`setup` and `export` write everything for you. To configure a Twake.ai MCP server by hand, install `mcp-twake-ai` for good (`npm install -g mcp-twake-ai`), sign in, and give the server its token command, with the absolute path of `mcp-twake-ai` (some agents, such as Claude Desktop started from the Finder, do not see your `PATH`):

```bash
mcp-twake-ai login --email jane.doe@example.com
claude mcp add twake-project --scope user \
  -e TWAKE_PROJECT_URL=https://projects.example.com \
  -e "TWAKE_PROJECT_TOKEN_COMMAND=$(command -v mcp-twake-ai) token project" \
  -e TWAKE_PROJECT_OIDC_ISSUER=https://sso.example.com/ \
  -- npx -y mcp-twake-project
```

`mcp-twake-ai token <mail|dav|space|project>` prints `{"access_token": "...", "expires_at": <epoch s>}`. It serves the cached token while it is valid for more than 60 seconds and your identity provider still accepts it, which it asks each time (userinfo), and otherwise renews it under a lock shared by every process, so several servers in several agents never spend the same refresh token twice. When the session has expired, it says to run `mcp-twake-ai login`, and asks your identity provider again every 30 seconds at most, whatever the number of servers.

### From the command line: `tools` and `call`

Each Twake.ai server has a command line (`npx mcp-twake-mail call …`). `mcp-twake-ai call` runs it with your Twake.ai sign-in:

```sh
npx mcp-twake-ai tools mail
npx mcp-twake-ai call mail search_emails --arg participant=bob@example.com --arg limit=5
npx mcp-twake-ai call dav get_events_in_range --arg when="next week" --arg calendar=mine --json-output
```

Typed by you in a terminal, a write is approved without a question (`--i` asks first). Started by an agent, it is refused: agents write through their MCP tools, which ask you. Without a terminal (cron), it needs `--yes --as <name>` for a name you allowed once, in a terminal, with `mcp-twake-ai allow-unattended <name>` (kept in `~/.config/twake-ai/cli.json`, shared with the servers; `status` lists the names, `logout` forgets them). Twake Chat needs a device for the command line: `mcp-twake-ai login --chat --agent cli`, once. Exit codes: 0 done, 1 the tool failed, 2 wrong command, 3 a write was not approved, 4 not signed in or the server could not be reached.

### MCP clients that speak only HTTP: `gateway`

Some MCP clients cannot start a process and reach their servers over HTTP only. The gateway offers them the Twake.ai services on `127.0.0.1`. A client only reads, unless you [let it write](#letting-a-client-write): the tools listed and run are those a server marks as reading (`readOnlyHint`). For Twake Chat, the gateway is one more agent, `gateway`, with a device of its own: `gateway install` signs it in once, as `login --chat --agent gateway` does, and the gateway joins that agent's shared Chat server at the first request that needs it, then lets it go after 10 minutes without a call (an mcp-twake-chat older than 0.7.0 runs as its child, as `run chat` starts it).

```sh
mcp-twake-ai gateway install      # now and at each login: http://127.0.0.1:8790/mcp
mcp-twake-ai gateway allow cedar --services mail,dav,project
```

One address, `/mcp`, serves every service the client may use: one server to add, one sign-in. Its tools are named after their service, `mail_search_emails` or `chat_get_unread`. The gateway starts each server once to learn its tools, then lists them from memory: a server left idle stays stopped until a call needs it. When the servers were updated meanwhile, their new tools are listed from the next call to their service, or once the gateway has started again. A service that cannot be reached, or that takes more than 15 s to start, does not hold the others back: its tools are missing from the list until it answers, and the journal says why. Each service also has an address of its own, where its tools keep their names: `/mail`, `/dav`, `/drive`, `/chat`, `/space`, `/project`.

Twake Drive (`get_file`) and Twake Chat (`get_attachment_file`) give a file of up to 20 MiB through the gateway, and of up to 5 MiB to your agents, since a client disconnects from a server that sends it more than it takes at once: 10 MiB for a client made with the MCP SDK that did not raise this limit itself (a file of about 7.5 MiB), 16 MiB for Claude Code 2.1 (about 12 MiB). `--env drive.TWAKE_DRIVE_MAX_FILE_MIB=10` and `--env chat.MATRIX_MAX_FILE_MIB=10` set another limit, from 1 to 20, for the agents and the gateway alike; they are given to `setup` and forgotten as [the ones of Twake Calendar](#your-calendars-or-the-ones-shared-with-you-too).

`gateway install` makes the gateway a service of your account, without administrator rights: a LaunchAgent on macOS, a unit of `systemd --user` on Linux, a value of your Run key on Windows. At each login it starts a supervisor, which starts the gateway again after a crash (after 1 s, then twice as long each time, up to a minute). `gateway stop` stops it until the next login or `gateway start`, and `gateway uninstall` removes the service. The supervisor and the gateway write to `~/.local/state/twake-ai/gateway.log` (on Linux: `journalctl --user -u mcp-twake-ai-gateway`). On Windows, a console opens for a moment at login, while `gateway start` starts the supervisor without a window; the Run key carries no environment, so set `TWAKE_AI_HOME` for your account (`setx`) if you use it. Without the service, `gateway serve` runs the gateway in your terminal.

`gateway install` also installs the servers of the services its clients may use (those of your account while no client is allowed), at the versions mcp-twake-ai pins. To update the gateway and its servers, run `npx mcp-twake-ai@latest gateway install`; on Windows, stop the gateway first (`mcp-twake-ai gateway stop`), since a folder in use cannot be replaced there. Run `gateway install` again once `gateway allow` gives a client another service, or once Twake Drive is connected: it installs the server of that service, or updates it. Until then, the tools of a service whose server is not installed are missing, and the journal says why.

The client signs in to your identity provider itself, with OAuth and PKCE (the gateway's `401` names the provider, RFC 9728), and sends an access token: a JWT signed by the provider, for the audience `twake-ai-gateway`, with your email, issued to a client you allowed with `gateway allow <client_id>`. At the identity provider, that client is public, requires PKCE, and gets JWT access tokens with `twake-ai-gateway` among their audiences and the user's claims in them (LemonLDAP::NG: `oidcRPMetaDataOptionsPublic`, `oidcRPMetaDataOptionsRequirePKCE`, `oidcRPMetaDataOptionsAccessTokenJWT`, `oidcRPMetaDataOptionsAdditionalAudiences`, `oidcRPMetaDataOptionsAccessTokenClaims`). The provider must also answer `/.well-known/oauth-authorization-server` with its metadata or a `404`: MCP clients built on the TypeScript SDK read that address first, and stop at the HTML page the LemonLDAP::NG portal returns there with a `200`. The gateway passes no token on: behind it, each server runs as `run` starts it, with your sign-in, and Twake Chat with the gateway's own device. `gateway remove <client_id>` stops a client at its next request; `logout` stops them all and the gateway with them (its service starts it again at the next login, with no client); `uninstall` also removes the service. Once your session has expired, each call says to run `mcp-twake-ai login`, and a Chat call without a Chat session, `mcp-twake-ai login --chat --agent gateway`. `status` shows whether the gateway answers, each client's last call and, once a client may use Chat, the gateway's Chat device; the journal has one line per call, without its arguments or result.

#### Letting a client write

`--write` lets a client write to the services it names, Twake Mail and Twake Calendar for now:

```sh
mcp-twake-ai gateway allow cedar --services mail,dav,project --write mail,dav
```

| Tools                                       | How                                                  |
| ------------------------------------------- | ---------------------------------------------------- |
| `send_email`, `reply_email`, `create_event` | each with a preview, which you approve with the call |
| `add_label`, `create_draft`, `reply_draft`  | without a preview: they send nothing                 |

Every other tool that writes stays refused, those that delete included. An email is written in Markdown, without a file or HTML of the client's own: Twake Mail formats the very text you approve, and always adds your signature and, to a reply, the original it answers: a client cannot leave them out, you can in the draft. `add_label` takes the name of a label, as Twake Mail shows it: the email stays in its folder, and a name that no label has is refused with the ones there are, since only you make one.

The arguments of a call do not say everything it does: `reply_email` takes the id of an email, not the address the reply goes to. So the client first calls `preview_reply_email`, which writes nothing and answers with the text the server wants you to approve: sender, recipients and subject, or the date and the calendar of an event. It then calls `reply_email` with the same arguments and that text as `preview`, and you approve both together, hours later if need be. The gateway writes only if the server still asks for the same text. If the recipient changed meanwhile, or if an event "tomorrow" is approved the next day, nothing is done and the answer gives the new preview. The gateway never makes a write again by itself: when a server stops before it answers, the client is told that the write may have been done.

The gateway cannot check that you approved: asking you is the client's part. Let a client write only if it shows you each of these calls in full and waits for your answer. `gateway allow` without `--write` takes the right back; the guided setup never gives it, and keeps it for the services you still choose; `status` shows it.

#### Cedar

[Cedar](https://github.com/hanneshapke/cedar) reaches its MCP servers over HTTP only. Run it on the same computer as mcp-twake-ai, since the gateway listens on `127.0.0.1` only, and choose it in the guided setup (`mcp-twake-ai setup`): it asks for Cedar's client ID at your identity provider, allows that client to read the services you choose, installs the gateway, then shows what to enter in Cedar. It writes nothing into Cedar's settings, which hold its secrets.

1. Cedar refuses an address on your computer unless it runs with `MCP_ALLOW_PRIVATE=on`, which its documentation keeps for development: it also opens to Cedar every other http or private address. For its app, quit it, add `"MCP_ALLOW_PRIVATE": "on"` to `cedar_env` in `~/Library/Application Support/io.github.hanneshapke.cedar/config.json` (`%APPDATA%\io.github.hanneshapke.cedar\config.json` on Windows), then start it again.
2. In Settings → MCP servers, add a server: URL `http://127.0.0.1:8790/mcp`, _Sign in with OAuth_, the client ID, your identity provider as the authorization server (issuer), and no client secret.
3. Sign in, then review its tools: Cedar uses only those you approve.
4. To [let it write](#letting-a-client-write), run `mcp-twake-ai gateway allow <client_id> --services <its services> --write mail,dav`, then review the new tools. Name every service it uses: this list replaces the one it had. Cedar asks you before each call that changes something, or [holds it](https://github.com/hanneshapke/cedar#the-outbox) until you approve it when an agent runs without you. Do not allow these calls for always: Cedar would then write without asking. It asks for labels and drafts too, unless the review of these three tools says that they only read.

A held call that you edit is refused, with its new preview, unless you changed only a text that stays longer than 80 characters: a preview names such a text and does not repeat it.

At the identity provider, Cedar's client is set up as described above, with the redirect URI that Cedar's form shows (`http://127.0.0.1:13000/api/oauth/mcp/callback` for its app).

## Files

| What                                       | Where (Linux, macOS)                                                                      |
| ------------------------------------------ | ----------------------------------------------------------------------------------------- |
| Configuration (no secret)                  | `~/.config/twake-ai/config.json`                                                          |
| Clients allowed through the gateway        | `~/.config/twake-ai/gateway.json`                                                         |
| Gateway state, with its stop token         | `~/.local/state/twake-ai/gateway-state.json` (`0600`)                                     |
| Gateway log (macOS, Windows)               | `~/.local/state/twake-ai/gateway.log`                                                     |
| Gateway stop request, for its supervisor   | `~/.local/state/twake-ai/gateway-stop`                                                    |
| Gateway service, macOS                     | `~/Library/LaunchAgents/ai.twake.mcp-twake-ai.gateway.plist`                              |
| Gateway service, Linux                     | `~/.config/systemd/user/mcp-twake-ai-gateway.service`                                     |
| Refresh token                              | the OS keychain, service `twake-ai`; otherwise `~/.config/twake-ai/secrets.json` (`0600`) |
| Cached access tokens                       | `~/.cache/twake-ai/tokens/` (`0600`)                                                      |
| Journal (steps and errors, secrets masked) | `~/.local/state/twake-ai/twake-ai.log`                                                    |

On Windows: `%APPDATA%\twake-ai` and `%LOCALAPPDATA%\twake-ai`. `TWAKE_AI_HOME` groups everything under one directory.

## Security

Sign-in with PKCE, the session in the OS keychain, no secret in your agents' files, tokens sent only to HTTPS servers of your own domain, and every write approved by you (a client of the gateway that you let write asks you itself). [SECURITY.md](SECURITY.md) details the security model and how to report a vulnerability privately.

## Development

```bash
npm install
npm test          # Vitest, against fake servers on 127.0.0.1
npm run typecheck
npm run build     # then: node build/bin.js
```

`LIVE_EMAIL=jane.doe@example.com node scripts/live.mjs` signs in to a real account in a temporary folder, checks each backend and lists the calendars through the calendar's MCP server, then signs out and makes sure the session is revoked. [`docs/manual-checklist.md`](docs/manual-checklist.md) is the checklist to run in each agent.

## Contributing

Contributions are welcome: read [CONTRIBUTING.md](CONTRIBUTING.md) and our [Code of Conduct](CODE_OF_CONDUCT.md). Please report vulnerabilities privately as described in [SECURITY.md](SECURITY.md). Release notes are in [CHANGELOG.md](CHANGELOG.md).

## License

Licensed under the **GNU Affero General Public License v3.0** ([AGPL-3.0](LICENSE)).

Copyright © 2026 [LINAGORA](https://linagora.com)

## About

`mcp-twake-ai` is developed by [LINAGORA](https://linagora.com), French open source software publisher, as part of [Twake.ai](https://twake.ai). For support, hosting or integration of Twake.ai and its AI connectors, contact LINAGORA at <https://linagora.com>.
