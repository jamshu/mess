// Telegram webhook. Must live under /api/ — wrangler.toml's run_worker_first
// only routes those to the Worker; anywhere else Telegram would get the SPA
// shell back and every update would silently vanish.
import { json, text } from '@sveltejs/kit';
import { env } from '$env/dynamic/private';
import { assertConfigured } from '$lib/server/odoo.js';
import { assertBotConfigured } from '$lib/server/telegram.js';
import { handleUpdate } from '$lib/server/tgFlows.js';
import { alreadyHandled } from '$lib/server/tgState.js';

export const prerender = false;

export async function POST({ request, platform }) {
	// Anyone can POST here, so the shared secret is the only thing standing
	// between the open internet and writes to someone's expense ledger.
	const secret = env.TELEGRAM_WEBHOOK_SECRET;
	if (!secret || request.headers.get('x-telegram-bot-api-secret-token') !== secret) {
		return json({ ok: false }, { status: 401 });
	}

	let update;
	try {
		update = await request.json();
	} catch {
		return text('ok'); // malformed body: ack and drop, retrying won't help
	}

	// Telegram redelivers any update it did not get a 200 for. Without this a
	// slow Odoo write that times out downstream comes back and books the
	// expense a second time.
	if (await alreadyHandled(platform, update.update_id)) return text('ok');

	try {
		assertConfigured();
		assertBotConfigured();
		await handleUpdate(update, platform);
	} catch (err) {
		// Swallow deliberately: anything other than 200 puts Telegram into a
		// retry loop against a handler that already ran. The user is told in
		// chat by the flow code; this is the last-resort net.
		console.error('telegram update failed:', err);
	}
	return text('ok');
}
