<p align="center">
  <h1 align="center">🛡️ TiltGuard</h1>
  <p align="center">
    <strong>Tilt detection and server-enforced cooldowns for competitive gamers</strong>
  </p>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/.NET-10.0-512BD4?style=flat-square&logo=dotnet&logoColor=white" alt=".NET 10" />
  <img src="https://img.shields.io/badge/PostgreSQL-16-4169E1?style=flat-square&logo=postgresql&logoColor=white" alt="PostgreSQL 16" />
  <img src="https://img.shields.io/badge/SignalR-WebSocket-512BD4?style=flat-square&logo=dotnet&logoColor=white" alt="SignalR" />
  <img src="https://img.shields.io/badge/Expo-57-000020?style=flat-square&logo=expo&logoColor=white" alt="Expo 57" />
  <img src="https://img.shields.io/badge/React_Native-0.86-61DAFB?style=flat-square&logo=react&logoColor=black" alt="React Native" />
  <img src="https://img.shields.io/badge/Docker-Compose-2496ED?style=flat-square&logo=docker&logoColor=white" alt="Docker" />
</p>

---

You log each match as you play: won or lost, how you performed, and how tilted you felt before and
after. TiltGuard scores the last few matches and, when you are spiralling, **locks you out of logging
more until you take a 3–15 minute break**. The lock lives on the server, so closing or restarting the
app does not clear it.

This repository is the MVP: a .NET 10 API with PostgreSQL, and an Expo app (Android first).
The full behaviour is described in [docs/TILTGUARD_SPEC.md](docs/TILTGUARD_SPEC.md).

## Contents

- [What it does](#what-it-does)
- [Run it locally](#run-it-locally)
- [Tests](#tests)
- [Deploy to a server](#deploy-to-a-server)
- [Build the Android app](#build-the-android-app)
- [Configuration](#configuration)
- [Project layout](#project-layout)

## What it does

```
 Expo app  ──  HTTPS (REST, JSON)  ──┐
           ──  WSS (SignalR, JSON) ──┤→  Caddy  →  .NET 10 API  →  PostgreSQL 16
                                          TLS        ├─ tilt engine
 RevenueCat ── webhook ───────────────────┘          └─ cooldown watchdog
```

- **Sessions and matches.** One active session per account. Each logged match is scored at once and
  the result is pushed to the app over SignalR.
- **Tilt score.** A weighted mix of loss streak, rising tilt, absolute tilt level and falling
  performance over the last 5 matches. It never locks on fewer than 3 matches.
- **Cooldown lock.** While locked, the API answers `423` to new matches and to ending the session.
  The app can confirm the break once 80% of it has passed. If it never does, the server releases the
  lock 120 seconds after the end and counts it as not complied.
- **After a cooldown**, only matches played since its release are evaluated.
- **Stays signed in.** Access tokens last 15 minutes and are renewed silently with a 45-day refresh
  token that rotates on every use. Being offline does not sign you out.
- **History.** Free accounts see their last 10 matches; Pro accounts see all of them.
- **No live payments yet.** `PAYMENTS_ENABLED` in `mobile/src/features.ts` is `false`: there are no
  upgrade buttons and the paywall route does not exist. The RevenueCat webhook and entitlements
  endpoint work, so an account can be made Pro by a webhook event.

Not in the MVP: telemetry or heart rate, tilt snapshots, analytics, and a web app.

**Known limitation:** an account has one refresh token. Signing in on a second device ends the first
device's session when it next refreshes, and the server then treats that as token reuse and signs
both out.

## Run it locally

### Prerequisites

| Tool | Version | Needed for |
|---|---|---|
| .NET SDK | 10.0 | API |
| Docker Desktop | current | Postgres, backend tests |
| Node.js | 22 LTS | app |
| Android Studio and JDK 17 | emulator with API 34+ | running the app (or an EAS development build, below) |

### 1. Clone

```bash
git clone https://github.com/bykeny/TiltGuard.git
cd TiltGuard
```

### 2. Start Postgres

```bash
cd backend
docker compose up -d --wait
```

This is PostgreSQL 16 on `localhost:5434` (user and password `postgres`, database `tiltguard_dev`).
If port 5434 is taken, set `TILTGUARD_DB_PORT` (in your shell or in an untracked `backend/.env`) and
use the same port in the connection string in the next step.

### 3. Create your local settings

```bash
# still in backend/
cp TiltGuard.API/appsettings.Development.json.example TiltGuard.API/appsettings.Development.json
```

In the new file, replace `Jwt:Secret` with the output of `openssl rand -base64 32` (Git Bash on
Windows includes `openssl`) and `RevenueCat:WebhookAuthHeader` with any string. The file is
git-ignored.

### 4. Create the schema and start the API

```bash
# still in backend/
dotnet tool restore       # the EF Core CLI
dotnet restore            # the projects; `dotnet ef` fails on a fresh clone without this
dotnet ef database update --project TiltGuard.API
dotnet run --project TiltGuard.API
```

The API listens on `http://localhost:5191`. Check it:

```bash
curl http://localhost:5191/health         # 200: the process is up
curl http://localhost:5191/health/ready   # 200: the database is reachable and fully migrated
```

### 5. Run the app

The app contains native code, so it needs a **development build**, not Expo Go. In a second terminal:

```bash
cd mobile
npm ci
npx expo run:android      # first build takes several minutes; later, `npx expo start` is enough
```

- An Android emulator reaches your API at `http://10.0.2.2:5191` with no configuration.
- `expo run:android` creates `mobile/android/` (git-ignored) and may rewrite the `android` script in
  `package.json`; discard that change.
- No Android SDK? Build a development APK in the cloud with
  `npx eas-cli@latest build --platform android --profile development` (needs an Expo account, see
  [Build the Android app](#build-the-android-app)), install it, then run `npx expo start`.

**On a physical phone** on the same Wi-Fi, the API must listen on your network and the app must know
your machine's address (PowerShell):

```powershell
# terminal 1, in backend/TiltGuard.API
$env:ASPNETCORE_ENVIRONMENT = 'Development'
$env:ASPNETCORE_URLS = 'http://0.0.0.0:5191'
dotnet run --no-launch-profile

# terminal 2, in mobile/
$env:EXPO_PUBLIC_API_URL = 'http://192.168.x.x:5191'
npx expo start
```

## Tests

```bash
# backend/ (Docker must be running: the tests start their own Postgres and remove it)
dotnet build -c Release -warnaserror
dotnet test -c Release

# mobile/
npx tsc --noEmit
npx expo lint
npm test
```

End to end, against a running API started with `TiltEngine__CooldownDurationOverrideSeconds=30`
(it creates a throwaway account, so do not point it at production):

```bash
# repository root, after `npm ci` in mobile/
node scripts/smoke.mjs                       # default http://localhost:5191
```

What only a device can show is listed in [docs/MVP_CHECKLIST.md](docs/MVP_CHECKLIST.md).

## Deploy to a server

`backend/docker-compose.prod.yml` runs four services on one Linux VPS:

| Service | Role |
|---|---|
| `db` | PostgreSQL 16, reachable only inside the Docker network |
| `migrate` | applies pending migrations and exits; `api` starts only if it succeeds |
| `api` | the API, not published on the host |
| `caddy` | HTTPS on ports 80 and 443 with automatic certificates, proxying REST and WebSockets |

### Before you start

- A VPS with Docker Engine and the Compose plugin, `git` and `curl`.
- A domain with a DNS **A record** pointing at the server. Do not add an AAAA (IPv6) record: with
  this network setup Docker would hide IPv6 clients' addresses, and they would all share one rate
  limit.
- Ports 80 and 443 open (plus 22 for SSH).

### First deployment

```bash
git clone https://github.com/bykeny/TiltGuard.git /opt/tiltguard
cd /opt/tiltguard/backend

cp .env.prod.example       .env.prod
cp .env.prod.db.example    .env.prod.db
cp .env.prod.caddy.example .env.prod.caddy
chmod 600 .env.prod .env.prod.db
nano .env.prod .env.prod.db .env.prod.caddy     # replace every CHANGE_ME

docker compose -f docker-compose.prod.yml up -d --build
```

- `.env.prod`: the database password, `Jwt__Secret` (`openssl rand -base64 32`), the RevenueCat
  webhook secret (any long random string until you use RevenueCat).
- `.env.prod.db`: the same database password. Use letters and digits only, so it needs no escaping
  in the connection string (`openssl rand -hex 24`).
- `.env.prod.caddy`: `API_DOMAIN`, for example `api.example.com`.

Then check, from anywhere: `curl https://api.example.com/health/ready` → `Healthy`.

The first migration log contains one `Failed executing DbCommand ... __EFMigrationsHistory` line.
That is EF Core looking for its history table in an empty database, and is expected.

### Updating

```bash
cd /opt/tiltguard && git pull
cd backend
docker compose -f docker-compose.prod.yml build
docker compose -f docker-compose.prod.yml run --rm migrate    # the old API keeps serving if this fails
docker compose -f docker-compose.prod.yml up -d
docker compose -f docker-compose.prod.yml up -d --no-deps --force-recreate caddy   # picks up Caddyfile changes
```

Never run `docker compose ... down -v` on the server: it deletes the database and the certificates.

### Backups

```bash
bash scripts/backup.sh        # writes to ~/tiltguard-backups, keeps 14 days
```

The header of [`backend/scripts/backup.sh`](backend/scripts/backup.sh) has the nightly cron line and
the restore commands. Copy backups off the server as well.

### Automatic deployment from GitHub

The `deploy` job in `.github/workflows/ci-cd.yml` does the update above on every push to `main`, after
the tests pass, then checks readiness and HTTPS. It does nothing until these repository secrets exist:

| Secret | Value |
|---|---|
| `DEPLOY_HOST` | server hostname or IP |
| `DEPLOY_USER` | SSH user that can run `docker` |
| `DEPLOY_SSH_KEY` | private key for that user |
| `DEPLOY_KNOWN_HOSTS` | output of `ssh-keyscan <server>`, after checking the fingerprint |
| `DEPLOY_PATH` | the clone on the server, e.g. `/opt/tiltguard` |

Do the first deployment by hand (the job needs the three `.env` files to exist). The job uses a
`production` GitHub Environment, where you can require approval. It resets the server's clone to
`origin/main`, so do not edit tracked files there.

## Build the Android app

Builds run on [EAS](https://docs.expo.dev/build/introduction/) and need a free Expo account.

1. Set your API address in `mobile/eas.json` → `build.base.env.EXPO_PUBLIC_API_URL`
   (it ships as `https://api.tiltguard.app`). It must be HTTPS.
2. Link the project and build:

```bash
cd mobile
npx eas-cli@latest login
npx eas-cli@latest init                 # adds your EAS project ID to app.json; commit it
npx eas-cli@latest build --platform android --profile preview
```

Accept the offer to generate an Android keystore. When the build finishes, open its link on the phone
and install the APK.

| Profile | Output | API | Use |
|---|---|---|---|
| `development` | APK with the dev client | `http://10.0.2.2:5191` (your Metro shell's `EXPO_PUBLIC_API_URL` wins) | day-to-day development |
| `preview` | APK | `base` value | testing on real phones |
| `production` | app bundle | `base` value | store release (not part of the MVP) |

## Configuration

### API

Settings come from `appsettings.json`, then `appsettings.Development.json` locally, then environment
variables (`__` separates sections: `Jwt__Secret`).

| Setting | Default | Notes |
|---|---|---|
| `ConnectionStrings:TiltGuard` | none | required |
| `Jwt:Secret` | none | required; Base64, at least 32 bytes |
| `Jwt:Issuer`, `Jwt:Audience` | none | required |
| `Jwt:AccessTokenLifetimeMinutes` | `15` | |
| `Jwt:RefreshTokenLifetimeDays` | `45` | |
| `RevenueCat:WebhookAuthHeader` | none | the webhook answers `503` until set |
| `RevenueCat:EntitlementId` | `tiltguard_pro` | |
| `RevenueCat:AllowSandboxEvents` | `false` | `true` only for testing |
| `ForwardedHeaders:KnownProxies`, `KnownNetworks` | empty | proxies whose `X-Forwarded-For` is believed; set by the prod compose file |
| `TiltEngine:*` | see `appsettings.json` | engine weights, thresholds and cooldown timing |

Running the API with the argument `--migrate` applies migrations and exits.

### App

| Variable | Default | Notes |
|---|---|---|
| `EXPO_PUBLIC_API_URL` | emulator or simulator localhost, port 5191 | API origin |
| `EXPO_PUBLIC_RC_IOS_KEY`, `EXPO_PUBLIC_RC_ANDROID_KEY` | empty | RevenueCat public keys; without them purchases are in mock mode |

## Project layout

```
backend/
  docker-compose.yml          local Postgres
  docker-compose.prod.yml     db, migrate, api, caddy
  Caddyfile                   HTTPS reverse proxy
  scripts/backup.sh           database backup, with restore instructions
  TiltGuard.API/              Program.cs, Domain, Infrastructure, Services, Hubs, Migrations
  TiltGuard.API.Tests/        unit tests, and integration tests on a real Postgres
mobile/
  app/                        screens (Expo Router)
  src/                        api, realtime, stores, purchases, feature flags
  components/                 shared UI
  __tests__/                  Jest
scripts/smoke.mjs             end-to-end API and hub journey
docs/                         spec, MVP plan, manual device checklist
```

## License

The project has no licence of its own yet. `mobile/LICENSE` is the MIT licence that came with the
Expo template.
