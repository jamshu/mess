// Self-check for parse.js. Run: npm run check:parse
//
// The point of most of these is word order: "/a tea 250" and "/a 250 tea" are
// both things people type, and the bot must not care which it gets.
import { parseAmountAndDesc, parseAmount, matchCategory, cleanDesc, wantsOwnSplit } from './parse.js';

let checks = 0;
const eq = (actual, expected, msg) => {
	checks++;
	if (actual !== expected) throw new Error(`FAIL ${msg}: ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`);
};
const split = (input, amount, desc) => {
	const got = parseAmountAndDesc(input);
	eq(got.amount, amount, `amount of "${input}"`);
	eq(got.desc, desc, `desc of "${input}"`);
};

// Either order, same result.
split('tea 250', 250, 'tea');
split('250 tea', 250, 'tea');
split('chicken biryani 450', 450, 'chicken biryani');
split('450 chicken biryani', 450, 'chicken biryani');

// A quantity in the description must not be mistaken for the amount. The
// end-anchored rule has to win over the start-anchored one for this to hold.
split('2 teas 250', 250, '2 teas');
split('250 2 teas', 250, '2 teas');

// Currency markers and separators.
split('₹1,250.50 groceries', 1250.5, 'groceries');
split('rs 300 milk', 300, 'milk');
split('450/- biryani', 450, 'biryani');
split('milk 12.75', 12.75, 'milk');

// The app's currency is SAR, so the parser has to recognise it.
split('250 sar tea', 250, 'tea');
split('SAR 250 tea', 250, 'tea');
split('tea 250 SAR', 250, 'tea');
split('riyals 90 gas', 90, 'gas');

// A decimal alone must NOT be taken as the amount, or a quantity in the
// description wins over the real figure.
split('1.5kg chicken 45', 45, '1.5kg chicken');

// Only half given → the bot prompts for the other half.
split('tea', null, 'tea');
split('250', 250, '');
split('', null, '');

// Zero and negatives are not amounts; the bot should ask again.
eq(parseAmountAndDesc('tea 0').amount, null, 'zero is not an amount');

// Connector words are dropped from the description.
split('paid 200 for the auto', 200, 'auto');

// The Siri deep-link helpers keep their original behaviour.
eq(parseAmount('250 tea'), 250, 'parseAmount digits');
eq(parseAmount('ten'), 10, 'parseAmount word');
eq(parseAmount('twenty five'), 25, 'parseAmount compound word');
eq(parseAmount('nothing here'), null, 'parseAmount no number');
eq(matchCategory('250 groceries'), 'Groceries', 'matchCategory');
eq(matchCategory('250 tea'), '', 'matchCategory miss');
eq(cleanDesc('250 for tea'), 'tea', 'cleanDesc');
eq(wantsOwnSplit('250 tea own'), true, 'wantsOwnSplit hit');
eq(wantsOwnSplit('250 tea'), false, 'wantsOwnSplit miss');

console.log(`parse-check: all ${checks} self-checks passed`);
