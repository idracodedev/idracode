/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Hydra Code contributors. Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

/** A token count in a few characters: 840, 1.2k, 18k, 1.1M. */
export function formatTokens(tokens: number): string {
	if (tokens < 1000) {
		return String(tokens);
	}
	if (tokens >= 1_000_000) {
		return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
	}
	return tokens < 10_000 ? `${(tokens / 1000).toFixed(1).replace(/\.0$/, '')}k` : `${Math.round(tokens / 1000)}k`;
}

/** US dollars with the precision small amounts need: $0, $0.004, $0.12, $3.40. */
export function formatCost(dollars: number): string {
	if (dollars === 0) {
		return '$0';
	}
	if (dollars < 0.01) {
		return `$${dollars.toFixed(3)}`;
	}
	return `$${dollars.toFixed(2)}`;
}

/** A limit as people set it: $5, $2.50. */
export function formatLimit(dollars: number): string {
	return Number.isInteger(dollars) ? `$${dollars}` : formatCost(dollars);
}

/** `part` as a percentage of `whole`, with one decimal below 10%. */
export function percent(part: number, whole: number): string {
	const p = (part / whole) * 100;
	return p < 10 ? p.toFixed(1) : String(Math.round(p));
}
