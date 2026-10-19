# dhpos-web

A single container that runs a small Linux desktop in your browser with two
applications on it:

- **DHPOS** (Dale Harris Point of Sale / "Cash Register" 7.1j), a DOS program, run in DOSBox
- **Google Chrome**

The desktop is reached through noVNC behind a sign-in gateway that supports a
password and passkeys. Nothing else is exposed: the VNC server listens on
loopback only.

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

### Going passkey-only

1. Sign in with the password. The first sign-in lands on `/account`.
2. Add a passkey (ideally two, on different devices).
3. Delete the `AUTH_PASSWORD` variable and redeploy. Password sign-in is now off.

If you ever lose every passkey, set `AUTH_PASSWORD` again to get back in.
`/account` is also where you add or remove passkeys later and sign out.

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
   printer.

Jobs that can't be printed (the printer is offline, or not connected yet) wait
in the queue and are retried. Epson ends the connection if it goes 30 days
without being refreshed; `/account` then shows it as expired, and connecting
again prints whatever is waiting.

## Data layout

Everything persistent is under `/data`:

| Path                | Contents                                                        |
| ------------------- | --------------------------------------------------------------- |
| `/data/dhpos`       | DHPOS program and all its store data (DOSBox's `C:` drive)      |
| `/data/chrome`      | Chrome profile                                                  |
| `/data/home`        | Home directory, including `Downloads`                           |
| `/data/auth`        | Registered passkeys                                             |
| `/data/printer`     | Epson Connect tokens, the print queue (`spool`), and printouts (`sent` for 30 days, `failed`) |
| `/data/dosbox.conf` | DOSBox settings, editable                                       |

DHPOS is installed into `/data/dhpos` the first time the container starts on
an empty volume and is never overwritten afterwards. To bring an existing
store across, copy its files into `/data/dhpos`.

## Variables

| Variable        | Default                 | Purpose                                         |
| --------------- | ----------------------- | ----------------------------------------------- |
| `AUTH_PASSWORD` | none                    | Sign-in password; omit once passkeys exist      |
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
