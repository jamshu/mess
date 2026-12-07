# sv

Everything you need to build a Svelte project, powered by [`sv`](https://github.com/sveltejs/cli).

## Creating a project

If you're seeing this, you've probably already done this step. Congrats!

```sh
# create a new project
npx sv create my-app
```

To recreate this project with the same configuration:

```sh
# recreate this project
npx sv@0.16.2 create --template minimal --no-types --install npm .
```

## Developing

Once you've created a project and installed dependencies with `npm install` (or `pnpm install` or `yarn`), start a development server:

```sh
npm run dev

# or start the server and open the app in a new browser tab
npm run dev -- --open
```

## Building

To create a production version of your app:

```sh
npm run build
```

You can preview the production build with `npm run preview`.

> To deploy your app, you may need to install an [adapter](https://svelte.dev/docs/kit/adapters) for your target environment.

## Telegram bot

Adds `/a` (add expense), `/e` (edit), `/l` (this month's expenses), `/s`
(per-person summary) and `/b` (balances) in Telegram. Optional —
the app runs fine without it.

```bash
# 1. Create the bot with @BotFather, copy the token.
#    Keep privacy mode ENABLED; the bot uses force_reply, which still works.

# 2. Drafts and link codes live in KV. Create the namespace and paste the id
#    into the TG_KV binding in wrangler.toml.
wrangler kv namespace create TG_KV

# 3. Secrets (production)
wrangler secret put TELEGRAM_BOT_TOKEN
wrangler secret put TELEGRAM_WEBHOOK_SECRET   # any long random string

# 4. PUBLIC_APP_URL and PUBLIC_TELEGRAM_BOT_USERNAME are read at runtime, so
#    they go in .env for local dev AND as Worker vars for production -- either
#    a [vars] block in wrangler.toml or the dashboard. Without them the bot
#    sends no expense links and the Account page cannot build the t.me URL.

# 5. Provision the Odoo fields FIRST: the web app now reads
#    x_studio_entered_by_id on every expense edit, so deploying before this
#    breaks editing for everyone.
npm run setup:odoo
npm run deploy
npm run setup:telegram
```

Each person links their own account once: **Account → Link Telegram**, then open
the `t.me` link it gives them. The code is single-use and expires in 10 minutes.

Local testing without a real chat: set `TELEGRAM_DRY_RUN=1` and outbound Bot API
calls are logged instead of sent.

### Notes

- The webhook must stay under `/api/` — `run_worker_first` in `wrangler.toml`
  only routes those to the Worker.
- The bot writes on the admin key, so `create_uid` is the admin. The real author
  is recorded in `x_studio_entered_by_id`; `src/lib/server/expenseOwner.js` holds
  the one rule (creator, enterer or payer) that decides who may edit a row.
