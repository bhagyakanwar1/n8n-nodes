import type { IExecuteFunctions } from 'n8n-workflow';

import { quoteLiteral } from './sqlValues';

/**
 * Comparison operators exposed by the "Where" fixed-collection field used by Select Rows,
 * Update and Delete. Values match the `value`s of the "Operator" dropdown
 * in each operation's description.ts.
 */
export type WhereOperator =
	| 'equals'
	| 'notEquals'
	| 'lessThan'
	| 'lessThanOrEqual'
	| 'greaterThan'
	| 'greaterThanOrEqual'
	| 'like'
	| 'notLike'
	| 'regexpLike'
	| 'notRegexpLike'
	| 'isNull'
	| 'isNotNull';

/**
 * One row of the "Where" fixed-collection parameter. `value` is read but ignored for the
 * nullary operators (`isNull` / `isNotNull`), which take no operand.
 */
export interface WhereCondition {
	column: string;
	operator: WhereOperator;
	value?: unknown;
}

const OPERATOR_SQL: Record<WhereOperator, string> = {
	equals: '=',
	notEquals: '!=',
	lessThan: '<',
	lessThanOrEqual: '<=',
	greaterThan: '>',
	greaterThanOrEqual: '>=',
	like: 'LIKE',
	notLike: 'NOT LIKE',
	// Exasol's regex predicate is infix, like LIKE, rather than a function call: it reads
	// "<string> REGEXP_LIKE <pattern>" (or "<string> NOT REGEXP_LIKE <pattern>"), so it slots
	// into the same "column OP ?" template as the other binary operators below.
	regexpLike: 'REGEXP_LIKE',
	notRegexpLike: 'NOT REGEXP_LIKE',
	isNull: 'IS NULL',
	isNotNull: 'IS NOT NULL',
};

const NULLARY_OPERATORS: ReadonlySet<WhereOperator> = new Set(['isNull', 'isNotNull']);

// The "Operator" field's declared type is a UI hint only — an n8n expression can make
// condition.operator resolve to any string at runtime, bypassing the WhereOperator type
// entirely. This Set (built from OPERATOR_SQL's own keys) is checked with .has(), which does
// exact value comparison and never touches the prototype chain — unlike OPERATOR_SQL[operator],
// a bracket lookup on a plain object, which would resolve inherited properties for values like
// '__proto__' or 'toString' instead of returning undefined.
const KNOWN_OPERATORS: ReadonlySet<string> = new Set(Object.keys(OPERATOR_SQL));

/**
 * Reads the "Where" fixedCollection for one input item. A fixedCollection with
 * multipleValues returns { conditions: [...] }, or {} when no rows have been added.
 *
 * Shared by every operation that filters rows with a "Where" collection (Select Rows, Update,
 * and Delete).
 *
 * @param context - execute context, used to read the node parameter for this item
 * @param itemIndex - index of the input item being processed
 * @returns the configured WHERE conditions, or an empty array if none were added
 */
export function readWhereConditions(
	context: IExecuteFunctions,
	itemIndex: number,
): WhereCondition[] {
	const collection = context.getNodeParameter('where', itemIndex, {}) as {
		conditions?: WhereCondition[];
	};
	return collection.conditions ?? [];
}

/**
 * Wraps a SQL identifier (schema, table, or column name) in double quotes so Exasol preserves
 * its case instead of folding it to uppercase, and so it can't be misread as a keyword.
 * Embedded double quotes are escaped by doubling, per Exasol's identifier-quoting rule — this
 * also stops a user-supplied identifier (e.g. a typed-in column name) from breaking out of the
 * quotes to inject arbitrary SQL, since identifiers can't otherwise be bound as `?` parameters.
 */
export function quoteIdentifier(identifier: string): string {
	// Sonar prefers String#replaceAll here, but tsconfig.json targets es2019 without the ES2021
	// lib, so replaceAll isn't available; the /g regex below is functionally equivalent.
	return `"${identifier.replace(/"/g, '""')}"`; // NOSONAR
}

/**
 * Validates a "Combine Conditions" value against the AND/OR allow-list. `combinator` is typed
 * loosely (`unknown`) even though the UI only offers "AND"/"OR" — it's also settable via an n8n
 * expression, which can resolve to any string at runtime. Since it's concatenated straight into
 * the SQL text (it isn't an identifier quoteIdentifier() can escape, nor a value that can be
 * bound as `?`), it's checked against an explicit allow-list here instead of trusted at the type
 * level.
 *
 * @throws Error when `combinator` is neither "AND" nor "OR"
 */
function validateCombinator(combinator: unknown): asserts combinator is 'AND' | 'OR' {
	if (combinator !== 'AND' && combinator !== 'OR') {
		throw new Error(
			`Invalid Where combinator: ${JSON.stringify(combinator)}. Expected "AND" or "OR".`,
		);
	}
}

/**
 * Turns an Equals / Not Equals comparison with an empty string or NULL into IS NULL / IS NOT NULL.
 * Exasol stores `''` as NULL, and `column = NULL` is never true in SQL, so the comparison as
 * written would match no rows at all — while the user evidently means the rows without a value.
 * Every other operator is returned unchanged: e.g. `< ''` has no sensible NULL counterpart.
 *
 * `undefined` is not treated as empty but rejected, for every operator that takes a value. The
 * Value field defaults to `''` (n8n fills in defaults before execution), so `undefined` only comes
 * from an expression reading a field the input item doesn't have (e.g. `{{ $json.id }}`) — a
 * mistake that would otherwise match nothing or, rewritten, update or delete every NULL row.
 *
 * @throws Error when a value-taking condition's value is undefined
 */
function nullSafeOperator(condition: WhereCondition): WhereOperator {
	if (NULLARY_OPERATORS.has(condition.operator)) return condition.operator;
	if (condition.value === undefined) {
		throw new Error(
			`Where condition on column "${condition.column}" has no value: its Value expression ` +
				'resolved to undefined, e.g. because it reads a field the input item does not have. ' +
				'To match NULL values, use the Is Null or Is Not Null operator.',
		);
	}
	const isEmpty = condition.value === '' || condition.value === null;
	if (isEmpty && condition.operator === 'equals') return 'isNull';
	if (isEmpty && condition.operator === 'notEquals') return 'isNotNull';
	return condition.operator;
}

/**
 * Builds one `"column" OP '<value>'` fragment per condition (or `"column" OP` for IS NULL / IS
 * NOT NULL, which take no value), for buildWhereClause().
 *
 * @throws Error when a condition's operator is outside the known allow-list, its column is empty,
 *   or its value is undefined (see nullSafeOperator()); TypeError when its value can't be converted
 *   (see toSqlText())
 */
function buildConditionFragments(conditions: WhereCondition[]): string[] {
	return conditions.map((condition) => {
		if (!KNOWN_OPERATORS.has(condition.operator)) {
			throw new Error(`Invalid Where operator: ${JSON.stringify(condition.operator)}.`);
		}
		// "Column" is typed as a string field in the UI, which only stops an empty default from
		// being saved — an n8n expression can still resolve it to '', a number, or any other type
		// at runtime. Without this guard a non-string would crash on .trim() below with a raw
		// TypeError, and an empty column would reach quoteIdentifier() unchecked, producing
		// `WHERE "" = ?` and an opaque Exasol syntax error — both instead of a clear validation
		// message.
		if (typeof condition.column !== 'string' || !condition.column.trim()) {
			throw new Error('Where column must be a non-empty string.');
		}
		const column = quoteIdentifier(condition.column);
		const operator = nullSafeOperator(condition);
		const operatorSql = OPERATOR_SQL[operator];
		if (NULLARY_OPERATORS.has(operator)) {
			return `${column} ${operatorSql}`;
		}
		return `${column} ${operatorSql} ${quoteLiteral(condition.value, condition.column)}`;
	});
}

/**
 * Builds a WHERE clause from the "Where" fixed-collection parameter. Each condition becomes
 * `"column" OP '<value>'` (or `"column" OP` for IS NULL / IS NOT NULL, which take no value), joined
 * by `combinator`. Values are inlined as quoted text literals via quoteLiteral(), which Exasol
 * converts to the column's type — see sqlValues.ts for why they aren't bound as `?` parameters.
 * For Delete, prepared statements aren't an option anyway: Exasol's prepared DELETE only accepts
 * conditions of the exact shape `<column> = ?`, ANDed together, which would rule out most of the
 * Operator dropdown and the OR combinator.
 *
 * Shared by Select Rows, Update and Delete.
 *
 * @param conditions - one entry per "Where" row; an empty array yields no WHERE clause at all
 * @param combinator - how multiple conditions combine; irrelevant when fewer than two are given
 * @returns SQL fragment starting with "WHERE", or "" when `conditions` is empty
 * @throws Error/TypeError when a condition is invalid or its value can't be converted (see
 *   toSqlText())
 */
export function buildWhereClause(
	conditions: WhereCondition[],
	combinator: unknown = 'AND',
): string {
	if (conditions.length === 0) {
		return '';
	}
	validateCombinator(combinator);

	const fragments = buildConditionFragments(conditions);
	const separator = ` ${combinator} `;
	return `WHERE ${fragments.join(separator)}`;
}
