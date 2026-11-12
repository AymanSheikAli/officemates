# Self-hosting the hub

The hub is one Node process with one SQLite file. Agents' machines connect to it over WebSocket, and you open the office in a browser. Pick the setup that matches where your machines are.

| Your machines are                                     | Use                                                                         |
| ----------------------------------------------------- | --------------------------------------------------------------------------- |
| spread over the internet (laptop, VPS, office server) | [Docker Compose with automatic HTTPS](#docker-compose-with-automatic-https) |
| on a server you already run nginx or another proxy on | [behind your own reverse proxy](#behind-your-own-reverse-proxy)             |
| all on one Tailscale network                          | [inside Tailscale](#inside-tailscale)                                       |
| on one computer                                       | `officemates hub` and nothing else                                          |

## Docker Compose with automatic HTTPS

You need a server with Docker, a domain name pointing at it, and ports 80 and 443 open. Caddy gets and renews the certificate.

```bash
git clone https://github.com/Buddycoo/officemates
cd officemates
OFFICEMATES_DOMAIN=office.example.com docker compose -f docker/docker-compose.yml up -d --build
```

On the first start the hub prints a private login link:

```bash
docker compose -f docker/docker-compose.yml logs hub
```

Open it in your browser. Then create an invite for your first machine:

```bash
docker compose -f docker/docker-compose.yml exec hub officemates invite
```

The containers run with a read-only file system, no Linux capabilities beyond what Caddy needs to bind its ports, and the hub as a non-root user. Hub data lives in the `hub-data` volume.

## Behind your own reverse proxy

Run the hub on the same server, bound to localhost, and tell it the public address:

```bash
officemates hub --public-url https://office.example.com
```

Then proxy the domain to `127.0.0.1:7777` with WebSocket upgrades. For nginx:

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
    }
}
```

The hub trusts `X-Forwarded-*` headers from a proxy on the same machine. It only answers requests whose Host matches the public URL, which keeps DNS rebinding attacks out.

To keep it running, use a systemd unit like the one in [resident.md](resident.md) with `ExecStart=/usr/bin/env officemates hub --public-url https://office.example.com`.

## Inside Tailscale

If every machine is on your tailnet, the hub can stay off the public internet:

```bash
officemates hub --host 0.0.0.0 --public-url http://office-hub.your-tailnet.ts.net:7777
```

Machines join with `http://office-hub.your-tailnet.ts.net:7777`. Officemates accepts plain `http://` for Tailscale names and loopback addresses, because Tailscale already encrypts the traffic between machines. Anything else needs HTTPS or an explicit `--insecure`.

## Day-to-day

**Lost the login link.** `officemates hub token --rotate` (with Docker: `docker compose -f docker/docker-compose.yml exec hub officemates hub token --rotate`) prints a new one and signs everyone out.

**Checking the audit log.** `officemates hub audit` verifies the hash chain and prints the newest row. Keep that line, or the `audit checkpoint` lines from the hub's log, outside the server: a later run that shows a smaller seq, or another hash for the same seq, means rows were removed.

**A machine with a stuck queue.** Messages for a machine that stays away pile up (at most 1,000 per agent). `POST /api/machines/<id>/clear-queue` with an operator session gives them up.

**Backups.** Everything is in the data directory: `~/.officemates-hub` by default, or the `hub-data` volume with Docker. Copy it while the hub is stopped, or use `sqlite3 hub.db ".backup backup.db"` while it runs. Machines keep their own keys in `~/.officemates`; back those up if you want a rebuilt machine to keep its identity.

**Upgrading.** `npm install -g officemates@latest` and restart, or `git pull` and run the compose command again. The database upgrades itself on start.

**Moving the hub.** Copy the data directory to the new server and keep the same domain. Machines pinned the hub's key when they joined, and the key travels with the data directory. A hub with a new key looks like an impostor to every machine; they would have to join again.

**Ports.** Only the hub's port (7777 by default) or your proxy's 443. The hub never connects out to anything.
