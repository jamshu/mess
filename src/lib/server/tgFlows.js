// The Telegram conversation itself: /a add, /e edit, /b balance, plus account
// linking. The webhook route stays a thin shell around this.
//
// Shape of the conversation: a command either has everything it needs (then we
// go straight to buttons) or asks for the missing piece with force_reply. Every
// subsequent choice EDITS the same message rather than posting a new one, so a
// finished expense leaves one tidy card in the chat instead of six messages.
//
// All Odoo access here is on the admin key, because a bot has no browser
// session. Three consequences, all load-bearing:
//   1. record rules don't apply, so every domain carries the company explicitly;
//   2. create_uid would be the admin, so we stamp x_studio_entered_by_id with
//      the real author (see expenseOwner.js);
//   3. callback_data is attacker-controlled — a modified client can send any
//      bytes it likes — and nothing downstream will second-guess a user id, so
//      every id off a button is checked against what we actually offered.
import { env as publicEnv } from '$env/dynamic/public';
import { adminExecute } from './odoo.js';
import { createExpense, updateExpense } from './expenseWrite.js';
import { canEditExpense, ownExpenseDomain, OWNER_FIELDS } from './expenseOwner.js';
import { companyBalances } from './balances.js';
import {
	userFromTelegram, linkTelegram, unlinkTelegram, companyMembers, companyGroups
} from './tgUser.js';
import { getDraft, setDraft, clearDraft, takeLinkCode } from './tgState.js';
import {
	sendMessage, editMessageText, answerCallback, askForReply,
	inlineKeyboard, buttonGrid, parseCommand
} from './telegram.js';
import { parseAmountAndDesc, matchCategory, today } from '$lib/parse.js';
import { thisMonth, expenseDomain } from '$lib/report.js';
import { fmt, CURRENCY } from '$lib/money.js';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const HELP = [
	'<b>Mess bot</b>',
	'',
	'/a — add an expense. Amount and description in any order:',
	'   <code>/a tea 250</code>  ·  <code>/a 250 tea</code>  ·  <code>/a</code>',
	'   You paid by default; someone else: <code>/a tea 250 @ali</code>',
	'/l — expenses logged this month, newest first',
	'/e — edit one of your recent expenses',
	'/s — this month per person: paid, share, net (<code>/s all</code> for everything)',
	'/b — balances: who owes whom',
	'',
	'/unlink — disconnect this Telegram account'
].join('\n');

/* ------------------------------------------------------------------ entry */

export async function handleUpdate(update, platform) {
	if (update.callback_query) return handleCallback(update.callback_query, platform);
	if (update.message) return handleMessage(update.message, platform);
}

async function handleMessage(msg, platform) {
	const chatId = msg.chat?.id;
	const from = msg.from;
	if (!chatId || !from || from.is_bot) return;

	const command = parseCommand(msg.text);

	// /start carries the link code, so it must work before the user is known.
	if (command?.cmd === 'start') return doStart(chatId, from, command.args, platform);

	const user = await userFromTelegram(from.id);
	if (!user) return command ? notLinked(chatId) : undefined;

	if (command) {
		switch (command.cmd) {
			case 'a': case 'add':
				return startAdd(chatId, from, user, command.args, platform, msg.message_id);
			case 'e': case 'edit': return startEdit(chatId, from, user, platform);
			case 'l': case 'list': return showList(chatId, user);
			case 's': case 'summary': return showSummary(chatId, user, command.args);
			case 'b': case 'balance': return showBalance(chatId, user);
			case 'unlink': return doUnlink(chatId, user);
			default: return sendMessage(chatId, HELP);
		}
	}

	// Not a command: only a reply to one of our own force_reply prompts counts.
	// In a group that is the only free text we are even allowed to see.
	if (msg.reply_to_message) return handleReply(msg, chatId, from, user, platform);
}

/* --------------------------------------------------------------- /a  add */

function startAdd(chatId, from, user, args, platform, replyTo) {
	// Sender paid unless an "@name" says otherwise. Cut it out first so it never
	// ends up in the amount or description.
	const at = String(args || '').match(/(?:^|\s)@(\S+)/);
	const rest = at ? String(args).replace(at[0], ' ') : args;
	const { amount, desc } = parseAmountAndDesc(rest);
	const draft = { cmd: 'a', amount, desc, payerId: user.uid, payerName: at?.[1] || null };
	return advanceAdd(chatId, from, user, draft, platform, replyTo);
}

/** Ask for whatever is still missing, in order, then move on to the buttons. */
async function advanceAdd(chatId, from, user, draft, platform, replyTo) {
	if (draft.amount == null) {
		draft.step = 'amount';
		return prompt(chatId, from, draft, platform, 'How much? <i>(just the number)</i>', replyTo);
	}
	if (!draft.desc) {
		draft.step = 'desc';
		return prompt(chatId, from, draft, platform, `${esc(fmt(draft.amount))} — what was it for?`, replyTo);
	}
	if (draft.payerName) {
		const id = await matchPayer(user, draft.payerName);
		if (id == null) {
			return askPayer(chatId, from, user, draft, platform, 'a',
				`Couldn't find @${esc(draft.payerName)} — who paid?`);
		}
		draft.payerId = id;
	}
	return askSplit(chatId, from, user, draft, platform, 'a');
}

/**
 * "@ali" → the one company member whose first name, full name (no spaces),
 * login, or login before the "@" equals it. null when none or ambiguous.
 * Company-scoped via companyMembers, so it can never pick another org's user.
 */
async function matchPayer(user, name) {
	const t = name.toLowerCase();
	const hits = (await companyMembers(user.companyId)).filter((m) => {
		const n = String(m.name || '').toLowerCase();
		const login = String(m.login || '').toLowerCase();
		return [n.replace(/\s+/g, ''), n.split(/\s+/)[0], login, login.split('@')[0]].includes(t);
	});
	return hits.length === 1 ? hits[0].id : null;
}

/**
 * Send a force_reply question and remember which message the answer must reply
 * to. `replyTo` is the user's own message when we have one — in a group that is
 * what makes the reply box actually open for them.
 */
async function prompt(chatId, from, draft, platform, text, replyTo) {
	const sent = await askForReply(chatId, text, {
		replyTo,
		// No message to reply to (we got here from a button), so target them by
		// mention instead, which `selective` also honours.
		mention: replyTo ? null : { id: from.id, name: esc(from.first_name || 'you') }
	});
	draft.promptId = sent?.result?.message_id ?? null;
	return setDraft(platform, chatId, from.id, draft);
}

async function askPayer(chatId, from, user, draft, platform, prefix, question = 'Who paid?') {
	const members = await payerChoices(user);
	draft.step = prefix === 'a' ? 'payer' : 'epayer';
	// Remember exactly who was offered: a tap carrying any other id is refused.
	draft.offered = members.map((m) => m.id);
	const rows = buttonGrid(
		members.map((m) => ({ text: m.label, callback_data: `${prefix}:p:${m.id}` })),
		2
	);
	draft.msgId = await showStep(chatId, draft, `${summaryLine(draft)}\n\n<b>${question}</b>`, rows);
	return setDraft(platform, chatId, from.id, draft);
}

async function askSplit(chatId, from, user, draft, platform, prefix) {
	const groups = await companyGroups(user.companyId);
	draft.step = 'split';
	draft.offered = [];
	const text = `${summaryLine(draft)}\n\n<b>Split how?</b>`;
	const rows = buttonGrid(
		groups
			.filter((g) => (g.x_studio_member_ids || []).length)
			.map((g) => ({
				text: `${g.x_name} (${g.x_studio_member_ids.length})`,
				callback_data: `${prefix}:g:${g.id}`
			})),
		2
	);
	rows.push([
		{ text: 'One person', callback_data: `${prefix}:i` },
		{ text: 'Just me', callback_data: `${prefix}:m` }
	]);
	draft.msgId = await showStep(chatId, draft, text, rows);
	return setDraft(platform, chatId, from.id, draft);
}

async function askOnePerson(chatId, from, user, draft, platform, prefix) {
	const members = (await companyMembers(user.companyId)).filter((m) => m.id !== user.uid);
	if (!members.length) {
		draft.msgId = await showStep(
			chatId, draft,
			`${summaryLine(draft)}\n\nNobody else in your organization yet — use <b>Just me</b>.`,
			[[{ text: 'Just me', callback_data: `${prefix}:m` }]]
		);
		return setDraft(platform, chatId, from.id, draft);
	}
	draft.step = 'pickone';
	draft.offered = members.map((m) => m.id);
	const text = `${summaryLine(draft)}\n\n<b>Split with whom?</b> <i>(you + them)</i>`;
	const rows = buttonGrid(
		members.map((m) => ({ text: m.name, callback_data: `${prefix}:i2:${m.id}` })),
		2
	);
	draft.msgId = await showStep(chatId, draft, text, rows);
	return setDraft(platform, chatId, from.id, draft);
}

/* -------------------------------------------------------------- callbacks */

async function handleCallback(cq, platform) {
	const chatId = cq.message?.chat?.id;
	const from = cq.from;
	if (!chatId || !from) return;

	// Read the draft FIRST and finish the step check before any slow RPC: two
	// taps of the same button are two separate updates, and anything awaited
	// before the draft is cleared is a window in which both see it. (Serial
	// delivery — max_connections=1 in setup-telegram.js — is the real guard;
	// this keeps the window closed even so.)
	const draft = await getDraft(platform, chatId, from.id);
	if (!draft) return answerCallback(cq.id, 'That card expired — run the command again.', true);

	// A tap on an older card would otherwise steer the current draft: start
	// "/a tea 250", then "/a milk 50", then tap a button on the tea card.
	if (draft.msgId && cq.message.message_id !== draft.msgId) {
		return answerCallback(cq.id, 'That card is no longer active.', true);
	}

	const user = await userFromTelegram(from.id);
	if (!user) return answerCallback(cq.id, 'Link your account first — send me /start', true);

	const [ns, kind, ...rest] = String(cq.data || '').split(':');
	try {
		if (ns === 'a') return await addCallback(cq, chatId, from, user, draft, kind, rest, platform);
		if (ns === 'e') return await editCallback(cq, chatId, from, user, draft, kind, rest, platform);
		return await answerCallback(cq.id);
	} catch (err) {
		console.error('telegram callback failed:', err);
		return answerCallback(cq.id, err?.message || 'Something went wrong', true);
	}
}

/**
 * A user id that came off a button, checked against the ids we put on that
 * button. callback_data is client-supplied, and on the admin key nothing
 * downstream would stop a payer from another company quietly corrupting this
 * company's balances.
 */
function offeredId(draft, raw) {
	const id = Number(raw);
	if (!Number.isInteger(id) || !(draft.offered || []).includes(id)) {
		throw new Error('That person is not on this list');
	}
	return id;
}

async function addCallback(cq, chatId, from, user, draft, kind, rest, platform) {
	if (kind === 'p') {
		if (draft.step !== 'payer') return answerCallback(cq.id, 'Already answered.');
		draft.payerId = offeredId(draft, rest[0]);
		await answerCallback(cq.id);
		return askSplit(chatId, from, user, draft, platform, 'a');
	}
	if (kind === 'i') {
		if (draft.step !== 'split') return answerCallback(cq.id, 'Already answered.');
		await answerCallback(cq.id);
		return askOnePerson(chatId, from, user, draft, platform, 'a');
	}
	if (draft.step !== 'split' && draft.step !== 'pickone') {
		return answerCallback(cq.id, 'Already saved.');
	}
	if (kind === 'i2') offeredId(draft, rest[0]); // validate before we commit
	// Clear BEFORE any further RPC, so a second tap finds nothing to act on.
	await clearDraft(platform, chatId, from.id);
	const participants = await resolveParticipants(kind, rest, user);
	if (!participants) return answerCallback(cq.id);
	await answerCallback(cq.id, 'Saving…');
	return saveNewExpense(chatId, draft, participants, user, platform);
}

/* -------------------------------------------------------------- /e  edit */

async function startEdit(chatId, from, user, platform) {
	const rows = await adminExecute('x_expense', 'search_read', [
		[['x_studio_company_id', '=', user.companyId], ...ownExpenseDomain(user.uid)]
	], {
		fields: ['x_name', 'x_studio_amount', 'x_studio_date'],
		order: 'x_studio_date desc, id desc',
		limit: 5
	});
	if (!rows.length) return sendMessage(chatId, 'Nothing of yours to edit yet. Add one with /a');

	const buttons = rows.map((r) => [{
		text: `${fmt(r.x_studio_amount)} · ${r.x_name || 'untitled'}`.slice(0, 60),
		callback_data: `e:x:${r.id}`
	}]);
	const sent = await sendMessage(chatId, '<b>Which expense?</b>', inlineKeyboard(buttons));
	return setDraft(platform, chatId, from.id, {
		cmd: 'e',
		step: 'pick',
		// loadEditable re-checks ownership, so this list is a convenience, not
		// the security boundary.
		offered: rows.map((r) => r.id),
		msgId: sent?.result?.message_id ?? null
	});
}

async function editCallback(cq, chatId, from, user, draft, kind, rest, platform) {
	if (kind === 'x') {
		if (draft.step !== 'pick') return answerCallback(cq.id, 'Already answered.');
		const exp = await loadEditable(Number(rest[0]), user);
		Object.assign(draft, {
			expenseId: exp.id,
			amount: exp.x_studio_amount,
			desc: exp.x_name,
			step: 'field',
			offered: []
		});
		await answerCallback(cq.id);
		draft.msgId = await showStep(chatId, draft, `${summaryLine(draft)}\n\n<b>Change what?</b>`, [
			[
				{ text: 'Amount', callback_data: 'e:f:amount' },
				{ text: 'Description', callback_data: 'e:f:desc' }
			],
			[
				{ text: 'Who paid', callback_data: 'e:f:payer' },
				{ text: 'Split', callback_data: 'e:f:split' }
			]
		]);
		return setDraft(platform, chatId, from.id, draft);
	}

	if (kind === 'f') {
		if (draft.step !== 'field') return answerCallback(cq.id, 'Already answered.');
		await answerCallback(cq.id);
		const field = rest[0];
		if (field === 'amount' || field === 'desc') {
			draft.step = field === 'amount' ? 'eamount' : 'edesc';
			// No user message to reply to here, so prompt() falls back to a mention.
			return prompt(chatId, from, draft, platform,
				field === 'amount' ? 'New amount?' : 'New description?', null);
		}
		if (field === 'payer') return askPayer(chatId, from, user, draft, platform, 'e');
		return askSplit(chatId, from, user, draft, platform, 'e');
	}

	if (kind === 'p') {
		if (draft.step !== 'epayer') return answerCallback(cq.id, 'Already answered.');
		const payerId = offeredId(draft, rest[0]);
		await clearDraft(platform, chatId, from.id);
		await answerCallback(cq.id, 'Saving…');
		return applyEdit(chatId, draft, { x_studio_payer_id: payerId }, user, platform);
	}

	if (kind === 'i') {
		if (draft.step !== 'split') return answerCallback(cq.id, 'Already answered.');
		await answerCallback(cq.id);
		return askOnePerson(chatId, from, user, draft, platform, 'e');
	}

	if (draft.step !== 'split' && draft.step !== 'pickone') {
		return answerCallback(cq.id, 'Already saved.');
	}
	if (kind === 'i2') offeredId(draft, rest[0]);
	await clearDraft(platform, chatId, from.id);
	const participants = await resolveParticipants(kind, rest, user);
	if (!participants) return answerCallback(cq.id);
	await answerCallback(cq.id, 'Saving…');
	return applyEdit(chatId, draft, { x_studio_participant_ids: [[6, 0, participants]] }, user, platform);
}

/* ------------------------------------------------------------- free text */

async function handleReply(msg, chatId, from, user, platform) {
	const draft = await getDraft(platform, chatId, from.id);
	if (!draft?.promptId) return;
	// Only a reply to OUR prompt advances the draft; anything else is chatter.
	if (msg.reply_to_message.message_id !== draft.promptId) return;
	const text = String(msg.text || '').trim();
	const reask = (question) => prompt(chatId, from, draft, platform, question, msg.message_id);

	if (draft.step === 'amount' || draft.step === 'eamount') {
		const { amount } = parseAmountAndDesc(text);
		if (amount == null) return reask("That didn't look like a number. How much?");
		const editing = draft.step === 'eamount';
		draft.amount = amount;
		draft.promptId = null;
		if (!editing) return advanceAdd(chatId, from, user, draft, platform, msg.message_id);
		await clearDraft(platform, chatId, from.id);
		return applyEdit(chatId, draft, { x_studio_amount: amount }, user, platform);
	}

	if (draft.step === 'desc' || draft.step === 'edesc') {
		if (!text) return reask('What was it for?');
		const editing = draft.step === 'edesc';
		draft.desc = text;
		draft.promptId = null;
		if (!editing) return advanceAdd(chatId, from, user, draft, platform, msg.message_id);
		await clearDraft(platform, chatId, from.id);
		return applyEdit(chatId, draft, { x_name: text }, user, platform);
	}
}

/* --------------------------------------------------------------- /l list */

// Telegram hard-caps a message at 4096 characters, and a busy month can run
// well past that. Show the newest N in full and say how many were left out,
// rather than having the API reject the whole message.
const LIST_LIMIT = 40;

const monthLabel = (month) =>
	new Date(`${month}-01T00:00:00Z`).toLocaleDateString('en-GB', {
		month: 'long', year: 'numeric', timeZone: 'UTC'
	});

/** Everything the mess spent this month, newest first. */
async function showList(chatId, user) {
	const month = thisMonth();
	// expenseDomain is the same month-boundary logic the reports page uses, so
	// "this month" can never mean two different ranges in two places.
	const rows = await adminExecute('x_expense', 'search_read', [
		[['x_studio_company_id', '=', user.companyId], ...expenseDomain(month)]
	], {
		fields: ['x_name', 'x_studio_amount', 'x_studio_date', 'x_studio_payer_id'],
		order: 'x_studio_date desc, id desc'
	});

	if (!rows.length) {
		return sendMessage(chatId, `Nothing logged in ${esc(monthLabel(month))} yet. Add one with /a`);
	}

	const total = rows.reduce((t, r) => t + (Number(r.x_studio_amount) || 0), 0);

	const shown = rows.slice(0, LIST_LIMIT);
	// Currency once in the footer, not on every row.
	const amounts = shown.map((r) => fmt(r.x_studio_amount).replace(CURRENCY, ''));
	const width = Math.max(...amounts.map((a) => a.length));

	const lines = shown.map((r, i) => {
		const who = r.x_studio_payer_id?.[0] === user.uid
			? 'you'
			: (r.x_studio_payer_id?.[1] || '?').split(' ')[0];
		const what = (r.x_name || 'untitled').slice(0, 20);
		return `${amounts[i].padStart(width)}  ${what} - ${who}`;
	});

	const omitted = rows.length - shown.length;
	const head = `<b>${esc(monthLabel(month))}</b> - ${rows.length} expense${rows.length === 1 ? '' : 's'}`;
	const foot = [
		`Total ${fmt(total)}`,
		omitted ? `${omitted} older one${omitted === 1 ? '' : 's'} not shown` : null
	].filter(Boolean).join(' · ');

	return sendMessage(chatId, `${head}\n<pre>${esc(lines.join('\n'))}</pre>\n${esc(foot)}`);
}

/* ------------------------------------------------------------ /s summary */

/**
 * Per-person ledger: what each of you put in, what you used up, where that
 * leaves you. Same numbers as the dashboard, since both come from
 * companyBalances — /b answers "who owes whom" in one line, this shows the
 * working behind it.
 *
 * Defaults to THIS MONTH, which is what people actually ask ("what did we spend
 * and who carried it"). `/s all` gives the whole ledger.
 *
 * The last column is called Net rather than Balance when scoped to a month: it
 * is this month's position, not what anybody owes, because earlier months and
 * older settlements are excluded by definition. /b stays the running balance
 * and the footer points at it, so nobody settles against the wrong number.
 */
async function showSummary(chatId, user, args = '') {
	const allTime = /^(all|total|everything)$/i.test(String(args || '').trim());
	const month = allTime ? '' : thisMonth();
	const { rows, expenseCount } = await companyBalances({
		companyId: user.companyId,
		uid: user.uid,
		execute: adminExecute,
		month
	});
	if (!expenseCount) {
		return sendMessage(chatId, allTime
			? 'No expenses yet. Add one with /a'
			: `Nothing logged in ${esc(monthLabel(month))} yet. Add one with /a`);
	}

	// Currency goes in the heading, not in every cell: three "SAR " prefixes per
	// row would wrap on a phone and the table would stop lining up.
	const n2 = (v) => (Math.round((Number(v) || 0) * 100) / 100).toFixed(2);
	const signed = (v) => (v > 0.005 ? '+' : v < -0.005 ? '-' : '') + n2(Math.abs(v));

	const active = rows.filter((r) => r.isMe || r.paid || r.cost || r.sent || r.received);
	const cells = active.map((r) => [
		(r.isMe ? 'You' : String(r.name || '?').split(' ')[0]).slice(0, 9),
		n2(r.paid),
		n2(r.cost),
		signed(r.net)
	]);
	const header = ['Who', 'Paid', 'Share', allTime ? 'Balance' : 'Net'];
	const width = header.map((h, i) =>
		Math.max(h.length, ...cells.map((c) => c[i].length))
	);
	const line = (c) =>
		c[0].padEnd(width[0]) + ' ' +
		c[1].padStart(width[1]) + ' ' +
		c[2].padStart(width[2]) + ' ' +
		c[3].padStart(width[3]);

	const spent = rows.reduce((t, r) => t + r.paid, 0);
	const foot = [
		`Total spent ${fmt(spent)}`,
		allTime
			? 'Balance counts settlements too.'
			: 'Net is this month only \u2014 /b for the running balance.'
	].join('\n');

	return sendMessage(
		chatId,
		`<b>Summary</b> · ${esc(allTime ? 'all time' : monthLabel(month))}
<pre>${esc([line(header), ...cells.map(line)].join('\n'))}</pre>
${esc(foot)}`
	);
}

/* ------------------------------------------------------------ /b balance */

async function showBalance(chatId, user) {
	const { rows, expenseCount } = await companyBalances({
		companyId: user.companyId,
		uid: user.uid,
		execute: adminExecute
	});
	if (!expenseCount) return sendMessage(chatId, 'No expenses yet. Add one with /a');

	const lines = rows
		.filter((r) => Math.abs(r.net) >= 0.01 || r.isMe)
		.map((r) => {
			// Malayalam puts the verb last: "<name> <amount> കിട്ടാനുണ്ട്".
			const verb = r.net > 0.005 ? 'കിട്ടാനുണ്ട്' : r.net < -0.005 ? 'കൊടുക്കാനുണ്ട്' : 'കണക്ക് തീർന്നു';
			const val = Math.abs(r.net) < 0.005 ? '' : ' ' + fmt(Math.abs(r.net));
			return `${r.isMe ? '>' : ' '} ${r.name}${val} ${verb}`;
		});

	const me = rows.find((r) => r.isMe);
	const mine = !me
		? ''
		: me.net > 0.005
			? `\n\nനിങ്ങൾക്ക് <b>${esc(fmt(me.net))}</b> കിട്ടാനുണ്ട്.`
			: me.net < -0.005
				? `\n\nനിങ്ങൾ <b>${esc(fmt(Math.abs(me.net)))}</b> കൊടുക്കാനുണ്ട്.`
				: '\n\nകണക്ക് തീർന്നു.';

	return sendMessage(chatId, `<b>Balances</b>\n<pre>${esc(lines.join('\n'))}</pre>${mine}`);
}

/* -------------------------------------------------------------- /start   */

async function doStart(chatId, from, code, platform) {
	if (!code) {
		const existing = await userFromTelegram(from.id);
		return sendMessage(
			chatId,
			existing
				? `Already linked as <b>${esc(existing.name)}</b>.\n\n${HELP}`
				: 'Open <b>Account</b> in the mess app, tap <b>Link Telegram</b>, then press the link it gives you.'
		);
	}
	const found = await takeLinkCode(platform, code);
	if (!found?.uid) {
		return sendMessage(chatId, 'That code is expired or already used. Generate a fresh one in the app.');
	}
	await linkTelegram(found.uid, from.id);
	const user = await userFromTelegram(from.id);
	return sendMessage(chatId, `Linked as <b>${esc(user?.name || 'you')}</b>.\n\n${HELP}`);
}

const doUnlink = async (chatId, user) => {
	await unlinkTelegram(user.uid);
	return sendMessage(chatId, 'Unlinked. You can link again from the Account page any time.');
};

const notLinked = (chatId) =>
	sendMessage(chatId, 'I do not know you yet. Open <b>Account</b> in the mess app and tap <b>Link Telegram</b>.');

/* --------------------------------------------------------------- helpers */

function summaryLine(draft) {
	const amount = draft.amount != null ? fmt(draft.amount) : '—';
	return `<b>${esc(amount)}</b>${draft.desc ? ' · ' + esc(draft.desc) : ''}`;
}

/** Members with "You" pinned first, since you paid most of the time. */
async function payerChoices(user) {
	const members = await companyMembers(user.companyId);
	return [
		{ id: user.uid, label: 'You' },
		...members.filter((m) => m.id !== user.uid).map((m) => ({ id: m.id, label: m.name }))
	];
}

async function nameOf(uid, user) {
	if (Number(uid) === user.uid) return 'you';
	const [u] = await adminExecute('res.users', 'read', [[Number(uid)]], { fields: ['name'] });
	return u?.name || `#${uid}`;
}

/**
 * Turn a split button into the frozen participant list. Groups are not stored
 * on an expense — the web app resolves members at save time and so do we.
 * The group lookup is company-scoped, so a forged group id finds nothing.
 * Returns null when the button was not a split choice.
 */
async function resolveParticipants(kind, rest, user) {
	if (kind === 'm') return [user.uid];
	if (kind === 'i2') return [...new Set([user.uid, Number(rest[0])])];
	if (kind === 'g') {
		const groups = await companyGroups(user.companyId);
		const g = groups.find((x) => x.id === Number(rest[0]));
		const ids = g?.x_studio_member_ids || [];
		if (!ids.length) throw new Error('That group has no members');
		return [...new Set(ids)];
	}
	return null;
}

async function saveNewExpense(chatId, draft, participants, user, platform) {
	const values = {
		x_name: draft.desc,
		x_studio_amount: Number(draft.amount),
		x_studio_category: matchCategory(draft.desc) || false,
		x_studio_date: today(),
		x_studio_payer_id: Number(draft.payerId),
		x_studio_participant_ids: [[6, 0, participants]],
		// admin key → create_uid is the admin, so record the real author
		x_studio_entered_by_id: user.uid
	};
	const id = await createExpense({
		execute: adminExecute,
		values,
		uid: user.uid,
		companyId: user.companyId,
		platform
	});
	const n = participants.length || 1;
	const payer = await nameOf(draft.payerId, user);
	const text = [
		`✅ <b>${esc(fmt(draft.amount))}</b> · ${esc(draft.desc)}`,
		`Paid by ${esc(payer)} · split ${n} ${n === 1 ? 'way' : 'ways'} · ${esc(fmt(Number(draft.amount) / n))} each`,
		expenseLink(id)
	].filter(Boolean).join('\n');
	return showStep(chatId, draft, text, null);
}

async function applyEdit(chatId, draft, values, user, platform) {
	// Re-check at write time: the draft is minutes old and says nothing about
	// whether this row is still theirs.
	const exp = await loadEditable(draft.expenseId, user);
	await updateExpense({
		execute: adminExecute,
		id: exp.id,
		values,
		uid: user.uid,
		companyId: user.companyId,
		platform,
		prevDate: exp.x_studio_date
	});
	return showStep(chatId, draft, `✅ Updated.\n${expenseLink(exp.id)}`, null);
}

/** Read an expense and refuse unless it is this user's to change. */
async function loadEditable(id, user) {
	const [exp] = await adminExecute('x_expense', 'read', [[Number(id)]], {
		fields: [...OWNER_FIELDS, 'x_name', 'x_studio_amount', 'x_studio_company_id']
	});
	if (!exp) throw new Error('That expense is gone');
	// The admin key skips record rules, so check the tenant by hand.
	if (exp.x_studio_company_id?.[0] !== user.companyId) throw new Error('Not your organization');
	if (!canEditExpense(exp, user.uid)) throw new Error('Not yours to edit');
	return exp;
}

function expenseLink(id) {
	// PUBLIC_ vars live in $env/dynamic/public — $env/dynamic/private excludes them.
	const base = String(publicEnv.PUBLIC_APP_URL || '').replace(/\/$/, '');
	return base ? `${base}/expense/${id}` : '';
}

/**
 * Render the current step. Editing the existing card keeps the chat to one
 * message per expense; if the edit fails (message too old, deleted, identical)
 * fall back to a fresh message rather than losing the step.
 */
async function showStep(chatId, draft, text, rows) {
	const extra = inlineKeyboard(rows || []);
	if (draft.msgId) {
		const res = await editMessageText(chatId, draft.msgId, text, extra);
		if (res?.ok) return draft.msgId;
	}
	const sent = await sendMessage(chatId, text, extra);
	return sent?.result?.message_id ?? null;
}
