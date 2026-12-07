// Who is allowed to change an expense, and how to ask Odoo for that in a domain.
//
// The web app writes as the user, so `create_uid` identifies the author. The
// Telegram bot writes on the admin key, which would make every bot row look like
// it belongs to the admin — so the bot stamps `x_studio_entered_by_id` with the
// real author instead. Payer is included because the person whose money it was
// should be able to correct the row even if somebody else entered it.
//
// Keep this as the single definition: the web proxy's ownership check, the bot's
// write-time check and the bot's `/e` list must agree, or an expense becomes
// visible-but-uneditable (or worse, editable by the wrong person).

export const OWNER_FIELDS = ['create_uid', 'x_studio_entered_by_id', 'x_studio_payer_id', 'x_studio_date'];

/** m2o fields read back as [id, name]; plain ids also tolerated. */
const idOf = (v) => (Array.isArray(v) ? v[0] : v) || null;

/** @param {object} rec an x_expense read with OWNER_FIELDS @param {number} uid */
export function canEditExpense(rec, uid) {
	if (!rec || !uid) return false;
	return [rec.create_uid, rec.x_studio_entered_by_id, rec.x_studio_payer_id]
		.map(idOf)
		.includes(uid);
}

/** The same rule as an Odoo domain, for listing "expenses I can edit". */
export function ownExpenseDomain(uid) {
	return [
		'|', '|',
		['create_uid', '=', uid],
		['x_studio_entered_by_id', '=', uid],
		['x_studio_payer_id', '=', uid]
	];
}
