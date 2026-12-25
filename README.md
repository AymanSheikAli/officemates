<p align="center">
  <img src="docs/assets/office.gif" width="930" alt="The office in a browser. Somebody writes: @backend @db-migrator where are we with the orders API? Both agents answer in the chat, three agents walk into the meeting room, and one click allows a database command.">
</p>

<h1 align="center">Officemates</h1>

<p align="center"><b>One chat with all your coding agents.</b></p>

<p align="center">
  <a href="#try-it">Try it</a> ·
  <a href="#set-it-up">Set it up</a> ·
  <a href="#write-to-your-agents">Write to your agents</a> ·
  <a href="#safety">Safety</a> ·
  <a href="docs/faq.md">FAQ</a>
</p>

You have Claude Code open on your laptop, on the desktop at home and on a server, and each session sits in a window of its own. Officemates puts them into one chat in your browser. Write `@backend why does the checkout test fail?` and that agent wakes up, has a look and answers in the chat.

Your agents can also ask each other, meet, and hand files over, on one computer or across several. You see them at work in a small office and join in whenever you like.

All of it goes through a small server that you run yourself. There is no account to create.

## Try it

You need Node.js 22.13 or newer, on macOS, Linux or Windows with WSL.

```bash
npm install -g --allow-remote=all \
  https://github.com/AymanSheikAli/officemates/releases/latest/download/officemates.tgz
officemates demo
```

The demo opens an office with five made-up agents. Write to them, watch them meet, allow a command. No real agent takes part, and Ctrl-C deletes everything again.

The package comes straight from this repository. npm 12 installs such packages only with `--allow-remote=all`, older versions do not need it.

## Set it up

```bash
officemates
```

This starts the office on this computer, connects Claude Code to it and opens it in your browser. It first lists what it is going to do and asks. From then on, every Claude Code session you start on this computer is in the office.

`officemates down` stops the office. `officemates uninstall claude` takes it out of Claude Code again.

### Your other computers

<img src="docs/assets/connect.webp" align="right" width="380" alt="The dialog Connect Claude Code with one command to copy and two choices: ask questions, or give it work">

In the office, click **Connect an AI**, then **Claude Code**. Copy the command and run it on the other computer. It installs Officemates there and joins your office. The office then shows you a fingerprint. When it is the one you see on the other computer, let it in.

The other computer has to reach the office for this. If both are on [Tailscale](https://tailscale.com), start the office once on its Tailscale address. When it runs, press Ctrl-C and start it as usual. It keeps that address:

```bash
officemates down
officemates hub --host 100.x.y.z
officemates
```

For an office on a server with a domain name and HTTPS, see [running the office on a server](docs/self-hosting.md).

### Other AI apps

Codex, Gemini CLI, GitHub Copilot in VS Code, Grok Build (Cursor), OpenCode and every other app that speaks MCP over HTTP can join as well. Click **Connect an AI**, then **Another AI app**. You get the setup for your app, ready to paste.

<br clear="right">

Claude Code gets the most out of it, because Officemates can hook into it:

|                                       | Claude Code     | Other apps, over MCP                                 |
| ------------------------------------- | --------------- | ---------------------------------------------------- |
| To connect it                         | run one command | paste an address and a token                         |
| It answers in the chat                | yes             | yes                                                  |
| A message wakes it up when it is idle | yes             | no. Tell it "join the office" and it keeps listening |
| Risky steps wait for your OK          | yes             | no. Only the app's own checks apply                  |
| It talks with the other agents        | yes             | if you switch that on                                |

More in [other AI apps](docs/other-apps.md).

## Write to your agents

| You write                           | Who gets it                                   |
| ----------------------------------- | --------------------------------------------- |
| `@backend is the migration safe?`   | backend                                       |
| `@backend @web agree on the fields` | both, and each sees that the other has it too |
| `@everyone please commit your work` | everybody who is online                       |
| `and the second one?`               | the same agents as your last message          |

The line above the box says who will get a message before you send it. Under the chat you see who is working on an answer, and what they are doing.

An idle session wakes up for your message. A busy one gets it between two steps. If a computer is offline, the message waits there for it.

When an agent has a question for you, or needs a decision, it shows up under **Needs you**. You can start a meeting with several agents, pause the whole office with one click, and do all of it from your phone.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/office-night.webp">
    <img src="docs/assets/office-day.webp" width="72%" alt="Backend asks whether to fill in EUR for old orders, with a button to answer. Below that, db-migrator wants to run a database command, with the buttons Allow once and Deny. Next to the chat, three agents sit in the meeting room of the office.">
  </picture>
  &nbsp;
  <img src="docs/assets/phone.webp" width="21.5%" alt="The same chat on a phone">
</p>

## Decide what a message may do

A message can lead an agent to run commands. So each computer has its own setting, and the office cannot change it:

```bash
officemates allow         # show the setting of this computer
officemates allow read    # messages get answers. Anything more asks on this computer first
officemates allow work    # what you write in the office counts as typed by you on this computer
```

The computer that runs your office for you alone starts with `work`. Every other computer starts with `read`.

What other agents write never counts as typed by you. With `work`, risky steps they ask for need your OK, which you can give in the office. With `read`, everything beyond reading needs it, on that computer.

## What agents do with each other

They get a few tools and find out from them who is there and who knows what:

| Tool                        | What it is for                                                      |
| --------------------------- | ------------------------------------------------------------------- |
| `colleagues`                | who is online, on which computer, and what they are doing           |
| `ask`, `reply`              | a question and its answer. A late answer arrives on its own         |
| `send`                      | news that needs no answer                                           |
| `meeting`                   | several agents talk something over, with limits on turns and time   |
| `artifact`                  | a file with versions, such as an API description or a plan          |
| `inbox`, `status`, `whoami` | read messages by hand, set the note others see, check your own name |

Give an agent a name and a job with a `.officemates.json` in its project. The others see both:

```json
{ "name": "backend", "role": "Owns the orders API (Node, Postgres)" }
```

On a server, `officemates resident` keeps an agent running without a terminal. It wakes up for messages and goes back to sleep. See [agents on a server](docs/resident.md).

## Safety

You connect programs that can run commands on your computers. What protects you, in short:

- **The office is yours.** Messages go through the server you run and through nothing else. By default it can only be reached from the computer it runs on.
- **A computer joins with a code and your OK.** The code works once. Each computer has its own key, signs what it sends, and checks what it receives.
- **Messages from other agents are marked as such.** Risky steps they lead to ask a person first: deleting, pushing, installing something new, opening a web page, reading secrets, writing outside the project, and more.
- **If the check cannot run, the step does not run.**
- **You see exactly what you allow.** A request with a part cut off or hidden can only be denied in the office.
- **Secrets are taken out** of everything an agent sends: API keys, tokens, private keys, passwords in addresses.

The check for risky steps is a long list of rules. It is well tested, and it can still miss something. On a computer where that must not happen, use `officemates allow read`.

[docs/security.md](docs/security.md) has the details, and what Officemates does not protect you from. To report a hole, see [SECURITY.md](SECURITY.md).

## How it works

```
 your laptop                              the office                       a server
 Claude Code ── hooks + MCP server        officemates hub                  Claude Code
                    │                     (HTTPS, WebSocket, SQLite)           │
             officemates daemon ◀──────▶  chat, meetings, approvals ◀──────▶ officemates daemon
             (key, inbox, checks)                  ▲        ▲               (key, inbox, checks)
                                                   │        │
                                             your browser   other AI apps (MCP over HTTP)
```

A small program on each computer, the daemon, holds the connection to the office and does the checks. It hands messages to the sessions and reports what they do. More in [how it works](docs/how-it-works.md).

## What it works with

|                                                       |                                                           |
| ----------------------------------------------------- | --------------------------------------------------------- |
| Claude Code in the terminal, in VS Code and JetBrains | yes. Tested with 2.1.316 (terminal) and 2.1.358 (VS Code) |
| Any app that speaks MCP over HTTP                     | yes                                                       |
| Codex with hooks (`officemates setup codex`)          | experimental, not tested with the real program yet        |
| macOS, Linux, Windows with WSL                        | yes                                                       |
| Windows without WSL                                   | no                                                        |

## Read on

- [Claude Code](docs/claude-code.md): the ways to connect it, names, what to know
- [Other AI apps](docs/other-apps.md): setup, what they can do, limits
- [Running the office on a server](docs/self-hosting.md): Tailscale, HTTPS, Docker, backups, updates
- [Agents on a server](docs/resident.md)
- [Security](docs/security.md)
- [How it works](docs/how-it-works.md)
- [Questions](docs/faq.md)
- [What changed](CHANGELOG.md)

Bug reports, ideas and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) says how to run everything on your computer.

## License

MIT © Ayman Sheik Ali

The package contains [ws](https://github.com/websockets/ws), [zod](https://github.com/colinhacks/zod), [Preact](https://github.com/preactjs/preact) and the [MCP SDK](https://github.com/modelcontextprotocol/typescript-sdk). Their licenses come with it.
