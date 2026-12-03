# Dispatch

Tiny delivery manager for a small fleet (7-8 drivers). One Node file, zero dependencies, no build step. Each page is 3 to 6 KB with no frameworks, so it loads fast on slow phone networks.

## How it works
1. Admin adds drivers and today's deliveries (customer, phone, address, notes).
2. Admin ticks deliveries, picks a driver, taps Assign. That gives a link like `/d/<48-char random code>`.
3. Admin shares it (Copy or WhatsApp button). The driver opens it with no login and sees their name and list.
4. Per delivery: Call, Navigate (Google Maps), Delivered, Couldn't reach (Undo is available).
5. Admin sees per-driver total, done, pending and couldn't-reach counts, and can add or remove drivers.

Driver links expire at the end of the day (timezone `TZ_NAME`) and stop working at once if the driver is removed. The admin page is protected by `ADMIN_KEY`.

## Run
```
ADMIN_KEY=choose-a-long-key node server.js
```
Open http://localhost:3000/. Needs Node 18+.

| Env | Meaning | Default |
| --- | --- | --- |
| `ADMIN_KEY` | Admin passcode. Always set it. Without it the admin page is open. | none |
| `PORT` | Port | 3000 |
| `TZ_NAME` | Timezone for "end of day" | Asia/Kolkata |
| `DATA_FILE` | JSON store path | ./data.json |

Use HTTPS in production (the admin cookie is `Secure`).

## Free hosting, honest notes
Data lives in one JSON file, so the host needs a disk that survives restarts.
- **Render free web service**: easy (`render.yaml` included), no cost, but the disk is ephemeral and the service sleeps after 15 minutes idle. Drivers, deliveries and links are lost on restart or redeploy. Persistent disks are paid. Fine for a trial, not for daily use. (https://render.com/docs/free, https://render.com/docs/disks)
- **Fly.io**: a small volume works, but it needs a card on file and usage beyond the free credit is billed. (https://fly.io/pricing/)
- **Truly free and durable**: Cloudflare Workers + D1 (free plan, 500 MB). It needs the storage layer ported from the JSON file to D1. Not included yet.
- Or any cheap VPS or a spare PC with `node server.js` and a tunnel.
