// Pure balance math, shared by the dashboard endpoint. No imports, no I/O, so it
// bundles cleanly for the Cloudflare Worker AND imports straight into the Svelte
// pages. Self-check lives in balance-check.js (npm run check:balance) to keep
// this file free of any Node surface.
//
// Model: an expense is paid by one user and split over its frozen participant
// list. The split is EQUAL by default (share = amount / n). An expense may opt
// into a WEIGHTED split for partial-month stays — someone present 15 of 30 days
// carries half a normal share and the shortfall falls on everyone else:
//
//   share_i = amount * w_i / sum(w)
//
// A settlement is cash "from -> to" that rebalances nets without touching any
// expense.
//
//   net(u) = (paid by u - u's share of expenses) + (u sent) - (u received)
//
// net > 0  -> the group owes u (u is up).   net < 0 -> u owes the group.
// The nets always sum to ~0 (money is conserved); rounding is the only drift.

/**
 * The Odoo fields that carry a weighted split. EVERY search_read whose rows feed
 * share math must spread these into its field list — a caller that forgets them
 * gets an equal split with no error, which is wrong money shown confidently.
 */
export const SPLIT_FIELDS = [
	'x_studio_is_percentage_wise',
	'x_studio_split_mode',
	'x_studio_split_values'
];

export const SPLIT_MODES = ['days', 'percent'];

/** Real length of the month an ISO date falls in. 15 days is 50% in a 30-day month, 53.6% in February. */
export function daysInMonth(isoDate) {
	const m = String(isoDate || '').match(/^(\d{4})-(\d{2})/);
	// Undated row: 30 is the neutral month, and every entry is scaled the same
	// way, so the resulting shares are still proportionally right.
	if (!m) return 30;
	return new Date(Date.UTC(Number(m[1]), Number(m[2]), 0)).getUTCDate();
}

/**
 * One stored value -> a 0..1 weight. Clamping happens HERE, on read, not only at
 * entry: stored rows go stale (a 31 saved against a 31-day month, then the date
 * moved to a 30-day one) and nothing stops them being edited in Odoo directly.
 * Anything blank, negative or unparseable means "was here all month".
 */
function weightOf(raw, full) {
	if (raw == null || raw === '') return 1;
	const n = Number(raw);
	if (!Number.isFinite(n) || n < 0) return 1;
	return Math.min(n, full) / full;
}

/**
 * An expense row -> Map<uid, weight>, or null when it splits equally.
 *
 * Iterates the PARTICIPANTS and looks each one up in the stored JSON — never the
 * other way round. So a uid left in the JSON after being dropped from the split
 * is ignored, and a participant with no entry defaults to a full share. That is
 * what lets the Telegram bot replace participant_ids without touching the
 * weights and still land somewhere sane.
 */
export function parseSplit(ex) {
	if (!ex?.x_studio_is_percentage_wise) return null;
	let raw;
	try {
		raw = JSON.parse(ex.x_studio_split_values || '{}');
	} catch {
		return null; // unreadable JSON -> fall back to an equal split
	}
	if (!raw || typeof raw !== 'object') return null;

	const percent = ex.x_studio_split_mode === 'percent';
	const full = percent ? 100 : daysInMonth(ex.x_studio_date);
	const weights = new Map();
	for (const id of ex.x_studio_participant_ids || []) {
		weights.set(id, weightOf(raw[id], full));
	}
	return weights;
}

/**
 * Split `amount` across `participantIds`. `weights` null (or unusable) means an
 * equal split, so every existing caller keeps its exact previous numbers.
 * @returns {Map<number, number>} uid -> share
 */
export function splitShares(amount, participantIds, weights = null) {
	const ids = participantIds || [];
	const shares = new Map();
	if (!ids.length) return shares;
	const amt = Number(amount) || 0;

	const w = ids.map((id) => {
		const v = weights ? Number(weights.get(id)) : 1;
		return Number.isFinite(v) && v > 0 ? v : 0;
	});
	let total = w.reduce((t, v) => t + v, 0);
	// Every weight zero -> equal split. Without this `amt * 0 / 0` is NaN, and
	// money()'s `Number(n) || 0` would quietly render it as 0: balances silently
	// wrong, and conservation broken with nothing on screen to show it.
	if (!(total > 0)) {
		w.fill(1);
		total = ids.length;
	}

	ids.forEach((id, i) => shares.set(id, (amt * w[i]) / total));
	return shares;
}

/**
 * Display-only: the same split, rounded to whole cents by largest remainder so
 * the per-person figures actually add up to the total. The ledger itself keeps
 * accumulating exact floats and rounds once at the end (see `money`), which is
 * why this is not used there.
 */
export function splitSharesRounded(amount, participantIds, weights = null) {
	const exact = splitShares(amount, participantIds, weights);
	const target = Math.round((Number(amount) || 0) * 100);
	const rows = [...exact.entries()].map(([id, v]) => {
		const c = Math.floor(v * 100 + 1e-9);
		return { id, c, rem: v * 100 - c };
	});
	let left = target - rows.reduce((t, r) => t + r.c, 0);
	// hand the leftover cents to the biggest remainders first
	[...rows].sort((a, b) => b.rem - a.rem).forEach((r) => {
		if (left > 0) { r.c++; left--; }
	});
	return new Map(rows.map((r) => [r.id, r.c / 100]));
}

/**
 * An Odoo x_expense row -> the shape computeBalances wants. One mapper so the
 * split fields can't be read correctly in one place and forgotten in the next.
 */
export const expenseSplitInput = (ex) => ({
	amount: ex.x_studio_amount,
	payerId: ex.x_studio_payer_id?.[0] || null,
	participantIds: ex.x_studio_participant_ids || [],
	weights: parseSplit(ex)
});

/**
 * @param {{amount:number, payerId:number, participantIds:number[], weights?:Map<number,number>|null}[]} expenses
 * @param {{fromId:number, toId:number, amount:number}[]} settlements
 * @param {number[]} userIds  everyone to report on (payers/participants included even if absent here)
 * @returns {Map<number,{paid:number,cost:number,sent:number,received:number,net:number}>}
 */
export function computeBalances(expenses, settlements, userIds = []) {
	const acc = new Map();
	const row = (id) => {
		let r = acc.get(id);
		if (!r) { r = { paid: 0, cost: 0, sent: 0, received: 0, net: 0 }; acc.set(id, r); }
		return r;
	};
	for (const id of userIds) row(id);

	for (const e of expenses) {
		const amount = Number(e.amount) || 0;
		if (e.payerId) row(e.payerId).paid += amount;
		for (const [uid, share] of splitShares(amount, e.participantIds, e.weights)) {
			row(uid).cost += share;
		}
	}

	for (const s of settlements) {
		const amount = Number(s.amount) || 0;
		if (s.fromId) row(s.fromId).sent += amount;
		if (s.toId) row(s.toId).received += amount;
	}

	for (const r of acc.values()) {
		r.net = r.paid - r.cost + r.sent - r.received;
	}
	return acc;
}

/** Round to 2dp for display without accumulating float noise. */
export const money = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * Who pays whom to bring every net to zero. Greedy: biggest debtor pays biggest
 * creditor, whichever hits zero drops out — at most n-1 transfers. Works in
 * whole cents so float noise can't leave a 0.004 stub or a phantom transfer.
 * @param {{id:number, net:number}[]} rows
 * @returns {{fromId:number, toId:number, amount:number}[]}
 */
export function settleTransfers(rows) {
	const cents = (rows || []).map((r) => ({ id: r.id, c: Math.round((Number(r.net) || 0) * 100) }));
	const debtors = cents.filter((r) => r.c < 0).map((r) => ({ id: r.id, c: -r.c })).sort((a, b) => b.c - a.c);
	const creditors = cents.filter((r) => r.c > 0).sort((a, b) => b.c - a.c);
	const out = [];
	let d = 0, k = 0;
	while (d < debtors.length && k < creditors.length) {
		const c = Math.min(debtors[d].c, creditors[k].c);
		out.push({ fromId: debtors[d].id, toId: creditors[k].id, amount: c / 100 });
		debtors[d].c -= c;
		creditors[k].c -= c;
		if (!debtors[d].c) d++;
		if (!creditors[k].c) k++;
	}
	return out;
}
