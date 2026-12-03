# Queen Anya Gen 3 (`v3.1.0`)

A modular, multi-platform bot framework with interactive arcade games, leveling & 2K rank cards, AI chat, media tools, cloud database protection (`WriteShield`), and an in-chat plugin store.

---

## 1-Click Browser Deployment

Deploy directly from your browser using the pre-built multi-architecture Docker image (`linux/amd64` + `linux/arm64`) — no terminal or local setup required.

* **Koyeb (Pre-Built Docker Image):**
  [Deploy to Koyeb](https://app.koyeb.com/deploy?type=docker&image=ghcr.io/pikabotz/anyabot:latest&name=anyabot-v3&ports=8080;http;/&env[BTYPE_MODE]=TG&env[PORT]=8080&env[PYTHON_TORCH_DEVICE]=cpu&env[AUTO_OVERLAY_UPDATE]=true)
* **Render (Blueprint):**
  [Deploy to Render](https://render.com/deploy?repo=https://github.com/PikaBotz/AnyaBotV3)
* **Interactive Guided Builder:**
  Configure your platform (`TG` / `WA` / `WA+TG`) and generate pre-filled deploy links on the **webX User Bots** page.

> **Free Cloud Tier Tip:** On 512 MB free hosts (Koyeb / Render), Anya automatically enables **Eco Mode** so it never crashes from low memory. Add a free `DATABASE_URL` (MongoDB Atlas, Neon PostgreSQL, or MySQL) so user data survives container restarts.

---

## Panel / VPS / Local Setup (Zero-Touch Bootstrapper)

Requires **Node.js 20–25**.

```bash
git clone https://github.com/PikaBotz/AnyaBotV3.git
cd AnyaBotV3
cp .env.example .env
# Edit .env with your tokens & settings
npm start
```

On first run, `index.js` automatically fetches the latest SHA-256 verified release manifest from Cloudflare R2, extracts the runtime, installs dependencies, and boots the bot. Future updates can be triggered straight from chat with `/update`.

---

## Self-Hosted Docker

```bash
cp .env.example .env
# Edit .env with your settings
docker compose up -d
```

---

## Key Environment Variables

| Variable | Description |
| --- | --- |
| `BTYPE_MODE` | Runtime mode: `TG`, `WA`, or `WA+TG` |
| `TELEGRAM_BOT_TOKEN` | Bot token from `@BotFather` (required for `TG` / `WA+TG`) |
| `TELEGRAM_OWNER_ID` | Numeric Telegram user ID for owner access |
| `SESSION_ID` | Session identifier for multi-device pairing (required for `WA` / `WA+TG`) |
| `OWNER_NUMBER` | Owner phone number with country code, no `+` sign |
| `DATABASE_URL` | Optional cloud DB URI (`mongodb+srv://`, `postgres://`, `mysql://`, `mssql://`) |
| `RENDER_DEPLOY_HOOK_URL` | Optional Render Deploy Hook for permanent `/update` redeploys |
| `KOYEB_API_TOKEN` | Optional Koyeb API token for permanent `/update` redeploys |

See `.env.example` for all optional tuning knobs (`WriteShield`, heavy-job memory budget, PyTorch CPU/CUDA selection).

---

## Disclaimer

This project is an independent, community-built automation framework intended for personal and educational use. It is not affiliated with, endorsed by, or officially connected to any third-party messaging platform. Users are responsible for complying with the terms of service of any platform they connect to.
