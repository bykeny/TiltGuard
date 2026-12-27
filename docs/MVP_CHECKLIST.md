# TiltGuard MVP: manual Android checklist

What only a device or emulator can show. The server rules and the client logic are covered by
automated tests, and `scripts/smoke.mjs` covers the API and hub journey.

Commands are PowerShell, run from the repository root unless they say otherwise.

## Setup

### 1. Tools

- Android Studio with an emulator (API 34 or newer) and JDK 17. `adb` must be on `PATH`
  (`%LOCALAPPDATA%\Android\Sdk\platform-tools`).
- Use a **development build**, not Expo Go: the app contains native modules.
- Docker Desktop, .NET 10 SDK, Node 22. Follow the README once so that
  `appsettings.Development.json` exists and migrations are applied.

### 2. API, with short test timings

```powershell
cd backend
docker compose up -d --wait
$env:TiltEngine__CooldownDurationOverrideSeconds = '30'   # raise where a test says so
$env:Jwt__AccessTokenLifetimeMinutes = '1'                # so "expired token" takes a minute
cd TiltGuard.API
dotnet run
```

To change a value, stop the API, set the variable and run `dotnet run` again. A new cooldown
length applies to locks created after the restart.

### 3. App

```powershell
cd mobile
npm ci
npx expo run:android
```

- The first build takes several minutes. It creates `mobile/android/` (git-ignored) and may
  rewrite the `android` script in `package.json`; discard that change.
- The emulator reaches the API at `http://10.0.2.2:5191` with no configuration. For a phone, run
  `$env:EXPO_PUBLIC_API_URL = 'http://<your-LAN-IP>:5191'` first, and start the API with
  `$env:ASPNETCORE_URLS = 'http://0.0.0.0:5191'; $env:ASPNETCORE_ENVIRONMENT = 'Development';
  dotnet run --no-launch-profile`.
- **For the airplane-mode tests**, make the JavaScript bundle reachable without a network:
  run `adb reverse tcp:8081 tcp:8081`, then in the app's dev menu (`adb shell input keyevent 82`)
  choose **Change Bundle Location** and enter `localhost:8081`. Do not reverse port 5191, or
  airplane mode will not cut off the API.

### Handy commands

| What | Command |
|---|---|
| Airplane mode on / off | `adb shell cmd connectivity airplane-mode enable` / `disable` |
| Force-stop the app | `adb shell am force-stop app.tiltguard.mobile` |
| Open the app | `adb shell monkey -p app.tiltguard.mobile -c android.intent.category.LAUNCHER 1` |
| Back button | `adb shell input keyevent 4` |
| SQL | `docker exec tiltguard-db psql -U postgres -d tiltguard_dev -c "<query>"` |

**A bad loss** below means: outcome **Loss**, pre-match tilt **3**, post-match tilt **4**.
Three in a row lock the app.

## A. Sign-in and offline

- [ ] **A1. Stays signed in.** Register. Force-stop, wait 90 s, open. Expected: the dashboard, no
  login screen, no banner.
- [ ] **A2. Offline with an expired token.** Force-stop, wait 90 s, airplane mode on, open.
  Expected: the dashboard with your email, and an **Offline · reconnecting** pill just under the
  status bar. It does not cover the status bar or block any button.
- [ ] **A3. Recovery.** Airplane mode off. Expected: the pill disappears by itself within a minute
  (at once if you background and reopen the app). Still signed in.
- [ ] **A4. Server down.** Stop the API, force-stop, wait 90 s, open. Expected: signed in with the
  pill. Start the API: it clears.
- [ ] **A5. Revoked session.** Force-stop. Run
  `UPDATE users SET refresh_token = NULL, refresh_token_expiry = NULL;`, wait 90 s, open.
  Expected: the login screen.
- [ ] **A6. Sign out.** Log in, open Settings, tap **Sign Out**. Expected: the login screen, and
  `SELECT email, refresh_token IS NULL AS revoked FROM users;` shows `t` for your account.

## B. Session and lock

- [ ] **B1. Live score.** Start a session and log a bad loss. Expected: the header shows **Live**,
  and the tilt coefficient, match count and streak update at once.
- [ ] **B2. Lock.** Log two more bad losses. Expected: the lock screen appears by itself with a
  countdown, a coach message and a disabled confirm button.
- [ ] **B3. Back is blocked.** While locked, press the back button, then use the back gesture from
  both edges (turn on gesture navigation in system settings). Expected: you stay on the lock screen.
- [ ] **B4. Confirm at 80%.** Expected: the button enables at about 0:06 remaining of 30 s. Tapping
  it returns you to the live session.
- [ ] **B5. A failed confirmation can be retried.** Lock again. When the button is enabled, turn
  airplane mode on and tap it. Expected: an error, still locked. Airplane mode off, tap again:
  released.
- [ ] **B6. Auto-release.** Lock again and do nothing. Expected: after 0:00 the text says how long
  is left to confirm; 2 minutes later the app leaves the lock screen on its own.
- [ ] **B7. Force-stop during a lock.** Restart the API with a `180` second cooldown. Lock, note the
  countdown, force-stop, wait 20 s, open. Expected: straight to the lock screen, same game, and a
  countdown about 20 s further on (not restarted).
- [ ] **B8. Background through a release.** With a `180` second cooldown, lock, press Home, wait
  6 minutes (duration plus grace), return. Expected: within a few seconds the lock screen is gone.
- [ ] **B9. Network lost during a lock.** Lock, airplane mode on for the whole countdown and grace,
  then off. Expected: the lock screen clears within a minute of reconnecting.
- [ ] **B10. The three guides.** On a small emulator profile (e.g. 4.7" 720x1280), with a 30 s
  cooldown, lock three times in **one session**, confirming each. Expected in order: the box
  breathing circle, the stretching steps, the hydration steps. The circle grows, holds, shrinks and
  holds in time with its label. Each screen scrolls so the confirm button is reachable.
- [ ] **B11. Retrying a match.** Open the match sheet, turn airplane mode on and submit. Expected:
  an error and **Retry**, with the form locked to what you sent. Airplane mode off, tap Retry.
  Expected: the match counts exactly once.

## C. Summary, History and Settings

- [ ] **C1. Summary.** End a session that had a confirmed cooldown. Expected: the summary screen
  (not the dashboard) with duration, matches, wins/losses, peak tilt, average performance, and
  cooldowns triggered and completed. **Back to Dashboard** works, and back does not return to the
  summary.
- [ ] **C2. History.** Open History. Expected: the matches you just logged, newest first, and on a
  Free account the note that the last 10 are shown. Pull down to refresh: the spinner appears below
  the status bar and the list reloads.
- [ ] **C3. Load more (Pro).** Make yourself Pro (D3), then add 25 old matches to your latest session:

  ```sql
  INSERT INTO match_logs (id, session_id, user_id, match_outcome, performance_score,
                          pre_match_tilt_level, post_match_tilt_level, logged_at)
  SELECT gen_random_uuid(), s.id, s.user_id, 'win', 70, 2, 2, now() - (g || ' days')::interval
  FROM (SELECT id, user_id FROM gaming_sessions ORDER BY start_time DESC LIMIT 1) s,
       generate_series(1, 25) g;
  ```

  Pull to refresh, scroll down, tap **Load more**. Expected: the rest appear with none repeated,
  and the button goes away.
- [ ] **C4. History offline.** Force-stop, open, turn airplane mode on, then open History. Expected:
  an error with **Retry**. Airplane mode off, Retry: the list loads.
- [ ] **C5. Settings.** Expected: your email, the plan, a **Refresh status** button and **Sign Out**.
- [ ] **C6. Tab icons.** Expected: Dashboard, History and Settings each show an icon (no blank box).

## D. Payments hidden

- [ ] **D1. No upgrade buttons** on the Dashboard, History or Settings, Free or Pro.
- [ ] **D2. Deep link.** With the app closed, then again with it open, run
  `adb shell am start -W -a android.intent.action.VIEW -d "tiltguard://paywall" app.tiltguard.mobile`.
  Expected: no paywall either time.
- [ ] **D3. Webhook upgrade.** Signed in as a Free account, send a test event (the header is
  `RevenueCat:WebhookAuthHeader` from your `appsettings.Development.json`):

  ```powershell
  $email = '<your test account email>'
  $userId = (docker exec tiltguard-db psql -U postgres -d tiltguard_dev -tAc "SELECT id FROM users WHERE email = '$email'").Trim()
  $body = @{ api_version = '1.0'; event = @{
      id = [guid]::NewGuid().ToString('N'); type = 'INITIAL_PURCHASE'; app_user_id = $userId
      event_timestamp_ms = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
      environment = 'PRODUCTION'; entitlement_ids = @('tiltguard_pro') } } | ConvertTo-Json -Depth 4
  Invoke-RestMethod http://localhost:5191/api/v1/webhooks/revenuecat -Method Post `
      -ContentType 'application/json' -Headers @{ Authorization = '<the header value>' } -Body $body
  ```

  Then in Settings tap **Refresh status**. Expected: the plan reads **Pro**, and History no longer
  mentions a limit.

## Afterwards

Close the PowerShell window the API ran in, or clear the two overrides:

```powershell
Remove-Item Env:TiltEngine__CooldownDurationOverrideSeconds, Env:Jwt__AccessTokenLifetimeMinutes
```

Record the device, Android version and date here when the list passes:

| Device / emulator | Android | Date | Result |
|---|---|---|---|
| | | | |
