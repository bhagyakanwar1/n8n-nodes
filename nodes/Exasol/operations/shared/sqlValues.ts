/**
 * Renders the values the node writes or compares (Insert/Update/Upsert column values and Where
 * condition values) as quoted text literals, which Exasol converts to each column's type itself.
 *
 * Every value is inlined into the statement as text, and Exasol converts it to the type of the
 * column it is written to or compared with — `'1.5'` to DOUBLE, `'true'` to BOOLEAN, `'2025-01-15'`
 * to DATE, `'5'` to DECIMAL — and keeps it as text for a VARCHAR or CHAR column. That makes a
 * VARCHAR column compare as text (`'5'` matches only `'5'`, not `'05'` or `'5.0'`) and a numeric
 * column compare as a number (`'10'` is greater than `'9'`), without the node having to know any
 * column's type.
 *
 * Values are inlined rather than bound as `?` parameters of a prepared statement because Exasol
 * types a `?` after the column it is compared with or written to and then only accepts a value of
 * exactly that JSON type: a string for a DOUBLE or BOOLEAN column — which is what every Value field
 * in the UI sends — or a number for a VARCHAR column is rejected ("getDouble: JSON value is not a
 * double."). Exasol's prepared statements also don't support most of what Delete and Upsert need
 * (see buildWhereClause() and buildMergeQuery()). Numbers are quoted too: unquoted, `"K" = 5` made
 * Exasol compare a VARCHAR column numerically, so it matched `'05'` and `'5.0'` as well.
 */

/**
 * A NULL literal typed as VARCHAR, for Upsert's `VALUES` list. Exasol types a `VALUES` column
 * that is NULL in every row as BOOLEAN, which then can't be written to a DATE or TIMESTAMP column
 * ("Incomparable Types: BOOLEAN and DATE!"). Typed as VARCHAR it converts like any other value.
 */
export const NULL_TEXT_LITERAL = 'CAST(NULL AS VARCHAR(2000000))';

/**
 * Recognizes a Luxon DateTime, the date type of n8n expressions (e.g. `{{ $now }}` or
 * `{{ DateTime.fromISO(...) }}`), which n8n passes to the node as an object, not as text. Checked
 * by its marker property rather than with `instanceof`, so the node doesn't need its own copy of
 * the luxon package (which would be a different class than the one n8n uses).
 */
function isLuxonDateTime(
	value: object,
): value is { isValid: boolean; toFormat(format: string): string } {
	const candidate = value as { isLuxonDateTime?: unknown; toFormat?: unknown };
	return candidate.isLuxonDateTime === true && typeof candidate.toFormat === 'function';
}

/**
 * Formats a Date as "YYYY-MM-DD HH24:MI:SS.FF3", in UTC: Exasol's default TIMESTAMP format
 * ("YYYY-MM-DD HH24:MI:SS.FF6", which the node sets for its session) with milliseconds, which it
 * accepts too.
 * toISOString() is always "YYYY-MM-DDTHH:mm:ss.sssZ"; reslicing around the "T" and dropping the
 * "Z" gives that format. Exasol rejects the ISO form itself ("SPACE expected"). A DATE column
 * accepts the same text and drops the time.
 */
function formatTimestamp(date: Date, describe: () => string): string {
	if (Number.isNaN(date.getTime())) {
		throw new TypeError(`${describe()} is an invalid date.`);
	}
	const iso = date.toISOString();
	return `${iso.slice(0, 10)} ${iso.slice(11, 23)}`;
}

/**
 * Converts one value to the text sent to Exasol, or to `null` for SQL NULL.
 *
 * - `null` and `undefined` become NULL.
 * - Strings are passed through unchanged.
 * - Numbers and bigints become their decimal text (`5` → `'5'`, `1e21` → `'1e+21'`, which Exasol
 *   reads as a number too). NaN and ±Infinity are rejected rather than stored as NULL.
 * - Booleans become `'true'`/`'false'` (but see quoteLiteral(), which renders them as keywords).
 * - JS Dates become an Exasol timestamp in UTC (see formatTimestamp()). Luxon DateTimes become
 *   one in their own time zone — the workflow's, for `{{ $now }}` and `{{ $today }}` — so the
 *   stored date and time are the ones n8n shows. In UTC, `{{ $today }}` east of UTC would be the
 *   previous day, which a DATE column keeps.
 * - Anything else — typically a nested object or array from the input JSON — is rejected: storing
 *   it as `[object Object]` or `'a,b'` would silently lose data. The error tells the user how to
 *   store it as JSON text explicitly.
 *
 * @param value - the value to convert
 * @param column - the column the value is written to or compared with, for error messages
 * @param rowIndex - the row of a batched statement (Insert, Upsert) the value belongs to, for error
 *   messages; omitted by the operations that run one statement per input item
 * @returns the text to quote, or `null` for SQL NULL
 * @throws TypeError for a non-finite number, an invalid date, or an object/array/other value
 */
export function toSqlText(value: unknown, column: string, rowIndex?: number): string | null {
	/** Names the value in error messages; built lazily, since only the error paths need it. */
	const describe = () => {
		const row = rowIndex === undefined ? '' : ` in row ${rowIndex}`;
		return `Value for column "${column}"${row}`;
	};

	if (value === null || value === undefined) return null;
	if (typeof value === 'string') return value;
	if (typeof value === 'number') {
		if (!Number.isFinite(value)) {
			throw new TypeError(
				`${describe()} is a non-finite number (${value}), which Exasol can't store.`,
			);
		}
		return String(value);
	}
	if (typeof value === 'bigint' || typeof value === 'boolean') return String(value);
	if (value instanceof Date) return formatTimestamp(value, describe);
	if (typeof value === 'object' && isLuxonDateTime(value)) {
		if (!value.isValid) throw new TypeError(`${describe()} is an invalid date.`);
		return value.toFormat('yyyy-MM-dd HH:mm:ss.SSS');
	}
	const kind = Array.isArray(value) ? 'an array' : 'of type ' + typeof value;
	throw new TypeError(
		`${describe()} is ${kind}, which can't ` +
			'be written to a column as is. To store it as JSON text, convert it with JSON.stringify() in ' +
			'an expression, e.g. {{ JSON.stringify($json.meta) }}.',
	);
}

/**
 * Renders one value as an inline SQL literal: NULL, TRUE/FALSE for a boolean, or the text from
 * toSqlText() in single quotes, with embedded quotes doubled so a value can't break out of the
 * quotes to inject SQL. Numbers are quoted too — see the module comment for why.
 *
 * @param value - the value to render
 * @param column - the column the value is written to or compared with, for error messages
 * @param rowIndex - the row of a batched statement the value belongs to, for error messages
 * @throws TypeError when toSqlText() rejects the value
 */
export function quoteLiteral(value: unknown, column: string, rowIndex?: number): string {
	// The keywords, not the text: Exasol converts TRUE/FALSE to a BOOLEAN, a numeric column (1/0,
	// e.g. a DECIMAL(1,0) flag) and a VARCHAR column ('TRUE'/'FALSE'), but the text 'true' only to
	// a BOOLEAN or VARCHAR column.
	if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
	const text = toSqlText(value, column, rowIndex);
	if (text === null) return 'NULL';
	// Sonar prefers String#replaceAll here, but tsconfig.json targets es2019 without the ES2021
	// lib, so replaceAll isn't available; the /g regex below is functionally equivalent.
	return `'${text.replace(/'/g, "''")}'`; // NOSONAR
}
