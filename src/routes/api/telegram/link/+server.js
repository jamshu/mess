// Account-linking for the Telegram bot, driven from the Account page.
//
// The browser is the only place we know who the user is, so the link starts
// here: we mint a short-lived code, the user opens t.me/<bot>?start=<code>, and
// the bot trades the code for their uid. The code is the only secret in flight
// and it dies after one use (see takeLinkCode) or ten minutes.
import { json } from '@sveltejs/kit';
import { env as publicEnv } from '$env/dynamic/public';
import { requireApprovedUser } from '$lib/server/auth.js';
import { clearSessionCookie } from '$lib/server/session.js';
import { newLinkCode, putLinkCode } from '$lib/server/tgState.js';
import { telegramIdOf, unlinkTelegram } from '$lib/server/tgUser.js';

export const prerender = false;

// PUBLIC_ vars live in $env/dynamic/public — $env/dynamic/private excludes them.
const botName = () => String(publicEnv.PUBLIC_TELEGRAM_BOT_USERNAME || '').replace(/^@/, '');

const fail = (cookies, e) => {
	const status = e?.status || 500;
	if (status === 401) clearSessionCookie(cookies);
	return json({ ok: false, error: e?.message || 'Failed' }, { status });
};

/** Is this account linked, and to which bot? */
export async function GET({ cookies }) {
	try {
		const { uid } = await requireApprovedUser(cookies);
		return json({ ok: true, linked: !!(await telegramIdOf(uid)), bot: botName() });
	} catch (e) {
		return fail(cookies, e);
	}
}

/** Mint a one-time code and the deep link that carries it. */
export async function POST({ cookies, platform }) {
	try {
		const { uid } = await requireApprovedUser(cookies);
		if (!botName()) {
			return json({ ok: false, error: 'Bot is not configured yet' }, { status: 503 });
		}
		const code = newLinkCode();
		await putLinkCode(platform, code, { uid });
		return json({
			ok: true,
			code,
			url: `https://t.me/${botName()}?start=${code}`,
			expiresInMinutes: 10
		});
	} catch (e) {
		return fail(cookies, e);
	}
}

export async function DELETE({ cookies }) {
	try {
		const { uid } = await requireApprovedUser(cookies);
		await unlinkTelegram(uid);
		return json({ ok: true, linked: false });
	} catch (e) {
		return fail(cookies, e);
	}
}
