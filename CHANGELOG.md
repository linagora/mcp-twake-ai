# Changelog

All notable changes to this project are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.17.0] - 2027-01-02

### Added

- Your client can read a file of Twake Drive, or one sent in Twake Chat: a PDF, an Office document, an image. Two new tools give it whole, `get_file` (mcp-twake-drive 0.6.0) and `get_attachment_file` (mcp-twake-chat 0.11.0), named `drive_get_file` and `chat_get_attachment_file` through the gateway. They only read, so there is nothing to approve, and every client that may use these services through the gateway gets them.
- In Claude Code, a request for your approval shows all that will be done, where it showed four lines, and each action of a series has its own yes or no. Agents are told to have a series of three writes or more approved at once. This comes with mcp-twake-mail 7.5.0, mcp-twake-dav 5.3.0, mcp-twake-space 0.4.0, mcp-twake-project 0.4.0 and the two above.

### Changed

- Twake Drive and Twake Chat give a file of up to 20 MiB through the gateway (`TWAKE_DRIVE_MAX_FILE_MIB`, `MATRIX_MAX_FILE_MIB`); your agents keep the servers' own limit, 5 MiB. The gateway reads an answer of up to 32 MiB from a server it starts: past 10 MiB, the connection closed, and the server with it.
- The `twake-batch-approval` skill sends the agent straight to `approve_batch`. It had the agent ask you in the conversation first, then the server asked for the same list: you answered twice.

## [0.16.1] - 2027-01-02

### Security

- Twake Calendar, Drive, Chat, Space and Projects are pinned to mcp-twake-dav 5.2.7, mcp-twake-drive 0.5.2, mcp-twake-chat 0.10.1, mcp-twake-space 0.3.1 and mcp-twake-project 0.3.1. What someone else wrote, such as the title of an invitation, the name of a room or a post, can no longer add lines to an approval, and the characters that hide there or turn the text around them are told. Twake Mail does so since mcp-twake-mail 7.3.1.

## [0.16.0] - 2027-01-01

### Changed

- Twake Mail is pinned to mcp-twake-mail 7.4.0. A new tool, `get_attachment_files` (`mail_get_attachment_files` through the gateway), gives your client the files attached to an email, 5 MiB at most in one answer, and tells the model their names, types and sizes. An agent can then read a CV, when its client keeps such files, as Claude Code does. The tool only reads, so there is nothing to approve, and every client that may use Twake Mail through the gateway gets it.

## [0.15.1] - 2026-12-31

### Security

- Twake Mail is pinned to mcp-twake-mail 7.3.1. Someone could write an email that, once quoted in your answer, covered it for the people who receive it, through the gateway too: the original now stays in its quote. The approval of an email shows its HTML version too, as text, when it does not say what the plain text says: an agent could have one text approved and send another. The gateway refuses such an HTML version already. A name or a subject can no longer add lines to an approval.

### Fixed

- Once your Twake session is over, your identity provider is asked for a new token every 30 seconds at most, whatever the number of servers and agents (#78). Each server asked again at each call, one after the other, with a refresh token already refused. The same goes for Twake Drive and Twake Chat. A new sign-in counts at once.
- Twake Calendar is pinned to mcp-twake-dav 5.2.6. An agent no longer asks who to invite, nor for a confirmation, before it calls `create_event`: it invites only the people you name, and you still approve the exact event. One that ran while you were away stopped at the question, with nothing to approve.

## [0.15.0] - 2026-12-31

### Changed

- Twake Chat is pinned to mcp-twake-chat 0.10.0. A new tool, `get_received` (`chat_get_received` through the gateway), lists the messages other people sent, newest first, each with its `id` and date: a program that asks every few minutes knows which ones are new, direct messages included. `get_unread` no longer lists messages already read in a busy room.

## [0.14.0] - 2026-12-31

### Changed

- Twake Mail is pinned to mcp-twake-mail 7.3.0. Without a signature file (`JMAP_SIGNATURE_PATH`), an email carries the signature you set in Twake Mail, where it had none; a change there goes in the next one. An email leaves from the default identity of Twake Mail: an account with several addresses, or a team mailbox, could write from another one.

## [0.13.0] - 2026-12-31

### Changed

- Twake Mail is pinned to mcp-twake-mail 7.2.0. A draft opens in Twake Mail as if it had been written there: its empty lines stay, and its signature and quote are the ones its composer knows. `add_label` and `remove_label` take the labels of Twake Mail, by name, and the tools that read give the labels of each email. An answer to an email that no longer exists says that it may have been deleted.
- Through the gateway, an email always has your signature and a reply always quotes the original: `signature` and `quote` are no longer offered to a client, and refused if it sends them. A model told that both are added had asked for a draft without either.
- Through the gateway, `add_label` puts a label of Twake Mail on an email, by its name (`label`), and the email stays in its folder. It took the id of one of your folders (`mailboxId`) and put the email there too, which Twake Mail does not show as a label: a folder is now refused.

## [0.12.0] - 2026-12-31

### Changed

- Twake Mail is pinned to mcp-twake-mail 7.1.0: an email leaves formatted, its HTML version made from its text, read as Markdown, and `reply_email` quotes the original below your signature.
- Through the gateway too, an email leaves formatted, from the very text you approve; HTML of the client's own stays refused. The tools said "plain text only", which kept a model from formatting: they now say to write `body` only.

## [0.11.0] - 2026-12-31

### Added

- `gateway allow <client_id> --write mail,dav` lets a client of the gateway write (#75): send an email, reply to one and create an event, each with a preview to approve, then label an email and save a draft, in plain text. The gateway writes only if the server still asks for what the preview says: a reply whose recipient changed since is refused. Without `--write`, a client only reads, as before. The gateway cannot check that you approved a call: let a client write only if it shows you each one and waits for your answer.

### Fixed

- A token that the identity provider refuses before its end is renewed (#74). A session that ended at the provider left its token in the cache, given to the servers for up to 10 hours: Mail, Calendar, Space and Project failed all that time, where a renewal was enough. `token` now asks the provider (userinfo) before it gives the cached token, and renews it, once for every process, when it is refused. When the provider does not answer, the cached token is given as before.
- `login` no longer leaves the servers the access token of the sign-in (#74). At LemonLDAP::NG, this token ends with the browser's session, sooner than announced: the servers get theirs from the refresh token, which does not depend on the browser.
- On Windows, a token renewed while another process reads the cached one no longer fails with `EPERM`: the file is replaced as soon as it has been read.
- `login` in a browser asks for the user's consent (`prompt=consent`) with `offline_access`, as OpenID Connect requires. Without it, an identity provider may leave `offline_access` out, and LemonLDAP::NG does so unless its client bypasses consent: the sign-in then failed with "gave no refresh token", or the session ended with the browser's. With LemonLDAP::NG, a client that bypasses consent shows no new page, and any other shows its consent page at each `login`. The sign-in from another device is unchanged.
- Twake Calendar is pinned to mcp-twake-dav 5.2.5: when the calendar server refuses a token before its end, it asks for another one and sends the request again (#74). 5.2.4 kept the refused token until its end, up to an hour.

## [0.10.1] - 2026-12-28

### Fixed

- Twake Calendar is pinned to mcp-twake-dav 5.2.4. An event whose file names a time zone without defining it is given at its time, where 5.2.3 read it on the clock of the machine: 16:00 in `Asia/Bangkok` was 16:00 on a machine in Paris, where it is 10:00, and `check_availability` called that time free.

## [0.10.0] - 2026-12-28

### Changed

- `gateway install` also installs the servers of the services its clients may use, at the versions mcp-twake-ai pins: `npx mcp-twake-ai@latest gateway install` updates the gateway and its servers, where it left the servers at their old versions. While no client is allowed, it installs those of the account. The gateway names this command when a server is not installed, instead of `export`, which is for other agents.
- Twake Calendar is pinned to mcp-twake-dav 5.2.3. An event whose rule gives no date no longer blocks it: with 5.2.1, a read that met one, a received invitation included, could go on without end. A series is written with the rule its approval shows, or refused, and is listed at its start whatever its rule. An event on whole days is written on the days its approval shows, where 5.2.1 could write it the day before. A date whose day and month may be the other way round is asked for as YYYY-MM-DD, where 5.2.1 took "05/01/2027" for 1 May. In English, "Friday at 10am" said on a Saturday is on the next Friday, "tomorrow at 14h30" is at 14:30, and "between January 5 and January 7" gives the three days, where 5.2.1 gave the first one.

## [0.9.0] - 2026-12-26

### Added

- The gateway serves every service a client may use at one address, `http://127.0.0.1:8790/mcp`: one server to add to an MCP client and one sign-in, instead of one per service (#49). Its tools are named after their service (`mail_search_emails`, `chat_get_unread`), and `gateway allow` applies to a session that is already open. A service that cannot be reached, or takes more than 15 s to start, leaves the others listed, and a list never starts a server whose tools are known. The address of each service stays as it was, and `gateway allow` prints them all.
- The guided setup offers Cedar, which reaches its MCP servers over HTTP only. It asks for Cedar's client ID at the identity provider, allows that client to read the services chosen, installs the gateway, signs the gateway in to Twake Chat when Chat is chosen, then shows what to enter in Cedar and what its client needs at the identity provider. It writes nothing into Cedar's settings, which hold its secrets. `setup --agents cedar` says what to run instead.

### Changed

- Twake Calendar is pinned to mcp-twake-dav 5.2.1, which reads dates in French ("demain à 14h30", "mardi prochain", "du 5 au 9 janvier") and gets the events that repeat right. A series created or moved keeps its time when the clocks change, where 5.2.0 wrote it in UTC: a meeting at 10:00 in Paris went to 11:00 in the summer. Moved by the date of a later occurrence, it keeps the ones before. The one occurrence that is named is deleted or changed, where 5.2.0 answered that it was deleted while it stayed in the agenda, and added a second event next to the one to change.

### Fixed

- The gateway tells a client that may not use a service to run a command that keeps the services it has: `gateway allow` replaces them, and the command it gave named the missing one only.

## [0.8.0] - 2026-12-19

### Changed

- Mail is pinned to mcp-twake-mail 7.0.0, whose search by subject finds only what was asked and whose threads are lighter. `search_emails` with `subject` keeps only the e-mails whose subject holds the words asked, whatever their case, accents and punctuation: the JMAP server of Twake splits a word such as "P16", and on a real mailbox 19 of the first 20 results did not hold it. Its next page starts at `nextPosition`. `get_thread_emails` sends the latest 20 e-mails of a thread, each without its preview and the text it quotes from the others, and cut after 5000 characters (`limit`, `includeQuotes` and `maxBodyChars` change that): a real thread of 10 e-mails takes 14 382 characters instead of 47 795.
- Twake Calendar is pinned to mcp-twake-dav 5.2.0, whose events say more. The tools that read show the description of each event, cut after 500 characters, its organizer, the rule a series repeats by, its categories and its link; `get_event` gives one event whole by its UID. A real week of 44 events takes 29 921 characters instead of 20 358.

## [0.7.0] - 2026-12-13

### Changed

- Twake Calendar reads only the user's own calendars, in every agent, the gateway and `mcp-twake-ai call`: mcp-twake-ai sets `DAV_CALENDARS=mine`, which mcp-twake-dav reads from 5.1.0. Its tools that read no longer list or read the calendars colleagues share with the user, and say why when asked for one; the tools that write are unchanged. `setup --env dav.DAV_CALENDARS=all` gives back every calendar: the README says how. A `dav.DAV_DEFAULT_CALENDAR` set to `all`, as 0.6.0 suggested, or to a group of shared calendars keeps every calendar readable. A running gateway takes the change when it starts again.
- Mail is pinned to mcp-twake-mail 6.0.0, whose search results are lighter: `search_emails` gives each e-mail's id, thread, sender, subject, date, flags, mailbox names and a preview cut to 100 characters, and leaves its recipients and the rest to `get_email`. On a real mailbox, a page of results takes a little over half its size. It also asks to narrow the filters rather than page through the results.
- Twake Calendar is pinned to mcp-twake-dav 5.1.0, the first version to read `DAV_CALENDARS`. With `mine`, the definitions of its seven tools that read no longer mention the groups of calendars: they take 8.9 KB instead of 10.9.

## [0.6.0] - 2026-12-12

### Added

- `mcp-twake-ai gateway`, for the MCP clients that speak only HTTP (#49). `gateway serve` offers every service on `127.0.0.1`, one address per service, read-only: only the tools a server marks `readOnlyHint` are listed and run. A client brings an access token of your identity provider, for the audience `twake-ai-gateway` and with your email, and must be allowed with `gateway allow <client_id>` (`gateway remove` takes it back). The `401` points to the identity provider (RFC 9728), for the clients that sign in with OAuth. `logout` and `uninstall` remove every client; once the session has expired, each call says to run `mcp-twake-ai login`; `status` shows whether the gateway answers and each client's last call. New dependency: jose 6.3.1.
- `gateway install` starts the gateway at each login, without administrator rights: a LaunchAgent on macOS, a unit of `systemd --user` on Linux, a value of the Run key on Windows. A supervisor starts it again after a crash, after 1 s, then twice as long each time, up to a minute. The gateway reads the keys of the identity provider at the first token: it starts before the network is up. `gateway stop` and `gateway start` stop and start it, `gateway uninstall` removes the service. `logout` stops the gateway, through a route that only this account can use; `uninstall` also removes its service.
- Twake Chat through the gateway, at `/chat`: the gateway is one more agent, `gateway`, with a device of its own, which `gateway install` signs in once. It joins that agent's shared Chat server at the first request that needs it (an mcp-twake-chat older than 0.7.0 runs as its child, as `run chat` starts it), sends its token only to a server that proves it holds it, starts it again when it has gone, and closes its session after 10 minutes without a call, so the server can stop. Without a Chat session, each call says to run `mcp-twake-ai login --chat --agent gateway`; once a client may use Chat, `status` shows the gateway's device.

### Changed

- Mail is pinned to mcp-twake-mail 5.0.0, whose answers are lighter: `get_email` and `get_thread_emails` give each e-mail's text without its HTML (`includeHtml: true` adds it), `list_mailboxes` leaves each mailbox's rights, sort order and thread counts to `get_mailbox`, and the JSON is compact. `search_emails` gives `total` only when the server sends it, which Twake Mail's does not, and `hasMore` says whether more results remain.
- Twake Calendar is pinned to mcp-twake-dav 5.0.0: without `DAV_DEFAULT_CALENDAR`, the questions about your agenda read your main calendar, as the server names it, rather than every calendar your account sees, so a colleague's meeting in a calendar shared with you no longer lands in your agenda. `setup --env dav.DAV_DEFAULT_CALENDAR=all` reads every calendar again: the README says how.
- Twake Chat is pinned to mcp-twake-chat 0.9.0: a start resumes the sync of the previous one instead of asking the homeserver for every room again, about 3 s instead of 11 to 15 s on an account with 302 rooms. The first start after the update still syncs every room. The Twake Chat stores keep that sync too.

### Fixed

- An MCP server is installed into an empty folder, and so is mcp-twake-ai itself under npx: npm kept the dependency versions of the first install, so a fix published in a dependency never reached an existing install, even when the pin changed (cross-spawn 7.0.6, GHSA-w3gc-668g-rf8f and GHSA-m6qr-m48x-3xhh, Windows only). Each version of mcp-twake-ai installs the servers again, as their folder records which version installed them: the first `setup` after this update installs them all again, and names each one as it installs it. The new folder takes the place of the installed one only once npm has succeeded, and the installed one goes back to its place when the new one cannot take it: a failed install leaves the server as it was. The shared Twake Chat servers stop before mcp-twake-chat is replaced, and start again from the new version at their next use. On Windows, a server that runs cannot be replaced: the error names the folder in use, and says to close the agents that use it and stop the gateway (`mcp-twake-ai gateway stop`) before trying again. Fixes #56.

## [0.5.1] - 2026-12-11

### Fixed

- Twake Chat failed to start in Claude Code with "Server already initialized". Claude Code first sends `server/discover` (MCP 2026-07-28), and initializes only when the server does not know it. The relay opened a session of its own for that first request, then passed Claude Code's `initialize` on to the same session, which the server refuses. An `initialize` now opens a new session, once the relay has ended its own: the server also learns there what the agent can do, approvals included.

## [0.5.0] - 2026-12-05

### Changed

- On Linux and macOS, with mcp-twake-chat 0.8.0 and later, an agent's shared Twake Chat server listens on a Unix socket in the agent's folder instead of a loopback TCP port: no other account of the computer can reach it, nor take its address once it stopped. mcp-twake-ai checks that the socket is the agent's own, of this account, and still proves the server holds its token. Windows, an older mcp-twake-chat, and a socket path longer than 100 bytes keep loopback TCP; a server still on TCP after an update is joined until it stops. `status` shows the socket. New dependency: undici 7.30.2.
- The Twake Chat server is pinned to mcp-twake-chat 0.8.0, which listens on that socket (the others are unchanged).

## [0.4.3] - 2026-12-04

### Fixed

- `login` and `setup` exit as soon as they are done: a Chromium browser (Chrome, Edge, Dia…) keeps a spare connection to the sign-in page's local server without sending anything on it, and that connection kept the command running after its last message, until Ctrl+C. Every connection is now closed once the browser has its page.

## [0.4.2] - 2026-12-04

### Changed

- The servers are pinned to mcp-twake-mail 4.5.1, mcp-twake-drive 0.5.1 and mcp-twake-chat 0.7.2 (the others are unchanged). mcp-twake-chat no longer installs the unused `sqlite3` (and with it `node-gyp` and a vulnerable `tar`), and on Windows a start racing another one is refused with exit code 75 instead of failing; mcp-twake-drive moves to cozy-client 62; mcp-twake-mail no longer logs an error for each action `approve_batch` describes.

## [0.4.1] - 2026-12-04

### Changed

- The servers are pinned to mcp-twake-mail 4.5.0 and mcp-twake-chat 0.7.1 (the others are unchanged). mcp-twake-mail makes its JMAP calls through jmap-client-ts and, when the server answers 401, runs `mcp-twake-ai token mail` again and retries once; its approval prompts name the account. mcp-twake-chat 0.7.1 announces its real version (0.7.0 said 0.6.1).

## [0.4.0] - 2026-11-20

### Changed

- The servers are pinned to mcp-twake-mail 4.4.0, mcp-twake-dav 4.3.0, mcp-twake-drive 0.5.0, mcp-twake-chat 0.7.0, mcp-twake-space 0.3.0 and mcp-twake-project 0.3.0: each has a command line (`call`, `tools`) and `approve_batch`; the calendar groups calendars by access rights; Chat has its shared HTTP mode.

### Added

- One Twake Chat server per agent, run by mcp-twake-chat 0.7.0 (its shared HTTP mode): every client of an agent joins the server the first one started (`run chat` relays its stdio to it), so two Claude Code windows, the Hermes gateway and `mcp-twake-ai call chat` use Chat at the same time on one device. The server stops after 10 minutes without a client, and `logout`, `uninstall` and `login --chat` stop it by its own route; mcp-twake-ai never stops a process by its pid. The token goes only to a server that proves it holds it, and `server.json` is used only when this account can trust it. `login --chat` writes the new device first, then stops the server, then signs the old device out (and puts everything back when the server does not stop). `status` shows the shared server. The stdio↔HTTP relay comes from #25 by guimard. Fixes #24.

- `setup` installs the `twake-batch-approval` skill for Claude Code (`~/.claude/skills/`) and Hermes (its `skills/` folder): before a series of writes, the agent proposes one approval for the exact list with the servers' `approve_batch`. The skill is an entry like the servers' (a hand-changed `SKILL.md` is left alone without `--force`, `uninstall` removes it), and `export` includes it.
- `mcp-twake-ai call <service> <tool>` and `mcp-twake-ai tools <service>` run the command line of the installed Twake.ai server with your sign-in, its server started as agents start it (`run <service> --agent cli`, so Chat goes through its shared server). `mcp-twake-ai allow-unattended <name>` lets a cron write with `--yes --as <name>`; `status` lists the allowed names and `logout` forgets them. The journal never keeps the arguments of a call.

## [0.3.2] - 2026-11-17

### Changed

- Mail is pinned to mcp-twake-mail 4.3.0: `reply_draft` prepares a reply that quotes the previous exchange, drafts carry attachments, `set_mailbox_subscription` shows a folder a mail app hides, and `search_emails participant=` finds every exchange with someone. Mail attaches files from the shared `~/Downloads/Twake` (`JMAP_UPLOAD_DIR`), so a file Drive or Chat saved there can be attached.

## [0.3.1] - 2026-11-12

### Fixed

- The calendar of twake.app is found: after sign-in, mcp-twake-ai also asks `https://calendar-backend.<domain>/dav/` for the calendars, after `https://twcalendar.<domain>/dav/`, and keeps the first that takes the Twake session. On twake.app there is no `_caldavs` record and `dav.twake.app` refuses the SSO token.

## [0.3.0] - 2026-11-11

### Fixed

- When the sign-in code expires during the guided setup, it no longer says to run `mcp-twake-ai login`: it asks for the address again, and says so.

### Added

- `setup --env <service>.<VARIABLE>=<value>` adds a variable of your own to a server's environment, for settings the servers document but mcp-twake-ai does not know (for example `dav.DAV_DEFAULT_CALENDAR`, so that an assistant reads your calendars instead of every calendar shared with you). The variables are kept in `config.json`, a sign-in to the same account keeps them, and every entry, `run`, `status --print-env` and `export` builds them; an empty value forgets one. Only the variables of the server itself (`DAV_…`, `JMAP_…`…), the `USER_…` ones and `LOG_LEVEL` are accepted; names that point at a server, say how to sign in to it or whose account it is, or may carry a secret are refused, and so are the folders for files (`*_DOWNLOAD_DIR`, `*_UPLOAD_DIR`), which Mail, Drive and Chat share, and `*_APPROVAL` / `*_APPROVAL_EXEMPT`, which would lift the approval of writes in every agent (`*_APPROVAL_TIMEOUT_MS` can be set). Names of a file a server reads (`*_PATH`, `*_FILE`) are refused too, except `JMAP_SIGNATURE_PATH`, which Mail appends to every mail: it must name a file directly in `~/.mcp-twake-mail/`. The README explains how to keep the calendar to your own (`dav.DAV_DEFAULT_CALENDAR`).
- `status --print-env <service>` shows the environment built for a server.

### Deprecated

- `status --env <service>` is the old name of `status --print-env`, kept as an alias; it warns on stderr, so that stdout still holds the environment alone. Two commands no longer share a flag name with two meanings (`setup --env` sets a variable, `status --print-env` shows one).

## [0.2.0] - 2026-11-11

### Added

- Mail, Drive and Chat share one folder for files, `~/Downloads/Twake`: an attachment Mail saves can go to the Drive or a Chat room without passing through the model. Requires mcp-twake-mail 4.2.0 (`download_attachment` with `save: true`), now the pinned version.

### Changed

- The repository is now `linagora/mcp-twake-ai`, like the package.
- Twake Drive registers mcp-twake-ai with the software id `github.com/linagora/mcp-twake-ai` (was `…/mcp-twake-wizard`). Clients registered before keep theirs, and are still removed by `logout` and `uninstall`.
- The README shows the guided setup step by step and an example in Claude Code; CONTRIBUTING, SECURITY, a code of conduct and issue templates were added.

## [0.1.0] - 2026-11-11

First release.

### Added

- `mcp-twake-ai setup`: the guided setup (email, one sign-in, agents and services, plan, check), and its non-interactive form with `--agents` and `--yes`, for Claude Code, Hermes, Claude Desktop, Cursor and VS Code.
- `login`, `token`, `run`: one sign-in at the Twake.ai identity provider (browser with PKCE, or a code from another device), the session kept in the OS keychain, fresh tokens for the six Twake.ai MCP servers, Twake Drive and one Twake Chat device per agent.
- `export`: the configuration for any other agent.
- `status`, `logout`, `uninstall`, and a journal with secrets masked.
- The calendar server is the one that takes the Twake session: the Twake Calendar side service when the DNS-discovered server takes only passwords.
