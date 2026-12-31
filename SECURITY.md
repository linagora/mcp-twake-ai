# Security Policy

mcp-twake-ai signs you in to your [Twake.ai](https://twake.ai) account, keeps the session on your computer and hands access tokens to the MCP servers your AI agents start. We take its security seriously and thank everyone who reports issues responsibly.

## Supported versions

Security fixes are released for the latest minor version.

| Version | Supported |
| ------- | --------- |
| 0.12.x  | ✅        |
| older   | ❌        |

## Reporting a vulnerability

**Please do not report security vulnerabilities through public GitHub issues, discussions or pull requests.**

Report them privately, by one of these channels:

1. GitHub private vulnerability reporting: [Report a vulnerability](https://github.com/linagora/mcp-twake-ai/security/advisories/new);
2. email to **dpo@linagora.com**.

Please include:

- the affected version or commit;
- a description of the issue and its impact;
- steps to reproduce or a proof of concept;
- any suggested fix or mitigation.

We will acknowledge your report within **5 business days**, keep you informed of the progress, and agree with you on a disclosure date once a fix is available. With your permission, we will credit you in the release notes.

## Security model

- **One sign-in, standard and public.** mcp-twake-ai is a public OIDC client: no client secret ships with it. The browser sign-in uses the authorization code flow with PKCE (S256) and a loopback redirect on `127.0.0.1`; the sign-in from another device uses the device authorization grant (RFC 8628), with PKCE as well.
- **The refresh token stays in the OS keychain** (macOS Keychain, Windows Credential Manager, Secret Service). Without a usable keychain it goes to `secrets.json`, readable by you only (`0600`). Access tokens are cached the same way, and renewed under a lock shared by every process, so a refresh token is never spent twice.
- **No secret in the agents' files.** Each entry written into an agent starts `mcp-twake-ai run <service>`, which hands the server a command that prints a token: nothing secret lands in `~/.claude.json`, `mcp.json`, `config.yaml`, or in the files `export` writes.
- **Tokens go only where your domain says.** Every address must use HTTPS (plain http only towards `localhost`). The identity provider's discovery document must speak for the issuer your domain announces, and the DNS-discovered servers that receive a token must be inside your email's domain.
- **Writes are approved by you.** The Twake.ai MCP servers ask for your approval, through MCP elicitation, before every write; an agent that cannot show the request (Claude Desktop) gets its writes refused. For a client of the gateway that may write, asking you is the client's part (see below).
- **Your agents' files are respected.** `setup` shows its plan first, only changes the entries it wrote (an entry configured by hand is replaced only with your consent), copies a file to `<file>.bak-<date>` before changing it, and writes atomically.
- **Leaving is complete.** `logout` revokes the session at the identity provider, removes "Twake AI" from the Twake Drive connected devices and signs every Chat device out; `uninstall` also removes the entries, the servers and every file of mcp-twake-ai.
- **One shared Chat server per agent, on loopback only.** The clients of an agent share one mcp-twake-chat (one process per Matrix device). It listens on `127.0.0.1` only, on a port the system picks, with a bearer token it draws at each start and writes only into `server.json` (`0600`, in a `0700` folder): never into the environment, a log or a message. mcp-twake-ai stops it through its own `POST /mcp/shutdown` route with that token, and never stops a process by its pid; the only process it ever signals is a server it started in the same command whose start ran out of time, through that child's handle.
- **The shared server proves itself before it gets the token.** Loopback is shared by every account of the machine: once the server is gone, a process of another account can listen on its port. Before every request that carries the token (the check of a server, its shutdown, each message the relay or the gateway passes on), mcp-twake-ai asks `GET /mcp/proof` with a fresh nonce and compares the answer with its own HMAC of the token, the nonce and the port it talks to; what cannot prove it holds the token gets nothing, and the relay or the gateway looks for the next server. **Residual risk:** on a machine shared with other accounts, a process of another account that takes the port in the instant between the server dying and the next request, after its proof was checked, can receive that one request (an agent's message, and the token of a server that no longer runs: tokens are drawn per start). A Unix socket or a Windows named pipe, which another account cannot take, would close this window.
- **The gateway checks every token, and serves only the tools that read, unless you let a client write.** `gateway serve` listens on `127.0.0.1` only and refuses another host name or a web page's origin (DNS rebinding). Each request carries an access token the gateway checks itself: signed by your identity provider's keys, of its issuer, an access token (`typ` `at+jwt`), not expired, for the audience `twake-ai-gateway`, with your email, of a client you allowed for that service (at `/mcp`, the address of every service: for one of them at least, then each call for the service it goes to); a session stays its client's. Only the tools a server marks as reading are listed, plus, for a client that may write, the six of the next point and their previews; any other is refused by name before the server is asked. The gateway passes no token on: the servers behind it run with your sign-in, as `run` starts them, and Twake Chat with the gateway's own device, on the shared server of the agent `gateway`: the gateway holds that server's token in memory while it uses Chat, and sends it, as the relay does, only to a server that proves it holds it. Its own secret is a token it draws at each start for its `POST /control/stop` route, written only into `gateway-state.json` (`0600`): `gateway stop` and `logout` stop it through that route, never by a pid. **Residual risk:** whoever holds such an access token reads, until it expires, what its client was allowed to read; `gateway remove` stops the client at its next request, `logout` every client and the gateway itself. **Residual risk of the fixed port:** while the gateway is not running, another account of the computer can listen on its port. It would receive the access tokens a client sends, valid for the gateway until they expire, and could name another sign-in page in its metadata: a client should only accept the identity provider it was set up with. `gateway install` keeps that window short: the gateway starts at login, and a supervisor starts it again after a crash.
- **A client writes through the gateway only where you let it.** `gateway allow <client_id> --write mail,dav` adds a fixed list: `send_email`, `reply_email` and `create_event`, each with a preview, then `add_label`, `create_draft` and `reply_draft`, without one, as they send nothing. The servers behind the gateway ask for approval whatever you set for your agents, except for these last three. The gateway answers yes only to a question that says the same as the preview given with the call, and only while that call stands: not cancelled, its client still allowed to write. It never makes a write again by itself. It takes no file of your computer, and no HTML of the client's own: Twake Mail makes the HTML version of an email from the very text you approve. The preview names what Twake Mail adds, your signature and the original that a reply quotes. It labels an email only with a folder you made, never with a system one such as the Trash. **Residual risk:** the gateway cannot check that a person approved. A client that asks nobody, or that a prompt injection drives, can call the preview then the write by itself. Whoever holds an access token of a client that may write can do all of this as you until it expires, emails and invitations included. A label is a folder: an email labelled with one that you share can be read by the people you share it with, and the gateway cannot tell such a folder from another.
- **The journal masks secrets.** `twake-ai.log` keeps the steps and errors, never a token, code or password.

General recommendations:

- Give your agent only the services and tools it needs.
- Keep human confirmation for every action that writes, sends, shares or deletes.
- Prompt injection: emails, events, documents and messages may be written by third parties; treat them as untrusted content.
- To keep the whole chain sovereign, pair it with a self-hosted or European AI model.
