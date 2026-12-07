// Thin Telegram Bot API client + command parsing. No SDK: the Bot API is plain
// JSON over HTTPS and a dependency here would have to be Workers-compatible.
import { env } from '$env/dynamic/private';

const api = (method) => `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`;

/** Local testing: log what we WOULD send instead of posting to a fake chat_id. */
const dryRun = () => env.TELEGRAM_DRY_RUN === '1';

export function assertBotConfigured() {
	if (!env.TELEGRAM_BOT_TOKEN) {
		const e = new Error('TELEGRAM_BOT_TOKEN is not set');
		e.status = 503;
		throw e;
	}
}

/**
 * Call a Bot API method. Never throws on a Telegram-level error — a failed
 * sendMessage must not abort the update handler and make us return non-200,
 * which Telegram would retry (and we'd write the expense twice).
 */
export async function callApi(method, body) {
	if (dryRun()) {
		console.log(`[telegram:dry-run] ${method} ${JSON.stringify(body)}`);
		return { ok: true, result: { message_id: 1 }, dryRun: true };
	}
	try {
		const res = await fetch(api(method), {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body)
		});
		const data = await res.json();
		if (!data.ok) console.error(`telegram ${method} failed:`, data.description);
		return data;
	} catch (e) {
		console.error(`telegram ${method} threw:`, e?.message);
		return { ok: false };
	}
}

export const sendMessage = (chat_id, text, extra = {}) =>
	callApi('sendMessage', { chat_id, text, parse_mode: 'HTML', ...extra });

export const editMessageText = (chat_id, message_id, text, extra = {}) =>
	callApi('editMessageText', { chat_id, message_id, text, parse_mode: 'HTML', ...extra });

/**
 * Answer a callback query. MUST be called for every callback or the button
 * keeps its loading spinner forever.
 */
export const answerCallback = (id, text = '', alert = false) =>
	callApi('answerCallbackQuery', { callback_query_id: id, text, show_alert: alert });

/**
 * Ask for a free-text answer. force_reply is not cosmetic: with privacy mode on
 * (the default, and what we want in a group) the bot only receives commands and
 * replies to its own messages, so a plain "type the amount" prompt would never
 * get an answer in a group chat. `selective` keeps the reply box from popping up
 * for everyone else in the room.
 */
export function askForReply(chat_id, text, { replyTo, mention } = {}, extra = {}) {
	// `selective` only raises the reply box for users the message @mentions, or
	// for the author of the message we are replying to. Without one of those a
	// group prompt targets nobody and the answer never comes. Commands give us a
	// message to reply to; callbacks do not, so those carry an inline mention.
	const body = mention
		? `<a href="tg://user?id=${mention.id}">${mention.name}</a> ${text}`
		: text;
	return sendMessage(chat_id, body, {
		reply_markup: { force_reply: true, selective: true },
		...(replyTo
			? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } }
			: {}),
		...extra
	});
}

export const inlineKeyboard = (rows) => ({ reply_markup: { inline_keyboard: rows } });

/** Lay buttons out n-per-row so long member lists stay tappable. */
export function buttonGrid(buttons, perRow = 2) {
	const rows = [];
	for (let i = 0; i < buttons.length; i += perRow) rows.push(buttons.slice(i, i + perRow));
	return rows;
}

/**
 * "/a@MessBot tea 250" → { cmd: 'a', args: 'tea 250' }.
 * Group chats append @botname to commands; without stripping it every command
 * silently stops working the moment the bot is added to a group.
 */
export function parseCommand(text) {
	const m = String(text || '').trim().match(/^\/([a-z_]+)(?:@\S+)?(?:\s+([\s\S]*))?$/i);
	if (!m) return null;
	return { cmd: m[1].toLowerCase(), args: (m[2] || '').trim() };
}
