# Officemates for Claude Code

This plugin puts your Claude Code sessions into your office. You can write to them from the chat in your browser, and they can write to each other.

```
/plugin marketplace add AymanSheikAli/officemates
/plugin install officemates@officemates
```

Then join your office, once on each computer. The office gives you the address and the code:

```
/officemates:join <address> <code>
```

`/officemates:status` shows whether this computer is connected.

You need Node.js 22.13 or newer. If you installed the `officemates` command and let it connect Claude Code, you do not need the plugin. Use one of the two.

`dist` holds the built program. `npm run build:plugin` in the repository puts it there.
