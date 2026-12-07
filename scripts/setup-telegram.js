// Point the Telegram bot at this deployment and publish its command list.
// Idempotent — safe to re-run after every deploy.
//
//   node --env-file=.env scripts/setup-telegram.js
//
// Needs TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET and PUBLIC_APP_URL.

const token = process.env.TELEGRAM_BOT_TOKEN;
const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
const appUrl = (process.env.PUBLIC_APP_URL || '').replace(/\/$/, '');

function requireEnv() {
	const missing = [
		['TELEGRAM_BOT_TOKEN', token],
		['TELEGRAM_WEBHOOK_SECRET', secret],
		['PUBLIC_APP_URL', appUrl]
	].filter(([, v]) => !v).map(([k]) => k);
	if (missing.length) {
		console.error(`Missing: ${missing.join(', ')}`);
		console.error('Set them in .env (and as Worker secrets for production).');
		process.exit(1);
	}
	if (!appUrl.startsWith('https://')) {
		console.error('PUBLIC_APP_URL must be https:// — Telegram refuses plain http webhooks.');
		process.exit(1);
	}
}

async function api(method, body) {
	const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body)
	});
	const data = await res.json();
	if (!data.ok) throw new Error(`${method}: ${data.description}`);
	return data.result;
}

const COMMANDS = [
	{ command: 'a', description: 'Add an expense — /a tea 250' },
	{ command: 'e', description: 'Edit one of your recent expenses' },
	{ command: 'l', description: "This month's expenses" },
	{ command: 's', description: "This month per person — paid, share, net" },
	{ command: 'b', description: 'Balances — who owes whom' },
	{ command: 'unlink', description: 'Disconnect this Telegram account' }
];

async function main() {
	requireEnv();

	const me = await api('getMe', {});
	console.log(`Bot: @${me.username} (${me.first_name})`);

	const url = `${appUrl}/api/telegram`;
	await api('setWebhook', {
		url,
		secret_token: secret,
		// Nothing else is acted on, and asking for less keeps group chatter out.
		allowed_updates: ['message', 'callback_query'],
		// LOAD-BEARING. Telegram fans updates out over many parallel connections
		// by default, so a double-tapped Save button arrives as two CONCURRENT
		// requests: both read the draft before either clears it, and the expense
		// is written twice. Serial delivery makes the second tap find no draft.
		// At mess scale there is nothing to gain from concurrency anyway.
		max_connections: 1,
		drop_pending_updates: true
	});
	console.log(`  + webhook ${url}`);

	await api('setMyCommands', { commands: COMMANDS });
	console.log(`  + commands ${COMMANDS.map((c) => '/' + c.command).join(' ')}`);

	const info = await api('getWebhookInfo', {});
	console.log(`  pending: ${info.pending_update_count}${info.last_error_message ? `, last error: ${info.last_error_message}` : ''}`);
	console.log(`\nDone. Set PUBLIC_TELEGRAM_BOT_USERNAME=${me.username} so the app can build link URLs.`);
}

main().catch((e) => {
	console.error(e.message);
	process.exit(1);
});
