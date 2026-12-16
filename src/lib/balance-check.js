// Self-check for balance.js. Run: npm run check:balance
import {
	computeBalances, splitShares, splitSharesRounded, parseSplit, daysInMonth, settleTransfers
} from './balance.js';

const approx = (a, b, msg) => {
	if (Math.abs(a - b) > 1e-6) throw new Error(`FAIL ${msg}: ${a} !== ${b}`);
};
const eqNum = (a, b, msg) => {
	if (a !== b) throw new Error(`FAIL ${msg}: ${a} !== ${b}`);
};

// A(1) pays 90 split over A,B,C → each share 30. A up 60, B and C down 30.
const expenses = [{ amount: 90, payerId: 1, participantIds: [1, 2, 3] }];
let bal = computeBalances(expenses, [], [1, 2, 3]);
approx(bal.get(1).net, 60, 'A net before settle');
approx(bal.get(2).net, -30, 'B net before settle');
approx(bal.get(3).net, -30, 'C net before settle');

// B pays A 30 cash → B settles up, A now only owed 30 (by C).
bal = computeBalances(expenses, [{ fromId: 2, toId: 1, amount: 30 }], [1, 2, 3]);
approx(bal.get(1).net, 30, 'A net after settle');
approx(bal.get(2).net, 0, 'B net after settle');
approx(bal.get(3).net, -30, 'C net after settle');

// Creator-only group: split over just [1] → payer bears full cost, net 0.
bal = computeBalances([{ amount: 50, payerId: 1, participantIds: [1] }], [], [1]);
approx(bal.get(1).net, 0, 'creator-only net');

// Nets conserve: they sum to ~0.
const sum = [...bal.values()].reduce((t, r) => t + r.net, 0);
const sum2 = [
	...computeBalances(expenses, [{ fromId: 2, toId: 1, amount: 30 }], [1, 2, 3]).values()
].reduce((t, r) => t + r.net, 0);
approx(sum, 0, 'creator-only nets sum');
approx(sum2, 0, 'settled nets sum to zero');

console.log('balance-check: all self-checks passed');

/* ---------------------------- weighted splits ---------------------------- */
// A partial-month stay carries a fraction of a normal share and the shortfall
// falls on everyone else — it is never written off.

const w = (pairs) => new Map(pairs);

// THE headline case: SAR 350 over 4, one person at 15/30 days (weight 0.5).
// weights 0.5+1+1+1 = 3.5 → 50 / 100 / 100 / 100.
let shares = splitShares(350, [1, 2, 3, 4], w([[1, 0.5], [2, 1], [3, 1], [4, 1]]));
approx(shares.get(1), 50, 'half-stay share');
approx(shares.get(2), 100, 'full-stay share');
approx([...shares.values()].reduce((t, v) => t + v, 0), 350, 'weighted shares sum to the total');

// No weights at all is still an equal split — the old behaviour, untouched.
shares = splitShares(350, [1, 2, 3, 4]);
approx(shares.get(1), 87.5, 'unweighted share unchanged');

// Every weight zero must NOT produce NaN; fall back to an equal split.
shares = splitShares(100, [1, 2], w([[1, 0], [2, 0]]));
approx(shares.get(1), 50, 'all-zero weights fall back to equal');
approx(shares.get(2), 50, 'all-zero weights fall back to equal (2)');

// A zero-weight participant pays nothing and the rest absorb it.
shares = splitShares(100, [1, 2, 3], w([[1, 0], [2, 1], [3, 1]]));
approx(shares.get(1), 0, 'zero-stay pays nothing');
approx(shares.get(2), 50, 'others absorb the zero-stay share');

// Weighted nets still conserve.
bal = computeBalances(
	[{ amount: 350, payerId: 2, participantIds: [1, 2, 3, 4], weights: w([[1, 0.5], [2, 1], [3, 1], [4, 1]]) }],
	[], [1, 2, 3, 4]
);
approx(bal.get(1).cost, 50, 'weighted cost for the half-stay');
approx(bal.get(2).net, 250, 'payer net = 350 paid - 100 own share');
approx([...bal.values()].reduce((t, r) => t + r.net, 0), 0, 'weighted nets sum to zero');

/* ------------------------- days -> weight, by month ---------------------- */

eqNum(daysInMonth('2026-11-07'), 30, 'November has 30 days');
eqNum(daysInMonth('2026-02-07'), 28, 'February 2026 has 28 days');
eqNum(daysInMonth('2024-02-07'), 29, 'February 2024 is a leap year');
eqNum(daysInMonth('2026-01-31'), 31, 'January has 31 days');
eqNum(daysInMonth(''), 30, 'undated row falls back to a 30-day month');

const row = (values, extra = {}) => ({
	x_studio_is_percentage_wise: true,
	x_studio_split_mode: 'days',
	x_studio_split_values: JSON.stringify(values),
	x_studio_participant_ids: [1, 2],
	x_studio_date: '2026-11-10',
	...extra
});

// 15 of 30 days is 50%...
approx(parseSplit(row({ 1: 15 })).get(1), 0.5, '15/30 days = 0.5');
// ...but 15 of 28 in February is 53.6%, not 50%.
approx(parseSplit(row({ 1: 15 }, { x_studio_date: '2026-02-10' })).get(1), 15 / 28, '15/28 days in February');
// A participant with no entry is a full month.
approx(parseSplit(row({ 1: 15 })).get(2), 1, 'missing entry = full month');
// Stale over-long value clamps to the month rather than exceeding a full share.
approx(parseSplit(row({ 1: 31 })).get(1), 1, 'days clamp to the month length');
// Junk means full month, never NaN.
approx(parseSplit(row({ 1: 'abc' })).get(1), 1, 'unparseable value = full month');
approx(parseSplit(row({ 1: -5 })).get(1), 1, 'negative value = full month');
// A uid in the JSON that is no longer a participant is simply ignored.
eqNum(parseSplit(row({ 99: 1 })).size, 2, 'non-participant uid ignored');
// percent mode
approx(parseSplit(row({ 1: 50 }, { x_studio_split_mode: 'percent' })).get(1), 0.5, '50 percent = 0.5');
approx(parseSplit(row({ 1: 150 }, { x_studio_split_mode: 'percent' })).get(1), 1, 'percent clamps at 100');
// flag off, or unreadable JSON -> equal split
eqNum(parseSplit(row({ 1: 15 }, { x_studio_is_percentage_wise: false })), null, 'flag off = no weights');
eqNum(parseSplit(row({}, { x_studio_split_values: '{oops' })), null, 'bad JSON = no weights');

/* -------------------- display rounding adds up exactly ------------------- */
// 100 / 3 is 33.333...; the displayed figures must still total 100.00.
const disp = splitSharesRounded(100, [1, 2, 3]);
approx([...disp.values()].reduce((t, v) => t + v, 0), 100, 'rounded shares sum to the total');

/* ------------------------- settle everyone in one go ---------------------- */
const tx = settleTransfers([{ id: 1, net: 60 }, { id: 2, net: -30 }, { id: 3, net: -30 }]);
eqNum(tx.length, 2, 'two transfers settle A+60 / B-30 / C-30');
eqNum(tx.every((t) => t.toId === 1 && t.amount === 30), true, 'B and C each pay A 30');
// Feed the transfers back: everyone lands on zero.
const mixed = [{ amount: 100, payerId: 1, participantIds: [1, 2, 3] }, { amount: 45.5, payerId: 2, participantIds: [2, 3, 4] }];
const before = computeBalances(mixed, [], [1, 2, 3, 4]);
const after = computeBalances(mixed, settleTransfers([...before].map(([id, r]) => ({ id, net: r.net }))), [1, 2, 3, 4]);
for (const [id, r] of after) if (Math.abs(r.net) > 0.01) throw new Error(`FAIL settle leaves ${id} at ${r.net}`);
eqNum(settleTransfers([{ id: 1, net: 0 }, { id: 2, net: 0.001 }]).length, 0, 'nothing to settle = no transfers');

console.log('balance-check: weighted-split self-checks passed');
