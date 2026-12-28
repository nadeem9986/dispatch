# Dispatch

Tiny delivery manager for a small fleet (7-8 drivers). One Node file, zero dependencies, no build step. Each page is 3 to 6 KB with no frameworks, so it loads fast on slow phone networks.

## How it works
1. Admin adds drivers and deliveries (customer, phone, address, notes).
2. Admin ticks deliveries, picks a driver, taps Assign. That gives a link like `/d/<48-char random code>`.
3. Admin shares it (Copy or WhatsApp button). The driver opens it with no login and sees their name and list.
4. Per delivery: Call, Navigate (Google Maps), Delivered, Couldn't reach (Undo is available).
5. Admin sees per-driver total, done, pending and couldn't-reach counts, and can add or remove drivers.

Each driver has one permanent link, created once and reused on every assign. It stops working only if the driver is removed or the admin taps "New link". Deliveries are permanent too: they stay assigned until the admin changes them, nothing is removed by date. Deleted deliveries sit in "Recently deleted" for 7 days. The admin page is protected by `ADMIN_KEY`.

Stop numbers continue from the highest number a driver already has, so assigning a second batch does not restart at 1. Every delivery shows when it was added and when its status last changed, in IST. Unassigning a delivered delivery keeps it delivered, and restoring a deleted one brings it back with its status, driver and stop number intact.

Lists stay short by themselves. A delivery still to do never ages out, but a finished one drops out of the driver's list and out of the unassigned list after `ACTIVE_HOURS` (24 by default) and moves behind a "Show older" link. Nothing is deleted by time: the old rows are still there, one tap away, and the per-driver counts stay cumulative.

## Run
```
ADMIN_KEY=choose-a-long-key node server.js
```
Open http://localhost:3000/. Needs Node 18+. No packages to install.

| Env | Meaning | Default |
| --- | --- | --- |
| `ADMIN_KEY` | Admin passcode. Always set it. Without it the admin page is open. | none |
| `DATABASE_URL` | Neon (or any Neon-compatible) Postgres connection string. When set, all data is stored there and survives restarts. | unset: JSON file |
| `PORT` | Port | 3000 |
| `TZ_NAME` | Timezone for dates shown in the app | Asia/Kolkata |
| `DATA_FILE` | JSON file path, used only when `DATABASE_URL` is unset | ./data.json |
| `ACTIVE_HOURS` | How long a finished delivery stays in the active lists. Older ones move behind a "Show older" link; nothing is deleted | 24 |

Use HTTPS in production (the admin cookie is `Secure`).

## Tests
```
npm test
```
Two suites, no packages, no network: `test/auth.test.js` starts the server on a probe port and checks that the admin API refuses a request without the login, that a wrong key is 401, and that after `/logout` the cookie that worked a moment ago is refused; `test/driver-undo.test.js` drives a real assign-and-deliver round as a driver and checks that Undo puts the stop back to pending with a fresh timestamp. CI runs the same command on every push (`.github/workflows/test.yml`).

## Storage and free hosting
- Without `DATABASE_URL` the data is one JSON file. On a host with an ephemeral disk (Render free) it is wiped on every sleep or redeploy.
- With `DATABASE_URL` the app keeps one JSON state row in a Postgres table `kv`, using Neon's SQL-over-HTTP endpoint (no driver needed). Neon Free: $0, no card, 1 GB per project, compute scales to zero after 5 minutes idle and wakes on the next query, and projects are not paused or deleted for inactivity (https://neon.com/faqs/does-neon-pause-inactive-projects, https://neon.com/faqs/free-plan-limits-and-quotas). Limits: 100 compute-hours per month per project, after which compute suspends until the next month.
- Web host: Render free web service (`render.yaml` included). It sleeps after 15 minutes idle, so the first request takes up to a minute, but no data is lost. Services made from a public repo URL do not auto-deploy; press Manual Deploy after pushing.
- The app runs a single instance and holds state in memory, writing every change through to the database. Do not run more than one instance.
