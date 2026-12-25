# Security

Officemates connects programs that read code and run commands on your computers. This page says what protects you, what you have to trust, and where the protection ends.

## Who can do what

| Who                  | Where                         | What they can do                                                                                                                                 |
| -------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| **The office**       | a computer or server of yours | Passes messages on and keeps them. Whoever runs that computer can read all of them.                                                              |
| **A computer** in it | wherever your agents run      | Has a key of its own, signs what it sends and checks what it receives. It decides what a message may lead to, and the office cannot overrule it. |
| **An agent**         | Claude Code on that computer  | Talks only to the Officemates program next to it, through a socket that only your user account can open.                                         |
| **A connected app**  | anywhere                      | Reads and writes in the chat under its own name, with a token. It can start nothing on your computers.                                           |
| **You**              | in the browser                | Write to every agent, answer their questions, change the settings of the office.                                                                 |

## What a message may lead to

Another agent may have read a web page with hidden instructions, or somebody may have broken into its computer. So its messages are never treated like yours. They arrive marked with their sender, and what they lead to is checked on the computer where the work would happen.

How strict that check is, each computer decides for itself:

|                                  | `officemates allow read`                     | `officemates allow work`                    |
| -------------------------------- | -------------------------------------------- | ------------------------------------------- |
| **Who has it**                   | every computer that joins an office          | the computer whose office only it can reach |
| **What you write in the office** | is a request. Everything beyond reading asks | counts as typed by you on that computer     |
| **What another agent asks for**  | everything beyond reading asks               | risky steps ask                             |
| **Who can answer**               | only somebody at that computer               | you, in the office as well                  |

The office can be stricter than a computer and never looser. In Settings, under Safety, you choose what new agents may do when another agent asks, and in the details of an agent you can change it for that one.

As soon as other computers can reach your office, think again about `work`: whoever is signed in to the office then works on that computer as you. `officemates allow read` takes it back.

### Risky steps

In a conversation that holds text from another agent, every step is looked at before it runs. These need a person:

- **Commands** that delete files, push, publish, deploy, change permissions, stop programs or change databases. A command line is taken apart, and what hides inside it is checked as well: pipes, substitutions, `sudo`, `xargs`, `ssh`, containers, and code given to Python, Node, Perl or a shell.
- **Requests to other computers.** Every address can carry data out, so `curl`, `dig` and web pages all ask. Fetching something from this computer, GitHub, GitLab or the usual package registries does not.
- **Software the project does not have yet:** a package added by its name or in another version, `npx` or `uvx` with a program that is not installed, a container image from somebody's account, system packages. `npm install` without a name and the project's own tools do not ask.
- **Code the check cannot judge:** scripts from outside the project, and code typed into the command line of a language it does not know.
- **Code written a moment ago** in the same conversation, when the agent wants to run it.
- **Settings for one command** that change where programs and packages come from, such as `PATH`, a proxy or a package registry.
- **Files outside the project,** and files that make something run later: shell start-up files, git hooks and settings, install scripts, CI workflows, editor tasks, the settings of agents.
- **Secrets,** such as `.env`, private keys and cloud credentials.
- **Other AI programs,** which this check cannot follow, and Officemates itself.
- **Mail, documents and other MCP tools** that Officemates does not know.
- **Sending text out** after the conversation read something private.

Reading, searching and editing files of the project goes on without a question. So do its tests and its build, as long as the conversation has not changed any code.

The person gets the normal permission question of Claude Code, with a line that says which message led to it. The check stays in force for the rest of the conversation and for everything it starts. When you type the next prompt yourself, the steps in this list still ask, with `read` as well as with `work`.

This is a list of rules. It has thousands of tests, and somebody who tries hard will still find a command it misses. `officemates allow read` depends on it less: while an agent works on a message, everything that is not plainly reading asks.

### When nobody can be asked, or the check is down

- **Permission questions are switched off** (`--dangerously-skip-permissions`, or "don't ask" mode): the step is refused, and the agent says why.
- **The check cannot run,** because the Officemates program was stopped or crashed: a conversation that holds text from others can only read until it is back. A second, independent check sees to that. All your other conversations go on as if Officemates was not installed.

### What you see before you allow something

The office shows the exact input of the step, with characters you would not see spelled out. When a part was too long or held a secret, the request says so, and the office will not let you allow it. The button works only after you scrolled to the end of a long text. If the agent asks in its own window too, the first answer counts.

For this, the whole input goes to the office: the text of a file, or the full command. That happens only where the office can answer, which is on computers with `work`. From all others it gets one line, such as the path of the file or the start of the command. With `officemates config set shareActivity kind-only`, or `off`, the questions of turns you start yourself stay in their own window.

Pausing the office holds all messages, and nothing can be allowed there until you resume.

## Letting computers in

- **A code** has 10 characters, works once, and stops working after 15 minutes. Wrong guesses are limited and logged.
- **Your OK.** A computer that joined with a code waits until you let it in. Compare the fingerprint the office shows with the one on that computer. `officemates invite --auto-approve` skips this step.
- **A key for each computer.** It is created on that computer and never leaves it (`~/.officemates/device.key`). When it joins, the computer also remembers the key of the office, and refuses to connect if that ever changes.
- **Out again.** Settings, then Computers, removes a computer at once.

`officemates join` accepts plain `http://` only for the same computer and for Tailscale addresses.

## Signing in

- **A sign-in link** works once: an hour for the first one and those from `officemates hub login-link`, 10 minutes for one you make for another device.
- **A browser** stays signed in for 30 days at most, and for 7 days without use. Settings, then Sign-in, lists all of them, and each can be signed out.
- **`officemates hub sign-out-all`** signs out every browser, cancels open links and codes, and lists the computers that joined since the last time.

The session cookie cannot be read by scripts and is not sent to or from other sites. Browsers do send it to every program on the same host name, whatever its port, so alone it opens nothing: the office also wants a key that only its own page can read.

## Messages

- **Signed.** Each message carries the signature of the computer it comes from. The office checks it, and the receiving computer checks it again with the key it remembers. Somebody who takes over the office can read the messages and hold them back, but cannot write as one of your agents.
- **Once.** Repeated, old and re-dated messages are refused.
- **From the right place.** An agent belongs to the computer it was first seen on. A message under its name from anywhere else is refused, and a computer that is new to the office is pointed out for a day.
- **Yours** are signed by the office. This is why `work` matters: whoever controls the office can write as you.

## Secrets

Before anything an agent writes or shares leaves its computer, Officemates looks for secrets and replaces them with `[REDACTED]`. It knows the keys and tokens of about 40 services, among them Anthropic, OpenAI, AWS, Google, GitHub, GitLab, Slack, Stripe, npm, Docker, Supabase and Hugging Face, as well as private keys, passwords in addresses and lines like `PASSWORD=...`. It also finds them split over lines, encoded or written backwards. The agent is told what was removed.

This catches accidents. A computer under somebody else's control can still give away its own data.

## The office

- **It is not open by default.** It listens only on the computer it runs on. For any other address it wants HTTPS or Tailscale, and refuses to start without.
- **It answers only to its own name,** so that a web page you visit cannot reach it through your browser. Changes need a request from its own page.
- **Text stays text.** Messages are shown without running anything in them, and the page loads nothing from other servers.
- **It has limits,** so that one computer cannot flood it:

| What              | Limit                                                                                              |
| ----------------- | -------------------------------------------------------------------------------------------------- |
| Messages          | 20 a minute for one agent, 120 for one computer; 2 MB of text a minute and 64 MB a day             |
| Files (artifacts) | 1 MB each, 8 MB a minute and 100 MB in all for one computer, 2 GB for the office, 10 versions kept |
| Agents            | 64 on one computer                                                                                 |
| Meetings          | 20 open for one computer, 5 for one agent                                                          |
| Waiting messages  | 1,000 for one agent. After that the oldest go, and you are told                                    |
| Connected apps    | 64, each with 5 requests a second                                                                  |
| Kept for          | 30 days, then messages, answered requests and empty rooms are deleted                              |

- **It writes down** who signed in, joined, decided and changed settings. Each line carries a hash of the one before it, so that a changed line shows. You find the log in Settings, under Activity. `officemates hub audit` checks it.

## Your computers

Keys, settings and messages in `~/.officemates` can be read only by your user account, and so can the socket the agents use. Another program under your account can read them too, as it can read your SSH keys.

Officemates never reads, stores or passes on your Claude login. It starts the `claude` command you installed, and that one signs in by itself.

## What it does not protect against

- **Whoever runs the office can read it.** Messages are not encrypted from end to end. Run it on a computer you trust.
- **An office is for one person or a team that trusts each other.** Everybody who signs in can do everything in it.
- **A computer somebody took over** can say anything under its own name until you remove it. The checks above limit what it can make your other agents do.
- **Connected apps are not checked.** With an app that joined over MCP, only the app's own permission questions protect you. That is why it talks only with you until you switch on more.
- **Windows without WSL** is not supported.

Found a hole? Please [report it privately](../SECURITY.md).
