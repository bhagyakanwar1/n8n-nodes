import { findUnknownColumns } from '../shared/columnMappings';
import { NULL_TEXT_LITERAL, quoteLiteral } from '../shared/sqlValues';
import { quoteIdentifier } from '../shared/whereBuilder';

/**
 * Validates conflictColumns against `columns` and returns the columns to update on a match —
 * every mapped column except the conflict columns themselves.
 *
 * "Conflict Columns" is a multi-value string field in the UI, so an n8n expression can still
 * resolve an entry to a non-string, blank, or unmapped value at runtime — none of that is caught
 * by the field's `required: true`, which only stops an empty *default* from being saved.
 *
 * @throws Error when conflictColumns is empty, contains a non-string/blank entry, or names a
 *   column that isn't in `columns`
 */
function updateColumnsFor(columns: string[], conflictColumns: unknown[]): string[] {
	if (conflictColumns.length === 0) {
		throw new Error('At least one Conflict Column is required to build a MERGE statement.');
	}
	if (conflictColumns.some((column) => typeof column !== 'string' || !column.trim())) {
		throw new Error('Conflict Column names must be non-empty strings.');
	}
	const matchColumns = conflictColumns as string[];
	const unknownColumns = findUnknownColumns(matchColumns, columns);
	if (unknownColumns.length > 0) {
		throw new Error(
			`Conflict Column(s) not present in the mapped columns (${columns.join(', ')}): ${unknownColumns.join(', ')}.`,
		);
	}
	return columns.filter((column) => !matchColumns.includes(column));
}

/**
 * Rejects any row whose value is NULL/undefined or an empty string in a conflict-column position.
 *
 * Exasol's MERGE only permits a plain equivalence (`=`) in the ON clause — no `OR`, no
 * `IS NULL`/`COALESCE`/`NVL` wrapping, nothing beyond `<column> = <column>` per Exasol's own docs
 * (https://docs.exasol.com/db/latest/sql/merge.htm: "In the ON condition, only equivalence
 * conditions (=) are permitted"). That rules out a NULL-safe ON clause at the SQL level: SQL's
 * `NULL = NULL` evaluates to UNKNOWN, not TRUE, so a row with a NULL conflict-column value would
 * otherwise never match an existing row with the same NULL and would silently insert a duplicate
 * on every repeated upsert. Rejecting such rows up front trades that silent duplication for a
 * loud, actionable error.
 *
 * An empty string is rejected too: Exasol stores `''` as NULL, so it duplicates rows in the same
 * way. It is easy to hit, since the Value field in "Map Each Column Below" mode defaults to `''`.
 * Whitespace-only strings are not NULL in Exasol and stay allowed.
 *
 * @throws Error naming the row index and conflict column when a row's conflict-column value is
 *   NULL/undefined or an empty string
 */
function assertNoNullConflictValues(
	columns: string[],
	matchColumns: string[],
	rows: unknown[][],
): void {
	const matchColumnIndexes = matchColumns.map((column) => columns.indexOf(column));
	rows.forEach((row, rowIndex) => {
		matchColumnIndexes.forEach((columnIndex, i) => {
			const value = row[columnIndex];
			if (value === null || value === undefined || value === '') {
				throw new Error(
					`Row ${rowIndex} has no value for Conflict Column "${matchColumns[i]}". Exasol's MERGE ` +
						'ON clause only supports "=", which never matches NULL, so a row with a NULL or ' +
						'empty-string Conflict Column value (Exasol stores an empty string as NULL) cannot ' +
						'be safely upserted — it would insert a duplicate row on every run instead of ' +
						'updating the existing one. Ensure every row has a non-empty value for each ' +
						'Conflict Column, or choose different Conflict Columns.',
				);
			}
		});
	});
}

/**
 * Rejects a batch containing two or more rows with the same combination of conflict-column
 * values.
 *
 * MERGE only ever matches a source row against the *target* table, never against the other
 * source rows in the same `VALUES` batch — a same-batch duplicate is invisible to the `ON`
 * clause. What happens next depends on whether that value already exists in the target table:
 *   - if it does, every duplicate row matches the same target row under `WHEN MATCHED`, and
 *     Exasol raises "Unable to get a stable set of rows in the source tables" whenever the
 *     update candidates disagree (per https://docs.exasol.com/db/latest/sql/merge.htm) — an
 *     error that doesn't say which rows caused it;
 *   - if it doesn't, every duplicate row independently falls into `WHEN NOT MATCHED` and all of
 *     them get inserted, silently creating duplicate rows with no error at all.
 * Rejecting the batch up front, before it reaches the database, turns both outcomes into one
 * clear, actionable error instead.
 *
 * Rows are compared by their conflict-column values rendered via `valuesLiteral()` — the same
 * literal text that ends up in the `VALUES` list — so two rows only count as duplicates if
 * they'd produce byte-for-byte identical SQL. Since every value is rendered as text, the number
 * `5` and the string `'5'` count as duplicates; `'5'` and `'05'` don't, even though Exasol would
 * match both against the same row of a numeric column.
 *
 * @throws Error naming the row indexes and the shared conflict-column values, when two or more
 *   rows share the same combination of conflict-column values
 */
function assertNoDuplicateConflictValues(
	matchColumnIndexes: number[],
	matchColumns: string[],
	rows: unknown[][],
	booleanColumns: boolean[],
): void {
	// JSON.stringify() of the per-row literals array is used as the Map key rather than a plain
	// joined string, so no separator character needs to be chosen — a chosen separator could, in
	// principle, also appear inside a literal and make two different value combinations collide.
	const rowsByKey = new Map<string, { literals: string[]; rowIndexes: number[] }>();
	rows.forEach((row, rowIndex) => {
		const literals = matchColumnIndexes.map((columnIndex, i) =>
			valuesLiteral(row[columnIndex], matchColumns[i], rowIndex, booleanColumns[columnIndex]),
		);
		const key = JSON.stringify(literals);
		const entry = rowsByKey.get(key) ?? { literals, rowIndexes: [] };
		entry.rowIndexes.push(rowIndex);
		rowsByKey.set(key, entry);
	});

	for (const { literals, rowIndexes } of rowsByKey.values()) {
		if (rowIndexes.length < 2) continue;
		const description = matchColumns.map((column, i) => `${column} = ${literals[i]}`).join(', ');
		throw new Error(
			`Rows ${rowIndexes.join(', ')} all have the same Conflict Column value(s) (${description}). ` +
				'Each row in a batch must have a unique combination of Conflict Column values — MERGE ' +
				'only matches source rows against the target table, not against each other, so ' +
				'duplicates within the batch either fail with an opaque database error or silently ' +
				'insert duplicate rows. Deduplicate the input, or add a Conflict Column that ' +
				'distinguishes these rows.',
		);
	}
}

/**
 * Returns whether column `columnIndex` holds only booleans and NULLs, with at least one boolean.
 * See valuesLiteral() for why such a column is rendered differently.
 */
function isBooleanColumn(rows: unknown[][], columnIndex: number): boolean {
	const values = rows.map((row) => row[columnIndex]);
	return (
		values.some((value) => typeof value === 'boolean') &&
		values.every((value) => value === null || value === undefined || typeof value === 'boolean')
	);
}

/**
 * Renders one value of the `VALUES` list. Unlike an INSERT, a `VALUES` derived table needs one
 * type per column across all rows: Exasol rejects a column mixing the keyword TRUE with text or a
 * VARCHAR-typed NULL ("Unallowed type combination in tupel"). So:
 *
 * - In a column of only booleans and NULLs, booleans are the TRUE/FALSE keywords and NULL is plain
 *   NULL, as quoteLiteral() renders them. The keywords also convert to a numeric column (1/0).
 * - In any other column, every value is text: a boolean becomes `'TRUE'`/`'FALSE'` — the same text
 *   Insert and Update store in a VARCHAR column; it doesn't convert to a numeric column — and NULL is
 *   typed as VARCHAR (NULL_TEXT_LITERAL), so that a column that is NULL in every row can still be
 *   written to a DATE or TIMESTAMP column — see NULL_TEXT_LITERAL.
 *
 * @param booleanColumn - whether the value's column is a boolean column (see isBooleanColumn())
 */
function valuesLiteral(
	value: unknown,
	column: string,
	rowIndex: number,
	booleanColumn: boolean,
): string {
	if (booleanColumn) return quoteLiteral(value, column, rowIndex);
	if (typeof value === 'boolean') return value ? "'TRUE'" : "'FALSE'";
	const literal = quoteLiteral(value, column, rowIndex);
	return literal === 'NULL' ? NULL_TEXT_LITERAL : literal;
}

/**
 * Builds a batched `MERGE INTO ... USING (VALUES ...) ...` statement that upserts every row in
 * one round-trip. Exasol has no `INSERT ... ON CONFLICT` / `ON DUPLICATE KEY UPDATE`, so an
 * upsert has to be expressed as a three-part MERGE instead: a `VALUES`-derived table supplying
 * one row per input item, an `ON` clause matching that table to the target by the conflict
 * columns, and a `WHEN MATCHED` / `WHEN NOT MATCHED` pair choosing UPDATE vs INSERT per row.
 *
 * Row values are inlined as quoted text literals (via quoteLiteral(), like every other operation),
 * which Exasol converts to each target column's type (see sqlValues.ts). Exasol couldn't prepare
 * this statement with parameters anyway: it rejects a `VALUES(?, ?)` placeholder list used as a
 * MERGE source. The derived table's
 * correlation name is `src`, not the more obvious `source` — Exasol's grammar treats `source` as
 * reserved in this position and rejects it with a syntax error.
 *
 * @param schema - schema containing the target table
 * @param table - target table to upsert into
 * @param columns - every mapped column, in a fixed order shared by every row in `rows`
 * @param conflictColumns - subset of `columns` identifying an existing row; forms the `ON`
 *   clause. Every other column in `columns` is set on a match.
 * @param rows - one array of values per input item, in the same column order as `columns`
 * @returns the full MERGE statement text, with every row value inlined as a literal
 * @throws Error when conflictColumns is empty, contains a non-string/blank entry, names a column
 *   outside `columns`, when any row has a NULL/undefined or empty-string value for a conflict
 *   column (see
 *   assertNoNullConflictValues()), or when two or more rows share the same combination of
 *   conflict-column values (see assertNoDuplicateConflictValues())
 * @throws TypeError when a row value can't be converted (see toSqlText())
 */
export function buildMergeQuery(
	schema: string,
	table: string,
	columns: string[],
	conflictColumns: unknown[],
	rows: unknown[][],
): string {
	const updateColumns = updateColumnsFor(columns, conflictColumns);
	const matchColumns = conflictColumns as string[];
	assertNoNullConflictValues(columns, matchColumns, rows);
	const matchColumnIndexes = matchColumns.map((column) => columns.indexOf(column));
	const booleanColumns = columns.map((_, c) => isBooleanColumn(rows, c));
	assertNoDuplicateConflictValues(matchColumnIndexes, matchColumns, rows, booleanColumns);

	const srcColumnList = columns.map(quoteIdentifier).join(', ');
	const values = rows
		.map(
			(row, rowIndex) =>
				`(${row
					.map((value, c) => valuesLiteral(value, columns[c], rowIndex, booleanColumns[c]))
					.join(', ')})`,
		)
		.join(',\n         ');

	const onClause = matchColumns
		.map((column) => `target.${quoteIdentifier(column)} = src.${quoteIdentifier(column)}`)
		.join(' AND ');

	const insertColumnList = columns.map(quoteIdentifier).join(', ');
	const insertValueList = columns.map((column) => `src.${quoteIdentifier(column)}`).join(', ');

	// A MERGE with no non-conflict columns has nothing to update on a match (every mapped column
	// is part of the conflict key) — WHEN MATCHED is omitted entirely in that case rather than
	// emitted with an empty UPDATE SET list, which Exasol would reject.
	const whenMatched =
		updateColumns.length > 0
			? `WHEN MATCHED THEN\n  UPDATE SET ${updateColumns
					.map((column) => `target.${quoteIdentifier(column)} = src.${quoteIdentifier(column)}`)
					.join(', ')}\n`
			: '';

	return (
		`MERGE INTO ${quoteIdentifier(schema)}.${quoteIdentifier(table)} target\n` +
		`USING (\n  VALUES ${values}\n) src(${srcColumnList})\n` +
		`ON ${onClause}\n` +
		whenMatched +
		`WHEN NOT MATCHED THEN\n  INSERT (${insertColumnList}) VALUES (${insertValueList})`
	);
}
