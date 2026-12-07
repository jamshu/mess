// Short-lived Telegram state in Workers KV: in-flight drafts, update dedupe and
// account-link codes. Everything here is disposable — the durable half of the
// link (telegram id → user) lives on res.users.
//
// Keys are scoped by the TELEGRAM USER, never by chat: two housemates drafting
// an expense in the same group chat must not share one draft.

const DRAFT_TTL = 600; // 10 min — long enough to finish, short enough to forget
const LINK_TTL = 600;
const DUP_TTL = 300;

// `vite dev` has no platform.env, so fall back to process memory. Single-isolate
// and lost on reload, which is fine for local testing and never used in prod.
const memory = new Map();

function store(platform) {
	const kv = platform?.env?.TG_KV;
	if (kv) return kv;
	return {
		async get(key, type) {
			const hit = memory.get(key);
			if (!hit || hit.expires < Date.now()) { memory.delete(key); return null; }
			return type === 'json' ? JSON.parse(hit.value) : hit.value;
		},
		async put(key, value, opts = {}) {
			memory.set(key, {
				value,
				expires: Date.now() + (opts.expirationTtl || DRAFT_TTL) * 1000
			});
		},
		async delete(key) { memory.delete(key); }
	};
}

const draftKey = (chatId, userId) => `draft:${chatId}:${userId}`;

export const getDraft = (platform, chatId, userId) =>
	store(platform).get(draftKey(chatId, userId), 'json');

export const setDraft = (platform, chatId, userId, draft) =>
	store(platform).put(draftKey(chatId, userId), JSON.stringify(draft), { expirationTtl: DRAFT_TTL });

export const clearDraft = (platform, chatId, userId) =>
	store(platform).delete(draftKey(chatId, userId));

/**
 * True when this update_id has already been handled. Telegram redelivers any
 * update it didn't get a 200 for, so without this a slow Odoo write turns into
 * two identical expenses.
 */
export async function alreadyHandled(platform, updateId) {
	if (!updateId) return false;
	const kv = store(platform);
	const key = `dup:${updateId}`;
	if (await kv.get(key)) return true;
	await kv.put(key, '1', { expirationTtl: DUP_TTL });
	return false;
}

export function newLinkCode() {
	// Ambiguous glyphs (0/O, 1/I) left out — this gets retyped by hand.
	const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
	const bytes = crypto.getRandomValues(new Uint8Array(6));
	return [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
}

export const putLinkCode = (platform, code, payload) =>
	store(platform).put(`link:${code}`, JSON.stringify(payload), { expirationTtl: LINK_TTL });

/** Read a link code and burn it — one code, one account, one use. */
export async function takeLinkCode(platform, code) {
	const kv = store(platform);
	const key = `link:${String(code || '').toUpperCase()}`;
	const found = await kv.get(key, 'json');
	if (found) await kv.delete(key);
	return found;
}
