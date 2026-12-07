// Company balance sheet: who is up, who is down. Shared by the dashboard
// endpoint (reads as the logged-in user) and the Telegram /b command (reads on
// the admin key), so the two can never disagree about what somebody owes.
//
// The arithmetic itself stays in $lib/balance.js — this only gathers the rows
// and shapes the result.
import { adminExecute } from './odoo.js';
import { computeBalances, money, expenseSplitInput, SPLIT_FIELDS } from '$lib/balance.js';
import { expenseDomain } from '$lib/report.js';

/**
 * @param {object} o
 * @param {number} o.companyId
 * @param {number} o.uid                     marks the caller's own row
 * @param {(model:string,method:string,args:any[],kwargs?:object)=>Promise<any>} o.execute
 * @param {string} [o.month]  'YYYY-MM' to scope to one month; '' (default) is all time
 * @returns {Promise<{rows:object[], expenseCount:number}>} rows sorted creditor-first
 */
export async function companyBalances({ companyId, uid, execute, month = '' }) {
	// Every read is company-scoped explicitly: on the bot's admin-key path there
	// are no record rules to do it for us.
	const scope = [['x_studio_company_id', '=', companyId]];
	// Same month-boundary logic the reports page uses. Settlements carry
	// x_studio_date too, so the one domain scopes both — a month view that
	// counted every settlement ever would not balance against its own expenses.
	const dateDom = expenseDomain(month);
	const [expenses, settlements, members] = await Promise.all([
		execute('x_expense', 'search_read', [[...scope, ...dateDom]], {
			fields: ['x_studio_amount', 'x_studio_payer_id', 'x_studio_participant_ids', 'x_studio_date', ...SPLIT_FIELDS]
		}),
		execute('x_settlement', 'search_read', [[...scope, ...dateDom]], {
			fields: ['x_studio_from_id', 'x_studio_to_id', 'x_studio_amount']
		}),
		// approved members of this company, admin-key (id + name only)
		adminExecute('res.users', 'search_read', [
			[['company_id', '=', companyId], ['x_studio_org_status', '=', 'approved']]
		], { fields: ['name'], order: 'name asc' })
	]);

	const bal = computeBalances(
		expenses.map(expenseSplitInput),
		settlements.map((s) => ({
			fromId: s.x_studio_from_id?.[0] || null,
			toId: s.x_studio_to_id?.[0] || null,
			amount: s.x_studio_amount
		})),
		members.map((m) => m.id)
	);

	const rows = members.map((m) => {
		const r = bal.get(m.id) || { paid: 0, cost: 0, sent: 0, received: 0, net: 0 };
		return {
			id: m.id,
			name: m.name,
			isMe: m.id === uid,
			paid: money(r.paid),
			cost: money(r.cost),
			sent: money(r.sent), // settlement cash they PAID out
			received: money(r.received), // settlement cash they RECEIVED
			net: money(r.net)
		};
	});
	// biggest creditor first, then biggest debtor
	rows.sort((a, b) => b.net - a.net);

	return { rows, expenseCount: expenses.length };
}
