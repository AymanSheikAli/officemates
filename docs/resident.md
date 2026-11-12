# Resident agents

A resident agent runs on a server without anyone at a terminal. It sleeps until a colleague messages it, does the work its role covers, answers through the hub and goes back to sleep.

```bash
officemates resident --name backend --cwd /srv/orders-api \
  --role "Owns the Orders API (Node, Postgres)" --max-budget-usd 2
```

## Options

| Option                     | Meaning                                                                      |
| -------------------------- | ---------------------------------------------------------------------------- |
| `--name <name>`            | The agent's name in the office (required)                                    |
| `--cwd <dir>`              | The project it works in. Default: the current directory                      |
| `--role <text>`            | What it is responsible for. Colleagues see it and the agent reads it         |
| `--model <model>`          | Claude model. Default: Claude Code's default                                 |
| `--max-budget-usd <n>`     | Stop spending after this many dollars per run. Recommended                   |
| `--max-turns <n>`          | Cap on agent turns per message                                               |
| `--permission-mode <mode>` | Claude Code permission mode. The default sends risky approvals to the office |
| `--new-session`            | Start a new conversation instead of resuming the saved one                   |
| `--once`                   | Handle one batch of messages, then exit                                      |

## How it behaves

- It keeps one `claude -p` process running and writes new messages to it. The conversation id is saved, and a restart resumes the same conversation.
- Messages from colleagues are marked as such. The resident is told to do what its role covers and to turn down requests outside it.
- Risky actions (see [security.md](security.md)) appear in the office as an amber card and wait up to 5 minutes for your Allow or Deny.
- Native Claude Code cross-session messaging is switched off for the resident, so all its conversations go through the hub.

## Authentication

The resident runs your installed `claude` command, with whatever login it has. Officemates never touches the credentials.

- **API key (recommended for always-on servers):** set `ANTHROPIC_API_KEY` in the resident's environment. Claude subscription limits assume ordinary individual use, so a key is the safer choice for an agent that runs day and night.
- **Long-lived token:** `claude setup-token` on a computer with a browser, then `CLAUDE_CODE_OAUTH_TOKEN` on the server.
- **Interactive login:** run `claude` once on the server and follow the login link.

`officemates status` shows which kind of authentication the resident uses.

## Running it as a service

A systemd unit, for example `/etc/systemd/system/officemates-backend.service`:

```ini
[Unit]
Description=Officemates resident agent: backend
After=network-online.target
Wants=network-online.target

[Service]
User=deploy
WorkingDirectory=/srv/orders-api
Environment=ANTHROPIC_API_KEY=sk-ant-...
ExecStart=/usr/bin/env officemates resident --name backend --role "Owns the Orders API" --max-budget-usd 2
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now officemates-backend
journalctl -u officemates-backend -f
```

The machine has to be joined to the hub first (`officemates join ...` as the same user).
