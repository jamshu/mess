// Data proxy for expenses / groups / settlements. Every call runs as the
// LOGGED-IN user via their Odoo web session (not the admin key), so record rules
// isolate each tenant. The proxy adds: model whitelist, org approval gate,
// company hard-scoping on reads, company auto-fill on create, and an ownership
// check on update/delete. Comments (voice/image) go through the dedicated
// /api/expenses/[id]/comments endpoints, not this generic proxy.
import { json } from '@sveltejs/kit';
import { assertConfigured, sessionCallKw } from '$lib/server/odoo.js';
import { requireApprovedUser } from '$lib/server/auth.js';
import { clearSessionCookie, refreshSessionCookie } from '$lib/server/session.js';
import { createExpense, updateExpense } from '$lib/server/expenseWrite.js';
import { background } from '$lib/server/push.js';
import { purgeReportCache } from '$lib/server/reportCache.js';
import { canEditExpense, OWNER_FIELDS } from '$lib/server/expenseOwner.js';

export const prerender = false;

// body: { action: create|search|update|delete, model: expenses|groups|settlements, data }
const MODELS = {
	expenses: 'x_expense',
	groups: 'x_expense_group',
	settlements: 'x_settlement'
};

export async function POST({ request, cookies, platform }) {
	try {
		assertConfigured();
		const { uid, sid, ctx } = await requireApprovedUser(cookies);

		const { action, model: modelKey = 'expenses', data } = await request.json();
		const MODEL = MODELS[modelKey];
		if (!MODEL) return json({ success: false, error: 'Invalid model' }, { status: 400 });

		const { orgRole, orgStatus, ...odooCtx } = ctx;
		const companyId = odooCtx.allowed_company_ids?.[0] ?? null;

		const call = async (method, args, kwargs = {}) => {
			const { result, sessionId } = await sessionCallKw(sid, MODEL, method, args, {
				...kwargs,
				context: odooCtx
			});
			refreshSessionCookie(cookies, sessionId, sid);
			return result;
		};
		// expenseWrite wants a (model, method, …) signature; every write here is on MODEL.
		const execute = (_model, method, args, kwargs) => call(method, args, kwargs);

		// Only the owner may mutate/remove a row. For expenses that means creator,
		// enterer or payer — a Telegram-added expense has create_uid = admin, so a
		// create_uid-only test would lock the real author out of their own row.
		const assertOwner = async (id, msg) => {
			if (modelKey === 'expenses') {
				const [rec] = await call('read', [[Number(id)]], { fields: OWNER_FIELDS });
				if (canEditExpense(rec, uid)) return rec;
				const e = new Error(msg);
				e.status = 403;
				throw e;
			}
			const [rec] = await call('read', [[Number(id)]], { fields: ['create_uid'] });
			if (rec?.create_uid?.[0] !== uid) {
				const e = new Error(msg);
				e.status = 403;
				throw e;
			}
			return rec;
		};

		switch (action) {
			case 'create': {
				if (modelKey === 'expenses') {
					const id = await createExpense({
						execute,
						values: data,
						uid,
						companyId,
						platform
					});
					return json({ success: true, id });
				}
				const values = { ...data };
				if (companyId && !values.x_studio_company_id) values.x_studio_company_id = companyId;
				const id = await call('create', [values]);
				// A settlement moves money too, so it invalidates the same summaries.
				if (modelKey === 'settlements') {
					const month = String(values.x_studio_date || '').slice(0, 7);
					background(platform, purgeReportCache(platform, companyId, uid, [month]));
				}
				return json({ success: true, id });
			}

			case 'search': {
				const { domain = [], fields = [], order, limit } = data || {};
				// Hard-scope to the caller's tenant so a loose record rule can't leak
				// another company's rows into the app.
				const scope = companyId
					? [['x_studio_company_id', '=', companyId]]
					: [['create_uid', '=', uid]];
				const kwargs = { fields };
				if (order) kwargs.order = order;
				if (limit) kwargs.limit = limit;
				return json({
					success: true,
					results: await call('search_read', [[...scope, ...domain]], kwargs)
				});
			}

			case 'update': {
				const { id, values } = data;
				const prev = await assertOwner(id, 'Not yours to edit');
				if (modelKey === 'expenses') {
					return json({
						success: true,
						result: await updateExpense({
							execute,
							id,
							values,
							uid,
							companyId,
							platform,
							prevDate: prev?.x_studio_date
						})
					});
				}
				return json({ success: true, result: await call('write', [[Number(id)], values]) });
			}

			case 'delete': {
				const { id } = data;
				await assertOwner(id, 'Not yours to delete');
				return json({ success: true, result: await call('unlink', [[Number(id)]]) });
			}

			default:
				return json({ success: false, error: 'Invalid action' }, { status: 400 });
		}
	} catch (error) {
		const status = error?.status || 500;
		if (status === 401) clearSessionCookie(cookies);
		console.error('Odoo API Error:', error);
		return json(
			{ success: false, error: error instanceof Error ? error.message : 'Unknown error' },
			{ status }
		);
	}
}
