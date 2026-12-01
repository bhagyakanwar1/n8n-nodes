import type { IExecuteFunctions, INodeExecutionData } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

import type { ExasolDriver } from '@exasol/exasol-driver-ts';

import { buildRow, readColumns } from '../shared/columnMappings';
import { interpretResponse } from '../shared/statementRunner';
import { requireNonEmpty } from '../shared/validation';
import { quoteIdentifier } from '../shared/whereBuilder';

/**
 * Maximum number of values passed to one stmt.execute() call. The driver takes the values as
 * spread arguments (`stmt.execute(...values)`), and Node limits the number of arguments of a call
 * by the stack size: about 124,000 on Node 22 with the default stack, fewer when the call starts
 * from a deep stack, as inside n8n. 30,000 leaves a wide margin.
 */
export const MAX_VALUES_PER_EXECUTE = 30_000;

/**
 * Builds `INSERT INTO "schema"."table" ("c1", "c2") VALUES (?, ?)` — a single VALUES tuple.
 * Exasol executes a prepared statement once per row of bound data, so this one statement
 * inserts any number of rows (see execute() below).
 */
function buildInsertQuery(schema: string, table: string, columns: string[]): string {
	const columnList = columns.map(quoteIdentifier).join(', ');
	const tuple = `(${columns.map(() => '?').join(', ')})`;
	return `INSERT INTO ${quoteIdentifier(schema)}.${quoteIdentifier(table)} (${columnList}) VALUES ${tuple}`;
}

/**
 * Splits the rows into chunks whose values fit into one stmt.execute() call
 * (MAX_VALUES_PER_EXECUTE), keeping at least one row per chunk.
 *
 * @param rows - one array of values per row, all of the same length
 * @param columnCount - number of values per row
 * @returns the chunks, each flattened to the row-major value list stmt.execute() expects
 */
function chunkValues(rows: unknown[][], columnCount: number): unknown[][] {
	const rowsPerChunk = Math.max(1, Math.floor(MAX_VALUES_PER_EXECUTE / columnCount));
	const chunks: unknown[][] = [];
	for (let start = 0; start < rows.length; start += rowsPerChunk) {
		chunks.push(rows.slice(start, start + rowsPerChunk).flat());
	}
	return chunks;
}

/**
 * Prepares the INSERT once and executes it for each chunk of values.
 *
 * @returns the total number of inserted rows
 */
async function executeChunks(
	driver: ExasolDriver,
	query: string,
	chunks: unknown[][],
): Promise<number> {
	const stmt = await driver.prepare(query);
	try {
		let affectedRows = 0;
		for (const values of chunks) {
			affectedRows += interpretResponse(await stmt.execute(...values), 'Insert failed');
		}
		return affectedRows;
	} finally {
		await stmt.close().catch(() => {});
	}
}

/**
 * Throws when the driver's connection broke, so that a transaction isn't continued on a new one.
 *
 * The driver replaces a broken connection on the next call without reporting it, and the new
 * session starts with autocommit on: chunks inserted there would be committed one by one, and a
 * COMMIT there would report success for rows the database already rolled back with the old
 * session. Called right before the next driver call, in the same tick: the driver picks its
 * connection synchronously, so it can't break in between unnoticed.
 */
function assertConnectionIntact(driver: ExasolDriver): void {
	if (driver.broken) {
		throw new Error(
			'The connection to the database was lost during the Insert transaction. The database ' +
				'rolls back the transaction, so no rows were inserted.',
		);
	}
}

/**
 * Inserts all chunks in one transaction, so that a failing chunk leaves no rows of the earlier
 * chunks behind — the same all-or-nothing result a single execute() gives.
 *
 * Exasol commits each statement by itself while autocommit is on, so autocommit is turned off
 * for the duration and back on afterwards — via the `autocommit` session attribute sent along
 * with a no-op COMMIT, as in Execute Query's transaction mode. COMMIT and ROLLBACK run only after
 * the prepared statement is closed (executeChunks() closes it): the statement holds the driver's
 * only connection until then, and any other call fails with "pool reached its limit".
 *
 * @returns the total number of inserted rows
 */
async function executeChunksInTransaction(
	driver: ExasolDriver,
	query: string,
	chunks: unknown[][],
): Promise<number> {
	await driver.execute('COMMIT', { autocommit: false });
	let committed = false;
	try {
		assertConnectionIntact(driver);
		const affectedRows = await executeChunks(driver, query, chunks);
		assertConnectionIntact(driver);
		await driver.execute('COMMIT');
		committed = true;
		return affectedRows;
	} finally {
		// After a lost connection the database has already rolled back the session; ROLLBACK and
		// the autocommit restore would only make the driver reconnect (with Connect Timeout 0,
		// possibly forever) to run no-ops on a new session, delaying the error.
		if (!driver.broken) {
			// Rolling back in `finally` rather than in a catch keeps the original error. Both
			// statements are best-effort, as in Execute Query's transaction mode: a failure here must
			// not hide the operation's result or error.
			if (!committed) {
				await driver.execute('ROLLBACK').catch(() => {});
			}
			await driver.execute('COMMIT', { autocommit: true }).catch(() => {});
		}
	}
}

/**
 * Inserts the rows, splitting them into several stmt.execute() calls when they have more values
 * than one call can take (see MAX_VALUES_PER_EXECUTE). Several calls run in one transaction;
 * a single call is atomic by itself and needs none.
 *
 * @returns the total number of inserted rows
 */
async function insertRows(
	driver: ExasolDriver,
	query: string,
	rows: unknown[][],
	columnCount: number,
): Promise<number> {
	const chunks = chunkValues(rows, columnCount);
	return chunks.length === 1
		? executeChunks(driver, query, chunks)
		: executeChunksInTransaction(driver, query, chunks);
}

/**
 * Executes the "Insert" operation for all n8n input items.
 *
 * Unlike Select Rows, Update, and Delete — which run one statement per input item — Insert
 * prepares a single one-row INSERT statement and executes it with the values of every item as
 * bound data, which inserts one row per item. Large inputs are sent in several executions within
 * one transaction (see insertRows()). Either way the operation succeeds or fails as a whole rather
 * than per item: a single output item is returned, carrying either `{ affectedRows: N }` or (with
 * `continueOnFail`) the error, with `pairedItem` referencing every input item.
 *
 * Called with `this` bound to IExecuteFunctions so n8n's per-item parameter APIs are available
 * without passing the context explicitly.
 *
 * @param driver - an already-connected ExasolDriver instance
 * @param items  - the n8n input items for this execution
 * @returns a single-item list: `[{ json: { affectedRows: N } }]`, or `[]` for empty input
 */
export async function execute(
	this: IExecuteFunctions,
	driver: ExasolDriver,
	items: INodeExecutionData[],
): Promise<INodeExecutionData[]> {
	if (items.length === 0) return [];

	const pairedItem = items.map((_, i) => ({ item: i }));

	try {
		const schema = requireNonEmpty(this, this.getNodeParameter('schema', 0), 'Schema', 0);
		const table = requireNonEmpty(this, this.getNodeParameter('table', 0), 'Table', 0);
		const dataMode = this.getNodeParameter('dataMode', 0, 'autoMapInputData');

		const columns = readColumns(this, dataMode, items[0]);
		if (columns.length === 0) {
			throw new NodeOperationError(
				this.getNode(),
				'No columns to insert. Add at least one column under Columns, or ensure the first input item has at least one JSON key.',
				{ itemIndex: 0 },
			);
		}

		const rows = items.map((item, i) => buildRow(this, dataMode, columns, item, i));
		const query = buildInsertQuery(schema, table, columns);

		try {
			const affectedRows = await insertRows(driver, query, rows, columns.length);
			return [{ json: { affectedRows }, pairedItem }];
		} catch (error) {
			// Neither the driver nor interpretResponse() include the SQL text in their error messages, so
			// it's appended here — mirrors the identical pattern in selectRows/execute.ts.
			throw new NodeOperationError(
				this.getNode(),
				`${(error as Error).message} (query: ${query})`,
				{ itemIndex: 0 },
			);
		}
	} catch (error) {
		if (this.continueOnFail()) {
			return [{ json: { error: (error as Error).message }, pairedItem }];
		}
		throw error instanceof NodeOperationError
			? error
			: new NodeOperationError(this.getNode(), error as Error, { itemIndex: 0 });
	}
}
