// Telegram account → app user. The mapping is a char field on res.users so it
// survives KV expiry and a Worker redeploy; only the short-lived link CODE is
// transient state.
import { adminExecute } from './odoo.js';

const FIELD = 'x_studio_telegram_id';

/**
 * The approved app user behind a Telegram id, or null when unlinked.
 * Stored as a string: Telegram ids exceed 2^32 and Odoo char avoids any
 * integer-width surprises.
 */
export async function userFromTelegram(telegramId) {
	if (!telegramId) return null;
	const rows = await adminExecute('res.users', 'search_read', [
		[
			[FIELD, '=', String(telegramId)],
			['x_studio_org_status', '=', 'approved']
		]
	], { fields: ['name', 'company_id'], limit: 1 });
	const u = rows[0];
	if (!u) return null;
	return { uid: u.id, name: u.name, companyId: u.company_id?.[0] ?? null };
}

/**
 * Bind a Telegram id to a user, clearing it from anyone else first — one
 * Telegram account must never be able to post as two app users.
 */
export async function linkTelegram(uid, telegramId) {
	const tg = String(telegramId);
	const others = await adminExecute('res.users', 'search', [[[FIELD, '=', tg], ['id', '!=', uid]]]);
	if (others.length) await adminExecute('res.users', 'write', [others, { [FIELD]: false }]);
	await adminExecute('res.users', 'write', [[uid], { [FIELD]: tg }]);
}

export const unlinkTelegram = (uid) =>
	adminExecute('res.users', 'write', [[uid], { [FIELD]: false }]);

export async function telegramIdOf(uid) {
	const [u] = await adminExecute('res.users', 'read', [[uid]], { fields: [FIELD] });
	return u?.[FIELD] || null;
}

/** Approved members of a company — the "who paid" / "one person" candidates. */
export async function companyMembers(companyId) {
	return adminExecute('res.users', 'search_read', [
		[['company_id', '=', companyId], ['x_studio_org_status', '=', 'approved']]
	], { fields: ['name', 'login'], order: 'name asc' });
}

/** Expense groups for a company. Default group first, then alphabetical. */
export async function companyGroups(companyId) {
	const rows = await adminExecute('x_expense_group', 'search_read', [
		[['x_studio_company_id', '=', companyId]]
	], { fields: ['x_name', 'x_studio_member_ids', 'x_studio_is_default'], order: 'x_name asc' });
	return rows.sort((a, b) => (b.x_studio_is_default ? 1 : 0) - (a.x_studio_is_default ? 1 : 0));
}
