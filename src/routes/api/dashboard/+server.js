// Balance dashboard: per-member paid / cost / net for the caller's company.
// Reads run as the logged-in user so record rules keep it tenant-scoped; the
// gathering + math live in $lib/server/balances.js, shared with the Telegram
// /b command so the two can't drift.
import { json } from '@sveltejs/kit';
import { assertConfigured, sessionCallKw } from '$lib/server/odoo.js';
import { requireApprovedUser } from '$lib/server/auth.js';
import { clearSessionCookie, refreshSessionCookie } from '$lib/server/session.js';
import { companyBalances } from '$lib/server/balances.js';

export const prerender = false;

export async function GET({ cookies }) {
	try {
		assertConfigured();
		const { uid, sid, ctx } = await requireApprovedUser(cookies);
		const { orgRole, orgStatus, ...odooCtx } = ctx;
		const companyId = odooCtx.allowed_company_ids?.[0] ?? null;
		if (!companyId) return json({ ok: false, error: 'No organization' }, { status: 400 });

		const call = async (model, method, args, kwargs = {}) => {
			const { result, sessionId } = await sessionCallKw(sid, model, method, args, {
				...kwargs,
				context: odooCtx
			});
			refreshSessionCookie(cookies, sessionId, sid);
			return result;
		};

		const { rows, expenseCount } = await companyBalances({ companyId, uid, execute: call });

		return json({ ok: true, me: uid, rows, expenseCount });
	} catch (error) {
		const status = error?.status || 500;
		if (status === 401) clearSessionCookie(cookies);
		return json({ ok: false, error: error?.message || 'Failed' }, { status });
	}
}
