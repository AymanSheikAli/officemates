# Agents on a server

A resident is an agent that runs without a terminal. It sleeps until somebody writes to it, does the work, answers in the chat and goes back to sleep.

```bash
officemates resident --name backend --cwd /srv/orders-api \
  --role "Owns the orders API (Node, Postgres)" --max-budget-usd 2
```

The computer has to be in your office first: `officemates join <address> <code>`, as the same user.

## Options

| Option                     | What it does                                                                                |
| -------------------------- | ------------------------------------------------------------------------------------------- |
| `--name <name>`            | what it is called in the office (required)                                                  |
| `--cwd <dir>`              | the project it works in. Otherwise the folder you are in                                    |
| `--role <text>`            | what it is responsible for. The others see it, and the agent reads it                       |
| `--model <model>`          | the Claude model. Otherwise the default of Claude Code                                      |
| `--max-budget-usd <n>`     | stops spending after this many dollars per run. A good idea                                 |
| `--max-turns <n>`          | limits the steps it takes for one message                                                   |
| `--permission-mode <mode>` | permission mode of Claude Code. `bypassPermissions` also needs `--allow-bypass-permissions` |
| `--env <NAME>`             | hands a variable of your environment on to the agent. Can be given several times            |
| `--new-session`            | starts a new conversation. Otherwise the last one goes on                                   |
| `--once`                   | handles the messages that are there and ends                                                |

## Who allows risky steps

Nobody sits at a resident's terminal, so its requests wait. Where, depends on the computer:

- **With `officemates allow read`,** which is the default, they wait on that computer. The office shows the request and the command that decides it:

  ```bash
  officemates approvals               # what is waiting, with everything it would run
  officemates approvals allow <id>
  officemates approvals deny <id>
  ```

  Everything beyond reading that a message leads to asks this way.

- **With `officemates allow work`,** you can decide in the office as well, and only risky steps ask.

A request nobody answers within 5 minutes is denied, and the agent hears that.

## Sign-in and environment

The resident runs the `claude` command that is installed, with its login. Officemates does not read that login.

- **API key.** The right choice for an agent that runs day and night, because Claude subscriptions are meant for ordinary individual use. Set `ANTHROPIC_API_KEY`, or an `apiKeyHelper` in the settings of Claude Code.
- **Long-lived token.** Run `claude setup-token` on a computer with a browser, and set `CLAUDE_CODE_OAUTH_TOKEN` on the server.
- **Normal login.** Run `claude` once on the server and follow the link.

The agent gets only what it needs from your environment: the basics of the system and what Claude Code uses to sign in. Everything else, such as database passwords or cloud keys, stays out unless you name it with `--env`.

## As a service

For example `/etc/systemd/system/officemates-backend.service`:

```ini
[Unit]
Description=Officemates agent: backend
After=network-online.target
Wants=network-online.target

[Service]
User=deploy
WorkingDirectory=/srv/orders-api
# A file only this user can read, with the line ANTHROPIC_API_KEY=...
EnvironmentFile=/home/deploy/.officemates-backend.env
ExecStart=/usr/bin/env officemates resident --name backend \
  --role "Owns the orders API" --max-budget-usd 2
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now officemates-backend
journalctl -u officemates-backend -f
```

It keeps one conversation. After a restart it goes on with it, and a message it had not answered yet is still answered.
