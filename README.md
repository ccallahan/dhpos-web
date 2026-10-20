# dhpos-web

A single container that runs a small Linux desktop in your browser with two
applications on it:

- **DHPOS** (Dale Harris Point of Sale / "Cash Register" 7.1j), a DOS program, run in DOSBox
- **Google Chrome**

The desktop is reached through noVNC behind a sign-in gateway. Several people
can have their own sign-in (with passkeys) to the same shared desktop. Nothing
else is exposed: the VNC server listens on loopback only.

## Deploying on Railway

1. Create a service from this repo. `railway.toml` selects the Dockerfile build
   and the `/healthz` health check.
2. Attach a **volume** to the service with mount path **`/data`**.
3. Set variables:
   - `AUTH_PASSWORD`: at least 12 characters. The container refuses to start
     without a way to sign in.
   - `TZ`: e.g. `America/Chicago`, so DHPOS stamps sales with local time.
4. Generate a public domain (Networking → Generate Domain) and open it.

Keep it at one replica: the volume and the desktop are single-instance.

### Users

Everyone sees and uses the same desktop, but each person signs in as
themselves with their own passkeys, and can connect their own printer.

1. Sign in with `AUTH_PASSWORD`. It signs you in as the first admin (named
   `owner`, or `AUTH_USERNAME`) and lands on `/account`.
2. Add a passkey (ideally two, on different devices).
3. Optionally, delete the `AUTH_PASSWORD` variable and redeploy. It is only
   needed as a way back in if the admins lose every passkey.

To add someone, open **Manage users** (`/admin`), enter their name and role,
and send them the invite link it shows. The link works once, for 48 hours,
and lets them create a passkey; there are no per-user passwords. Someone who
lost their passkeys gets a **New invite link** the same way.

- **Admins** can add and remove users, change roles, pick the default
  printer, and see the full authentication log.
- **Users** manage their own passkeys and printer, and see their own sign-in
  history on `/account`.

Upgrading from a single-user install needs nothing: on first start the
existing passkeys and printer connection become the first admin's, and that
printer becomes the default.

The authentication log records sign-ins (including failed ones), sign-outs,
passkey, invite, user and printer changes, with time and address. It keeps
the newest 10,000 events.

Passkeys are bound to the hostname. Railway's generated domain is picked up
automatically; if you use a custom domain, set `PUBLIC_HOST` to it *before*
registering passkeys (changing hostname later means registering them again).

## Printing

DHPOS prints by writing plain text to `WLSDFKJN.DRY` in its data directory. A
print agent watches for that file, moves it into a queue once DHPOS has
finished writing it, turns it into a PDF and prints it on an Epson printer
through the [Epson Connect API](https://developer.epsonconnect.com) (v2).

1. Register the printer with Epson Connect, then create an app in the Epson
   Connect developer portal. Set its redirect URI to
   `https://<your domain>/printer/callback` (or
   `http://localhost:8080/printer/callback` locally).
2. Set `EPSON_CLIENT_ID`, `EPSON_CLIENT_SECRET` and `EPSON_API_KEY` from the
   app, and redeploy.
3. On `/account`, choose **Connect printer**, sign in to Epson and pick the
   printer. Each user connects their own.
4. On `/admin`, pick a **default printer**.

Because the desktop is shared, DHPOS's printouts don't say who printed them.
Each printout goes to the printer of whoever last typed or clicked on the
desktop. If that person has no printer connected, it goes to the default
printer.

Jobs that can't be printed (the printer is offline, or neither printer is
connected) wait in the queue and are retried. Epson ends a connection if it
goes 30 days without being refreshed; `/account` then shows it as expired, and
connecting again prints whatever is waiting.

## Data layout

Everything persistent is under `/data`:

| Path                | Contents                                                        |
| ------------------- | --------------------------------------------------------------- |
| `/data/dhpos`       | DHPOS program and all its store data (DOSBox's `C:` drive)      |
| `/data/chrome`      | Chrome profile                                                  |
| `/data/home`        | Home directory, including `Downloads`                           |
| `/data/auth`        | Users and their passkeys (`users.json`), the authentication log (`auth-log.jsonl`) |
| `/data/printer`     | Each user's Epson Connect tokens (`connections`), the default printer (`routing.json`), the print queue (`spool`), and printouts (`sent` for 30 days, `failed`) |
| `/data/dosbox.conf` | DOSBox settings, editable                                       |

DHPOS is installed into `/data/dhpos` the first time the container starts on
an empty volume and is never overwritten afterwards. To bring an existing
store across, copy its files into `/data/dhpos`.

## Variables

| Variable        | Default                 | Purpose                                         |
| --------------- | ----------------------- | ----------------------------------------------- |
| `AUTH_PASSWORD` | none                    | Recovery password for the first admin; optional once an admin has a passkey |
| `AUTH_USERNAME` | `owner`                 | Name of the first admin, created on first start |
| `PUBLIC_HOST`   | `RAILWAY_PUBLIC_DOMAIN` | Hostname passkeys are bound to                  |
| `TZ`            | UTC                     | Time zone                                       |
| `RESOLUTION`    | `1440x900`              | Desktop size                                    |
| `SESSION_HOURS` | `12`                    | How long a sign-in lasts                        |
| `CHROME_FLAGS`  | none                    | Extra Chrome command-line flags                 |
| `PORT`          | `8080`                  | Listen port (Railway sets this)                 |
| `EPSON_CLIENT_ID`, `EPSON_CLIENT_SECRET`, `EPSON_API_KEY` | none | Epson Connect app credentials; printing is off without them |
| `EPSON_REDIRECT_URI` | `https://PUBLIC_HOST/printer/callback` | Must match the app's redirect URI |
| `EPSON_PAPER_SIZE` | `ps_letter`          | Paper size (`ps_letter`, `ps_a4`, `ps_legal`, ...) |
| `EPSON_PRINT_SETTINGS` | none             | JSON merged into the job's `printSettings`, e.g. `{"paperSource":"rear"}` |
| `PRINT_WATCH_FILE` | `/data/dhpos/WLSDFKJN.DRY` | File the print agent watches              |

## Running locally

```sh
docker build -t dhpos-web .
docker run --rm -p 8080:8080 -v dhpos-data:/data \
  -e AUTH_PASSWORD='a-long-local-password' dhpos-web
```

Open http://localhost:8080. Passkeys work on `localhost` too. The image is
amd64 (Chrome has no arm64 Linux build), so on Apple Silicon it runs emulated.

## Things to know

- **Closing an app restarts it.** The taskbar at the bottom switches between
  the two windows.
- **Sign-ins don't survive a redeploy.** Sessions are held in memory.
- **Chrome runs with `--no-sandbox`**, because Railway containers can't create
  the namespaces its sandbox needs. Treat this browser as one for trusted
  sites, not general browsing.
- **Hardware** (receipt printers, cash drawers, scanners) isn't available,
  because the program runs in a datacenter, not at the till. The one exception
  is printing through Epson Connect (see Printing above).
- **Browser shortcuts** such as Ctrl+W or Ctrl+T are taken by your own browser
  before they reach the desktop. DHPOS's function keys work.
- **Updating DHPOS:** change `DHPOS_URL` and `DHPOS_SHA256` in the Dockerfile.
  That affects new volumes only; upgrade an existing store following the
  author's instructions at http://keyhut.com/upgrade.htm.
