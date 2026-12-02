import {
	buildWhereClause,
	quoteIdentifier,
} from '../../nodes/Exasol/operations/shared/whereBuilder';
import type { WhereCondition } from '../../nodes/Exasol/operations/shared/whereBuilder';

describe('quoteIdentifier()', () => {
	it('wraps the identifier in double quotes', () => {
		expect(quoteIdentifier('MY_COLUMN')).toBe('"MY_COLUMN"');
	});

	it('preserves mixed case', () => {
		expect(quoteIdentifier('MyColumn')).toBe('"MyColumn"');
	});

	it('escapes an embedded double quote by doubling it', () => {
		expect(quoteIdentifier('WEIRD"COLUMN')).toBe('"WEIRD""COLUMN"');
	});
});

describe('buildWhereClause()', () => {
	it('returns an empty clause for an empty condition list', () => {
		expect(buildWhereClause([])).toBe('');
	});

	it('builds a single equals condition', () => {
		const conditions: WhereCondition[] = [{ column: 'ID', operator: 'equals', value: 1 }];

		const result = buildWhereClause(conditions);

		// Quoted, so a VARCHAR column compares as text: unquoted, `"ID" = 1` made Exasol compare a
		// VARCHAR column numerically, matching '01' and '1.0' too. A numeric column still compares
		// as a number, since Exasol converts the text to the column's type.
		expect(result).toBe(`WHERE "ID" = '1'`);
	});

	it.each([
		['a boolean', true, 'TRUE'],
		['a Date', new Date('2024-01-15T10:30:00.000Z'), "'2024-01-15 10:30:00.000'"],
	])('inlines %s', (_label, value, expected) => {
		const result = buildWhereClause([{ column: 'C', operator: 'equals', value }]);

		expect(result).toBe(`WHERE "C" = ${expected}`);
	});

	it('rejects an object value, naming the Where column', () => {
		expect(() =>
			buildWhereClause([{ column: 'META', operator: 'equals', value: { a: 1 } }]),
		).toThrow(
			/^Value for column "META" is of type object, which can't be written to a column as is\./,
		);
	});

	it.each([
		['equals', '='],
		['notEquals', '!='],
		['lessThan', '<'],
		['lessThanOrEqual', '<='],
		['greaterThan', '>'],
		['greaterThanOrEqual', '>='],
		['like', 'LIKE'],
		['notLike', 'NOT LIKE'],
		['regexpLike', 'REGEXP_LIKE'],
		['notRegexpLike', 'NOT REGEXP_LIKE'],
	] as const)('maps operator %s to SQL "%s"', (operator, sql) => {
		const result = buildWhereClause([{ column: 'NAME', operator, value: 'x' }]);

		expect(result).toBe(`WHERE "NAME" ${sql} 'x'`);
	});

	it('renders IS NULL with no value', () => {
		const result = buildWhereClause([{ column: 'NAME', operator: 'isNull' }]);

		expect(result).toBe('WHERE "NAME" IS NULL');
	});

	it('renders IS NOT NULL with no value', () => {
		const result = buildWhereClause([{ column: 'NAME', operator: 'isNotNull' }]);

		expect(result).toBe('WHERE "NAME" IS NOT NULL');
	});

	it('ignores a provided value for IS NULL', () => {
		const result = buildWhereClause([{ column: 'NAME', operator: 'isNull', value: 'ignored' }]);

		expect(result).toBe('WHERE "NAME" IS NULL');
	});

	// Exasol stores '' as NULL and `= NULL` is never true, so the comparison would match nothing.
	it.each([
		['an empty string', ''],
		['null', null],
	])('turns equals with %s into IS NULL', (_label, value) => {
		const result = buildWhereClause([{ column: 'NAME', operator: 'equals', value }]);

		expect(result).toBe('WHERE "NAME" IS NULL');
	});

	// The Value field defaults to '', so undefined only comes from an expression reading a field
	// the item doesn't have — a mistake, rejected rather than rewritten or matching nothing.
	it.each(['equals', 'notEquals', 'lessThan', 'like'] as const)(
		'rejects an undefined value with %s',
		(operator) => {
			expect(() => buildWhereClause([{ column: 'ID', operator, value: undefined }])).toThrow(
				/^Where condition on column "ID" has no value: its Value expression resolved to undefined, /,
			);
		},
	);

	it('names the column unescaped in the undefined-value error', () => {
		expect(() =>
			buildWhereClause([{ column: 'A"B', operator: 'equals', value: undefined }]),
		).toThrow(/^Where condition on column "A"B" has no value: /);
	});

	it('accepts an undefined value with IS NULL / IS NOT NULL, which take none', () => {
		const result = buildWhereClause([
			{ column: 'A', operator: 'isNull' },
			{ column: 'B', operator: 'isNotNull', value: undefined },
		]);

		expect(result).toBe('WHERE "A" IS NULL AND "B" IS NOT NULL');
	});

	it('turns not equals with an empty string into IS NOT NULL', () => {
		const result = buildWhereClause([{ column: 'NAME', operator: 'notEquals', value: '' }]);

		expect(result).toBe('WHERE "NAME" IS NOT NULL');
	});

	it('keeps a whitespace-only value as an equals comparison', () => {
		const result = buildWhereClause([{ column: 'NAME', operator: 'equals', value: ' ' }]);

		expect(result).toBe(`WHERE "NAME" = ' '`);
	});

	it('leaves other operators with an empty value unchanged', () => {
		const result = buildWhereClause([{ column: 'NAME', operator: 'like', value: '' }]);

		expect(result).toBe(`WHERE "NAME" LIKE ''`);
	});

	it('keeps the values in order around a rewritten condition', () => {
		const result = buildWhereClause([
			{ column: 'A', operator: 'equals', value: 1 },
			{ column: 'B', operator: 'equals', value: '' },
			{ column: 'C', operator: 'equals', value: 3 },
		]);

		expect(result).toBe(`WHERE "A" = '1' AND "B" IS NULL AND "C" = '3'`);
	});

	it('joins multiple conditions with AND by default', () => {
		const conditions: WhereCondition[] = [
			{ column: 'A', operator: 'equals', value: 1 },
			{ column: 'B', operator: 'equals', value: 2 },
		];

		const result = buildWhereClause(conditions);

		expect(result).toBe(`WHERE "A" = '1' AND "B" = '2'`);
	});

	it('joins multiple conditions with OR when requested', () => {
		const conditions: WhereCondition[] = [
			{ column: 'A', operator: 'equals', value: 1 },
			{ column: 'B', operator: 'equals', value: 2 },
		];

		const result = buildWhereClause(conditions, 'OR');

		expect(result).toBe(`WHERE "A" = '1' OR "B" = '2'`);
	});

	it('renders values in the same left-to-right order as the conditions, skipping nullary operators', () => {
		const conditions: WhereCondition[] = [
			{ column: 'A', operator: 'equals', value: 'a' },
			{ column: 'B', operator: 'isNull' },
			{ column: 'C', operator: 'like', value: '%c%' },
		];

		const result = buildWhereClause(conditions);

		expect(result).toBe(`WHERE "A" = 'a' AND "B" IS NULL AND "C" LIKE '%c%'`);
	});

	it('quotes column identifiers, escaping embedded double quotes', () => {
		const result = buildWhereClause([{ column: 'WEIRD"COL', operator: 'equals', value: 1 }]);

		expect(result).toBe(`WHERE "WEIRD""COL" = '1'`);
	});

	// ── Injection hardening ──────────────────────────────────────────────────────
	// combinator and operator are concatenated straight into the SQL text (neither is quoted as
	// an identifier nor bound as a `?` value), so they must be validated against an allow-list —
	// their declared 'AND' | 'OR' / WhereOperator types are UI hints an n8n expression can bypass
	// at runtime, not a runtime guarantee.

	it('rejects a combinator that is not AND or OR', () => {
		const conditions: WhereCondition[] = [{ column: 'A', operator: 'equals', value: 1 }];

		expect(() => buildWhereClause(conditions, '1=1; DROP SCHEMA X CASCADE; --')).toThrow(
			/Invalid Where combinator/,
		);
	});

	it('rejects a non-string combinator', () => {
		const conditions: WhereCondition[] = [{ column: 'A', operator: 'equals', value: 1 }];

		expect(() => buildWhereClause(conditions, 42)).toThrow(/Invalid Where combinator/);
	});

	it('rejects an operator outside the known allow-list', () => {
		const conditions = [{ column: 'A', operator: '1=1 OR "A" = ?' }] as unknown as WhereCondition[];

		expect(() => buildWhereClause(conditions)).toThrow(/Invalid Where operator/);
	});

	it('rejects an operator that collides with an inherited Object property name', () => {
		// A plain-object lookup like OPERATOR_SQL['__proto__'] resolves through the prototype
		// chain instead of returning undefined; KNOWN_OPERATORS.has(...) must reject it outright
		// rather than silently falling through to a lookup.
		const conditions = [{ column: 'A', operator: '__proto__' }] as unknown as WhereCondition[];

		expect(() => buildWhereClause(conditions)).toThrow(/Invalid Where operator/);
	});

	it('rejects an empty Where column', () => {
		const conditions: WhereCondition[] = [{ column: '', operator: 'equals', value: 1 }];

		expect(() => buildWhereClause(conditions)).toThrow(/Where column must be a non-empty string/);
	});

	it('rejects a whitespace-only Where column', () => {
		const conditions: WhereCondition[] = [{ column: '   ', operator: 'equals', value: 1 }];

		expect(() => buildWhereClause(conditions)).toThrow(/Where column must be a non-empty string/);
	});

	it('rejects a non-string Where column instead of crashing on .trim()', () => {
		const conditions = [
			{ column: 123, operator: 'equals', value: 1 },
		] as unknown as WhereCondition[];

		expect(() => buildWhereClause(conditions)).toThrow(/Where column must be a non-empty string/);
	});
	it('escapes an embedded single quote in a value by doubling it', () => {
		expect(buildWhereClause([{ column: 'NAME', operator: 'equals', value: "O'Brien" }])).toBe(
			`WHERE "NAME" = 'O''Brien'`,
		);
	});
});
