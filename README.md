# ecoflow

Personal energy app for 2× EcoFlow STREAM Pro (1920 Wh each), SolarEdge solar and a Tibber dynamic contract with a Tibber Pulse.

- **Batteries**: energy flow on top (a clean node view, or a detailed house scene with the real day/night sky over Waddinxveen and where the house's power comes from), live state of both batteries, current price and what the plan does next. The default view is set per device in Settings
- **Savings**: a 15-minute ledger of every kWh in and out, with savings per hour, day, week, month and year. Two views: solar stored at €0, and solar stored at the feed-in price you gave up
- **Plan**: today's and tomorrow's 15-minute prices with the charge/discharge plan, plus a manual override
- **Settings**: connect Tibber, SolarEdge and EcoFlow (credentials are encrypted in the database), set battery limits and tune the strategy

Design and reasoning: [`docs/plans/2026-10-16-energy-app-design.md`](docs/plans/2026-10-16-energy-app-design.md).

## Data sources

Everything shown comes from the real sources; there is no demo or fake data. A source that is not connected is left out.

| Part | Source |
|---|---|
| Prices (15 min) and the live grid meter | Tibber API and Tibber Pulse, once you add your token in Settings. Without Tibber the strategy uses the fallback price |
| Solar | SolarEdge Monitoring API v2, once you add a Site Access client ID + secret and sign in with SolarEdge. Read every 20 min from 05:00 to 22:00: ≤60 credits/day, ~1,860 per month, under the Free tier's 2,000 (hard cap 64/day) |
| EcoFlow STREAM Pro | EcoFlow developer API (access key + secret key from developer-eu.ecoflow.com, saved in Settings). Saving the keys adds every STREAM unit on the account as a battery; charge level, battery power and direct PV are read once a minute |
| Battery control | Choose on the Plan page: EcoFlow AI (the app only plans) or WattsWise (each plan mode is applied through the backup reserve in Self-Powered mode; see `backupReserveFor`) |

## Stack

Nuxt 4 (SPA, so Capacitor can wrap it later) · Nitro server with scheduled tasks · Neon Postgres + Drizzle · Chart.js · DigitalOcean App Platform.

Background jobs (`server/tasks`):

| Job | When | What |
|---|---|---|
| `collect` | every minute | grid (Pulse), solar (SolarEdge), batteries (EcoFlow) → `samples` |
| `ledger` | every 15 min | books finished slots into `ledger` and updates each battery's cost pool |
| `strategy` | every 15 min | rebuilds the plan and sends the current mode to the batteries |
| `prices` | hourly at :05 | Tibber today + tomorrow |
| `digest` | hourly at :00 | at 21:00 local time: push today's savings |
| `morning` | every minute | at the owner's set time: Sonos morning music, a favorite or playlist on speakers grouped together (Settings → Morning music) |

## Local development

```bash
npm install
cp .env.example .env        # fill in NUXT_DATABASE_URL (Neon or local Postgres) and NUXT_ENCRYPTION_KEY
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"   # → NUXT_ENCRYPTION_KEY
npm run dev                 # http://localhost:3000
```

### Neon branches

The Neon project `ecoflow-energy` has two branches:

- `main`: production. Point App Platform at its **pooled** connection string.
- `dev`: for local development or a preview deploy.

The first visit to `/login` lets you create the account (only while no user exists).

```bash
npm test          # ledger, strategy, EcoFlow client, crypto
ECOFLOW_ACCESS_KEY=… ECOFLOW_SECRET_KEY=… npm run test:live   # live check of the EcoFlow developer API
npm run typecheck
npm run build
```

Migrations run automatically on server start. After changing `server/db/schema.ts`, run `npm run db:generate` and commit the new file in `server/db/migrations`.

## Deploying to DigitalOcean App Platform

1. Create a Neon project and copy the **pooled** connection string (`…-pooler…`, `sslmode=require`).
2. Create the app from this repo, either in the UI or with `doctl apps create --spec .do/app.yaml`.
3. Set the secrets `NUXT_DATABASE_URL` and `NUXT_ENCRYPTION_KEY`. Keep the encryption key safe: without it the saved credentials can't be decrypted.
4. Deploy, open the app, create your account, then add Tibber, SolarEdge and the EcoFlow developer keys in Settings. For SolarEdge, create a Site Access application at developer.solaredge.com and register the redirect URI that Settings shows (`<server>/api/integrations/solaredge/callback`; set `NUXT_APP_URL` if it comes out wrong behind a proxy).

Keep one instance: it holds the Pulse websocket and runs the control loop. An advisory lock prevents double work if it ever scales out.

## iPhone app (PWA) and notifications

The app installs as a PWA and gets Web Push notifications, including on iPhone (iOS 16.4 or later):

1. Open the deployed app in **Safari** on the iPhone and log in.
2. Tap **Share → Add to Home Screen**, then open **Battery** from the Home Screen. On iOS, notifications only work from there, not in a Safari tab.
3. Go to **Settings → Notifications → Turn on notifications** and allow them. Use **Send a test notification** to check.

What gets pushed (each can be switched off per device):

| Topic | When |
|---|---|
| Charging & discharging | the plan starts a grid-charge or discharge block (not for your own overrides) |
| Tomorrow's prices | the first time Tibber's prices for tomorrow come in (around 13:00) |
| Connection problems | Tibber or SolarEdge goes from working to failing |
| Daily savings | 21:00 local time |

The VAPID key pair that signs the pushes is generated on first use and stored in the database (private key encrypted with `NUXT_ENCRYPTION_KEY`). To manage it yourself, set `NUXT_VAPID_PUBLIC_KEY` and `NUXT_VAPID_PRIVATE_KEY` (`npx web-push generate-vapid-keys`). Changing the key means every device has to turn notifications on again. Apple wants a contact in the key: it uses the account email unless `NUXT_VAPID_SUBJECT` (`mailto:…` or `https://…`) is set.

Brand: **WattsWise** (wattswise.eu) · *Know your energy.* The app icons in `public/` (`icon-192.png`, `icon-512.png`, `favicon-32.png`) are rendered from `scripts/icon.svg`, and `icon-maskable-512.png` from `scripts/icon-maskable.svg`, and the `apple-touch-icon*.png` files from `scripts/icon-apple.svg` (the mark smaller, because iOS rounds the corners hard). The `apple-touch-icon*.png` copies at the root are for the filenames iOS probes there; the page itself inlines `apple-touch-icon.png` as a data URI (see `nuxt.config.ts`) because iOS's Add to Home Screen sheet can fail to load it from a URL and then shows a letter tile (the mark scaled into Android's 80% safe zone). Logo files live in `public/brand/`: the mark on its own, the logo for dark and light backgrounds, and the lockup with tagline. The mark is a house with a charged battery under the sun: the house in the text colour (cream on navy, navy on light), the battery in the import light blue (#5BC0DE), the sun in the call-to-action orange (#D97706), on the navy #0B132B (night tokens on the icons and the dark logos, day tokens on the light ones). All these SVGs are written by `node scripts/brand.mjs`; change the mark there, not in the files. The wordmark is Inter Display SemiBold at −1.5% letter spacing, converted to outlines. The PNGs were rendered with headless Chrome at their exact sizes. Bump the `?v=` on the icon URLs in `manifest.webmanifest` and `nuxt.config.ts` when the icons change, so browsers and installed PWAs pick them up.

## iOS app (Capacitor)

The App Store app is the same SPA, wrapped by Capacitor 8 in `ios/` (bundle id `app.wattswise.ios`, Swift Package Manager, no CocoaPods). It talks to the production API with a bearer token; the server allows CORS from `capacitor://localhost`.

- **Session token:** in the Keychain (`@aparajita/capacitor-secure-storage`, after first unlock, this device only, not in iCloud), read by `app/plugins/native.client.ts` before the app starts. The web keeps localStorage. Both sit behind `useAuth()`.
- **Universal Links:** the verify, reset and invite links in emails open the app when it's installed. `ios/App/App/App.entitlements` claims `www.wattswise.eu` and `wattswise.eu`; the server serves `/.well-known/apple-app-site-association` once `NUXT_APPLE_TEAM_ID` is set (404 until then); `app/utils/appLinks.ts` routes the link inside the app.
- **Status bar:** follows the sky, light text at night and dark text by day.
- **Icon and launch screen:** `AppIcon.png` (1024 px) is `scripts/icon-apple.svg`; the launch screen is `scripts/splash-day.svg` and, for dark mode, `scripts/splash-night.svg` (all written by `node scripts/brand.mjs`). Render them with headless Chrome at their exact size as JPEG, then `sips -s format png`: the App Store refuses an icon with an alpha channel.
- **Widget:** "Vandaag bespaard" on the Home Screen (small and medium) and the Lock Screen (inline, circular, rectangular), in the `WattsWiseWidget` extension target (`ios/App/WattsWiseWidget`, bundle id `app.wattswise.ios.widget`, iOS 17+). It fetches `GET /api/widget/today?solar=…` itself about every half hour, counted like Home (`shared/widgetToday.ts`). The app hands it the session, the server and the device's solar setting through one Keychain item in the shared group `<team>.app.wattswise.shared` (`WidgetBridge.swift`, `WidgetSession.swift`, `syncWidget()` in `app/utils/native.ts`), on launch, log in, log out and a change of the solar setting. Logged out, the widget asks to open the app. Keep `MARKETING_VERSION` and `CURRENT_PROJECT_VERSION` the same in both targets, or App Store Connect refuses the upload.
- **App feel:** haptics when steering, an override or a connection succeeds or fails (`haptic()` in `app/utils/native.ts`); no text selection on the interface, no rubber-band, and the tab bar out of the keyboard's way (`html.native` in `main.css`). When the server can't be reached, `OfflineNotice` says so on any screen that doesn't show its own error.

Build and run on an iPhone (Xcode 26 or later):

1. `npm run ios:build`: the static app against `https://www.wattswise.eu` (set `NUXT_PUBLIC_API_BASE` for another server), copied into `ios/` with `cap sync`.
2. `npx cap open ios`, pick your team under **Signing & Capabilities** for both the App and the WattsWiseWidget target (the Associated Domains capability needs the App ID registered in the developer account; automatic signing registers the widget's App ID and the Keychain Sharing group), choose your iPhone and press Run.
3. For Universal Links, set `NUXT_APPLE_TEAM_ID` (Membership details in the developer account) in DigitalOcean and deploy. The apex `wattswise.eu` must serve the file itself too, not redirect it, or drop it from the entitlements.

Run `npm run ios:build` again after every web change; Xcode alone doesn't rebuild the web part.
