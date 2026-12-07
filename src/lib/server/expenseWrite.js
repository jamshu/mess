// The one place an expense row is written. Creating an expense is never just a
// `create`: it must also notify the participants and drop the cached monthly
// report, or the PWA shows stale numbers and nobody hears about the spend.
//
// Two callers need that same sequence — the web proxy (/api/odoo, running as the
// logged-in user's Odoo session) and the Telegram bot (running on the admin key)
// — so the Odoo call itself is injected as `execute` and only the surrounding
// steps live here. Adding a third writer means calling these, not copying them.
import { adminExecute } from './odoo.js';
import { sendToUser, background } from './push.js';
import { purgeReportCache } from './reportCache.js';
import { splitShares, parseSplit, SPLIT_MODES } from '$lib/balance.js';

const MODEL = 'x_expense';

/** Participants arrive as [[6, 0, [ids]]]; pull the plain id list back out. */
export function participantsOf(values) {
	const cmd = values?.x_studio_participant_ids;
	return Array.isArray(cmd?.[0]) ? cmd[0][2] || [] : Array.isArray(cmd) ? cmd : [];
}

const monthOf = (values) => String(values?.x_studio_date || '').slice(0, 7);

/**
 * Sanitise the weighted-split fields before they reach Odoo. The proxy hands
 * `data` through untouched, and this is money math reachable from both the web
 * form and the bot, so it gets checked once here rather than trusted twice.
 *
 * Only touches keys the payload actually carries: an update that just renames an
 * expense must not wipe its weights. Values are clamped loosely (the exact
 * per-month clamp happens on read in balance.js, which knows the real month).
 */
export function normalizeSplit(values) {
	const out = { ...values };
	const hasFlag = 'x_studio_is_percentage_wise' in out;
	const hasData = 'x_studio_split_values' in out || 'x_studio_split_mode' in out;
	if (!hasFlag && !hasData) return out;

	if (hasFlag && !out.x_studio_is_percentage_wise) {
		// Toggled off: clear the weights too, so re-enabling later can't silently
		// resurrect numbers the user thought they had discarded.
		out.x_studio_is_percentage_wise = false;
		out.x_studio_split_mode = false;
		out.x_studio_split_values = false;
		return out;
	}

	out.x_studio_is_percentage_wise = true;
	const mode = SPLIT_MODES.includes(out.x_studio_split_mode) ? out.x_studio_split_mode : 'days';
	out.x_studio_split_mode = mode;
	const cap = mode === 'percent' ? 100 : 31;

	let raw = out.x_studio_split_values;
	if (typeof raw === 'string') {
		try { raw = JSON.parse(raw || '{}'); } catch { raw = {}; }
	}
	const clean = {};
	if (raw && typeof raw === 'object') {
		for (const [key, v] of Object.entries(raw)) {
			const uid = Number(key);
			const n = Number(v);
			if (!Number.isInteger(uid) || uid <= 0) continue;
			if (v === '' || v == null || !Number.isFinite(n) || n < 0) continue;
			clean[uid] = Math.min(n, cap);
		}
	}
	out.x_studio_split_values = JSON.stringify(clean);
	return out;
}

/**
 * Create an expense, then notify + invalidate.
 * @param {object} o
 * @param {(model:string,method:string,args:any[],kwargs?:object)=>Promise<any>} o.execute
 * @param {object} o.values           Odoo field values
 * @param {number} o.uid              acting user (push sender, cache key)
 * @param {number|null} o.companyId   tenant; filled in when absent
 * @param {object} o.platform         for waitUntil + the edge cache
 */
export async function createExpense({ execute, values, uid, companyId, platform }) {
	const vals = normalizeSplit(values);
	if (companyId && !vals.x_studio_company_id) vals.x_studio_company_id = companyId;
	const id = await execute(MODEL, 'create', [vals]);
	afterWrite({ platform, companyId, uid, months: [monthOf(vals)] });
	background(platform, notifyNewExpense(uid, id, vals));
	return id;
}

/**
 * Update an expense, then invalidate. Pass `prevDate` so the row's OLD month is
 * purged too — move an expense across a month boundary and purging only the new
 * month leaves the old summary wrong.
 */
export async function updateExpense({ execute, id, values, uid, companyId, platform, prevDate }) {
	const vals = normalizeSplit(values);
	const result = await execute(MODEL, 'write', [[Number(id)], vals]);
	afterWrite({
		platform,
		companyId,
		uid,
		months: [monthOf(vals), String(prevDate || '').slice(0, 7)]
	});
	return result;
}

function afterWrite({ platform, companyId, uid, months }) {
	background(platform, purgeReportCache(platform, companyId, uid, months.filter(Boolean)));
}

/** Push each participant (except the creator) when an expense is added. */
async function notifyNewExpense(creatorUid, expenseId, values) {
	const parts = participantsOf(values);
	const targets = parts.filter((u) => u !== creatorUid);
	if (!targets.length) return;
	const [creator] = await adminExecute('res.users', 'read', [[creatorUid]], { fields: ['name'] });

	// Shares can differ per person now, so each target is told THEIR share
	// rather than everyone getting the same amount/n.
	const shares = splitShares(values.x_studio_amount, parts, parseSplit({
		...values,
		x_studio_participant_ids: parts
	}));
	const title = `${creator?.name || 'Someone'} added "${values.x_name}"`;

	await Promise.allSettled(targets.map((u) => sendToUser(u, {
		title,
		body: `Your share: ${(shares.get(u) || 0).toFixed(2)}`,
		url: `/expense/${expenseId}`
	})));
}
