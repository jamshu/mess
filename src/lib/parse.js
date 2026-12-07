// Phrase → expense fields. Shared by the Siri Shortcut deep-link
// (/expenses/new?q=…) and the Telegram bot's `/a` command, so a phrase that
// works when dictated also works when typed into chat.

export const CATEGORIES = ['Food', 'Groceries', 'Rent', 'Utilities', 'Water', 'Transport', 'Gas', 'Electricity', 'Internet', 'Other'];

export const today = () => new Date().toISOString().slice(0, 10);

// Siri often transcribes small numbers as words, so both digits and words must work.
const NUM_WORDS = {
	zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
	nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
	sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30,
	forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, hundred: 100,
	thousand: 1000
};

/** Amount from digits ("10", "10.5") or a spoken number word ("ten"). */
export function parseAmount(q) {
	const digits = String(q).match(/\d+(?:\.\d+)?/);
	if (digits) return Number(digits[0]);
	return wordsToNumber(q);
}

/** Sum simple word sequences: "twenty five" → 25, "two hundred" → 200. null if none. */
function wordsToNumber(q) {
	const words = String(q).toLowerCase().match(/[a-z]+/g) || [];
	let total = 0, cur = 0, hit = false;
	for (const w of words) {
		if (!(w in NUM_WORDS)) continue;
		hit = true;
		const n = NUM_WORDS[w];
		if (n === 100) cur = (cur || 1) * 100;
		else if (n === 1000) { total += (cur || 1) * 1000; cur = 0; }
		else cur += n;
	}
	return hit ? total + cur : null;
}

export function matchCategory(text) {
	const t = String(text).toLowerCase();
	return CATEGORIES.find((c) => t.includes(c.toLowerCase().replace(/(ies|s)$/, ''))) || '';
}

// Phrase → readable description: drop the amount and connector words.
export function cleanDesc(q) {
	const numWords = Object.keys(NUM_WORDS).join('|');
	return String(q)
		.replace(/\d+(?:[.,]\d+)*/g, '')
		.replace(new RegExp(`\b(${numWords})\b`, 'gi'), '')
		.replace(/\b(for|of|the|a|an|add|expense|spent|paid|rs|dollars?|rupees?|own|myself|me|only|just|personal|split|divide|on)\b/gi, '')
		.replace(/[₹$]/g, '')
		.replace(/\s+/g, ' ')
		.trim();
}

/** "own expense" intent — participants collapse to just the speaker. */
export const wantsOwnSplit = (q) => /\b(own|myself|just me|only me|on me|for me|personal)\b/i.test(String(q));

// Tidy the words left over once the amount has been cut out. Unlike cleanDesc
// this KEEPS digits — "/a 2 teas 250" should describe "2 teas", not "teas".
function cleanRest(rest) {
	return String(rest)
		.replace(/[₹$]/g, '')
		.replace(/\b(for|of|the|a|an|add|expense|spent|paid|rs|sar|sr|riyals?|rupees?|dollars?)\b/gi, '')
		.replace(/\s*\/-\s*/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

// A number carrying a currency marker: "₹250", "rs250", "250 SAR", "450/-".
// Decimals alone are NOT enough — "1.5kg chicken 45" must read 45, not 1.5;
// the end/start rules already cover a bare "milk 12.75". Capturing the digits
// on their own lets us strip thousands separators afterwards.
const MONEY_RE = /(?:[₹$]\s*|(?<![a-z])(?:rs|sar|sr)\.?\s*)(\d[\d,]*(?:\.\d+)?)|(\d[\d,]*)\s*(?:rs\b|sar\b|sr\b|riyals?\b|rupees?\b|\/-)/i;

const toNum = (s) => Number(String(s).replace(/,/g, ''));

/**
 * Split a free-form `/a` argument into { amount, desc } with WORD ORDER
 * IRRELEVANT — "tea 250" and "250 tea" must both work, because people type
 * both. Either field comes back null when the text doesn't carry it, and the
 * bot then prompts for just that one.
 *
 * Precedence (first rule that matches wins):
	 *   1. a number carrying a currency marker (SAR, rs, ₹, $) — unambiguous
 *   2. a number at the END of the text        ("tea 250",  "2 teas 250")
 *   3. a number at the START of the text      ("250 tea",  "250 2 teas")
 *   4. the first standalone number anywhere
 *   5. a spoken number word                   ("two fifty tea")
 *
 * 2-before-3 is load-bearing: "250 2 teas" must read 250, not 2. Checking the
 * tail first also matches how people actually type ("chicken biryani 450").
 */
export function parseAmountAndDesc(raw) {
	const text = String(raw || '').trim();
	if (!text) return { amount: null, desc: '' };

	const cut = (start, end) => (text.slice(0, start) + ' ' + text.slice(end)).trim();
	const done = (amount, rest) => ({
		amount: amount != null && amount > 0 ? amount : null,
		// cleanRest, not cleanDesc: the amount is already cut out above, so any
		// digits still standing are part of what was bought ("2 teas").
		desc: cleanRest(rest)
	});

	// 1. currency-marked or decimal number, wherever it sits
	const money = text.match(MONEY_RE);
	if (money) {
		const digits = money[1] ?? money[2] ?? money[3];
		return done(toNum(digits), cut(money.index, money.index + money[0].length));
	}

	// 2/3. anchored at the end, then at the start
	const tail = text.match(/(\d[\d,]*(?:\.\d+)?)\s*$/);
	if (tail) return done(toNum(tail[1]), cut(tail.index, text.length));

	const head = text.match(/^(\d[\d,]*(?:\.\d+)?)\b/);
	if (head) return done(toNum(head[1]), cut(0, head[0].length));

	// 4. any standalone number
	const any = text.match(/\b(\d[\d,]*(?:\.\d+)?)\b/);
	if (any) return done(toNum(any[1]), cut(any.index, any.index + any[0].length));

	// 5. spoken words ("two fifty for tea")
	const spoken = wordsToNumber(text);
	if (spoken != null && spoken > 0) return done(spoken, text);

	return { amount: null, desc: cleanDesc(text) };
}
