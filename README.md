# The Offhand

A Next.js 15 and Payload CMS publication. PostgreSQL stores content; Azure Blob Storage stores media.

## Requirements

- Node.js 20+
- PostgreSQL
- Azure Blob Storage account/container

## Run locally

Copy `.env.example` to `.env` and fill in the database, Payload secret, and Azure Storage values. `NEXT_PUBLIC_SITE_URL` defaults to `http://localhost:3000`; `AZURE_STORAGE_CONTAINER_NAME` defaults to `media`.

```sh
npm ci
npx payload migrate
npm run dev
```

Open `http://localhost:3000` (admin: `/admin`).

## Repository

```text
src/
  app/(frontend)/   Public pages and layout
  app/(payload)/    Payload admin and API routes
  collections/      Posts, users, and media
  globals/          Site-wide settings
  migrations/       Versioned database changes
  payload.config.ts CMS and database configuration
.github/workflows/  Build and Azure deployment
Dockerfile          Production container
```

## Useful commands

```sh
npm run dev                 # Local development
npm run build               # Production build
npm start                   # Run the production build
npx tsc --noEmit            # Type-check
npx payload migrate:status  # Check database migrations
npx payload migrate         # Apply pending migrations
npx payload migrate:create # Create a migration after schema changes
npm run generate:types      # Regenerate Payload TypeScript types
npm run generate:importmap  # Regenerate Payload admin imports
```

Keep applied migrations: they are the database’s schema history.

## Telegram writing assistant

The optional webhook uses Azure Foundry for article drafts and Azure Speech for voice notes. Configure the `TELEGRAM_*`, `AZURE_FOUNDRY_*`, and `AZURE_SPEECH_*` values from `.env.example`. Apply pending Payload migrations before using the webhook; production Payload initialization also runs the registered migrations. The Telegram webhook must accept both `message` and `callback_query` updates. When configuring `setWebhook`, keep the existing URL and secret token, set `allowed_updates` to `["message", "callback_query"]`, and do not drop pending updates.

In an authorized private chat, send a brief or voice note, choose a tone and length, and confirm before the bot creates a draft. Use the **Rewrite this** button or `/rewrite` to provide instructions for a separate new draft; the original is not edited or published. Rewrites use the original's text and do not copy images or embeds. `/options` restores the current choices or draft link, and `/cancel` discards a pending brief. Drafts remain available for review in Payload admin. If creation fails, use the new retry button; stale buttons cannot create a draft.

Voice transcription currently supports notes up to 60 seconds; 30-minute recordings are not yet supported. The database stores pending briefs and recent conversation state to survive restarts. Completed or cancelled briefs are removed from the session; inactive conversation rows are deleted lazily when another Telegram update is processed after 30 days. This is not a guaranteed 30-day deletion deadline if the bot receives no updates. Created drafts are retained separately in Payload.

The homepage headline is always the newest published post. Recent posts follow
in the optional queue position order (lowest number first), then by newest
published date. Drafts never appear on the homepage. Queue positions are
edited in a post’s admin sidebar.
The publication date is assigned automatically when a draft is published and
is read-only in the admin.

## Architecture

```mermaid
flowchart LR
  Visitor --> Next["Next.js + Payload CMS"]
  Telegram --> Next
  Next --> DB[(PostgreSQL)]
  Next --> Media["Azure Blob Storage"]
  Next --> Foundry["Azure Foundry"]
  Next --> Speech["Azure Speech F0"]
```
