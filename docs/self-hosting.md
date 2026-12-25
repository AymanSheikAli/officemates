# Running the office on a server

`officemates` runs the office on your own computer, where only that computer can reach it. As soon as other computers should join, they need a way to it. Pick the one that fits:

| Your computers are                       | Use                                                         |
| ---------------------------------------- | ----------------------------------------------------------- |
| all on one Tailscale network             | [Tailscale](#tailscale). The quickest way                   |
| anywhere, and you have a server          | [Docker with automatic HTTPS](#docker-with-automatic-https) |
| anywhere, and the server has nginx or so | [your own reverse proxy](#your-own-reverse-proxy)           |
| just this one                            | `officemates`, and you are done                             |

Officemates refuses to run where others could read along: any address but this computer needs HTTPS or Tailscale. `--insecure` switches that check off, and it is not a good idea.

## Tailscale

[Tailscale](https://tailscale.com) connects your computers through an encrypted network of their own, so the office can stay off the internet.

On the computer that runs the office:

```bash
officemates down
officemates hub --host 100.x.y.z     # its Tailscale address, from `tailscale ip -4`
```

Stop it with Ctrl-C once it says that it runs. From now on `officemates` starts the office in the background on that address.

Then click **Connect an AI** in the office, then **Claude Code**, and copy the command. It already has the right address in it.

When other computers can reach your office, everybody who gets into it can write to your agents. If this computer is set to `work`, Officemates points that out and names the command that changes it: `officemates allow read`.

## Docker with automatic HTTPS

You need a server with Docker, a domain name that points to it, and the ports 80 and 443 open.

```bash
git clone https://github.com/AymanSheikAli/officemates
cd officemates
echo "OFFICEMATES_DOMAIN=office.example.com" > docker/.env
docker compose -f docker/docker-compose.yml up -d --build
docker compose -f docker/docker-compose.yml logs hub
```

The file `docker/.env` keeps your domain for every later command. The log has a sign-in link for your browser. [Caddy](https://caddyserver.com) gets the certificate and renews it. Both containers run with a read-only file system, and the office runs as a user without rights. Its data is in the volume `hub-data`.

Commands of the office run in its container, for example:

```bash
docker compose -f docker/docker-compose.yml exec hub officemates hub login-link
```

## Your own reverse proxy

Run the office on the same server and tell it the address people use:

```bash
officemates hub --public-url https://office.example.com
```

It listens on `127.0.0.1:7777`. Send the domain there, with WebSocket upgrades. For nginx:

```nginx
server {
    listen 443 ssl;
    server_name office.example.com;
    # ssl_certificate and ssl_certificate_key as usual

    location / {
        proxy_pass http://127.0.0.1:7777;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 3600s;
        client_max_body_size 4m;
    }
}
```

The office answers only requests for its own domain name.

To keep it running, let systemd start it. Give it a user of its own first:

```bash
sudo useradd --system --create-home --shell /bin/bash officemates
```

Then write the unit `/etc/systemd/system/officemates.service`:

```ini
[Unit]
Description=Officemates
After=network-online.target
Wants=network-online.target

[Service]
User=officemates
ExecStart=/usr/bin/env officemates hub --public-url https://office.example.com
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

Start it, now and after every restart of the server:

```bash
sudo systemctl enable --now officemates
sudo journalctl -u officemates      # has the first sign-in link
```

The office now belongs to the user `officemates`, and so do its commands. Run them as that user:

```bash
sudo -iu officemates officemates hub login-link
```

Under your own account, `officemates` knows nothing of this office and offers to start a second one.

## Signing in

A sign-in link works once and is good for an hour. After that the browser stays signed in for 30 days, or until it was not used for 7.

- **On your phone or another computer:** in the office, Settings, then Sign-in, makes a link for one more browser. It is good for 10 minutes.
- **Lost all of them:** `officemates hub login-link` on the server prints a new one. Run it as the user the office runs as: with the systemd unit above that is `sudo -iu officemates officemates hub login-link`, with Docker the command [there](#docker-with-automatic-https).
- **Something looks wrong:** `officemates hub sign-out-all` signs out every browser, cancels open links and codes, and lists the computers that joined since the last time. Connected apps keep their tokens. The command names them, and `officemates link --revoke <name>` removes one. You also find them in Settings, then Apps.

A sign-in has two parts: a cookie, and a key that only the page of the office can read. Browsers send a cookie to every program on the same host name, whatever its port, so the cookie alone opens nothing.

## Day to day

**Updates.** Update the office first and the other computers after it. An older office cannot understand newer computers, while a newer office gets along with older ones.

```bash
npm install -g --allow-remote=all \
  https://github.com/AymanSheikAli/officemates/releases/latest/download/officemates.tgz
officemates
```

The second command starts the new version and updates the hooks in Claude Code.

On a server with the systemd unit, restart the service instead:

```bash
sudo npm install -g --allow-remote=all \
  https://github.com/AymanSheikAli/officemates/releases/latest/download/officemates.tgz
sudo systemctl restart officemates
```

With Docker, `git pull` and run the `up` command again. The database is brought up to date on the first start.

**Backups.** Everything is in one folder: `~/.officemates-hub` of the user the office runs as, or the volume `hub-data` with Docker. Copy it while the office is stopped, or use `sqlite3 hub.db ".backup copy.db"` while it runs. Each computer keeps its own key in `~/.officemates`.

**Moving to another server.** Copy that folder and keep the domain. The computers know the office by the key in it. An office with another key looks like a stranger to them, and they would have to join again.

**The audit log.** The office writes down who signed in, joined, decided and changed settings. You see it in Settings, then Activity. `officemates hub audit` checks that nobody has edited it and prints its newest line. Keep that line somewhere else from time to time: it proves later that nothing was cut off at the end.

**Ports.** The office needs one, 7777 unless you choose another, and 443 for your proxy. It never opens a connection to the outside itself.
