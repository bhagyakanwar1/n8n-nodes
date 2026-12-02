import type { IExecuteFunctions, INodeExecutionData } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

import type { ExasolDriver, SQLQueriesResponse, SQLResponse } from '@exasol/exasol-driver-ts';

import { resultSetToRows } from '../shared/resultMapper';
import { queryForError, runRawOrPrepared } from '../shared/statementRunner';
import { requireNonEmpty } from '../shared/validation';
import { buildWhereClause, quoteIdentifier, readWhereConditions } from '../shared/whereBuilder';

// Reads the "Sort" fixedCollection for one input item, same shape convention as
// readWhereConditions. `direction` is left as `unknown` — its declared 'ASC' | 'DESC' type is a
// UI hint only, not a runtime guarantee (see requireSortDirection below).
function readSortRules(
	context: IExecuteFunctions,
	itemIndex: number,
): Array<{ column: string; direction: unknown }> {
	const collection = context.getNodeParameter('sort', itemIndex, {}) as {
		rules?: Array<{ column: string; direction: unknown }>;
	};
	return collection.rules ?? [];
}

// Limit is concatenated straight into the query text (Exasol's LIMIT doesn't take a bound `?`
// value the same way a WHERE value does), so — like requireSortDirection below — it is
// allow-list-validated here rather than trusted via a `getNodeParameter(...) as number` cast,
// which an n8n expression could bypass at runtime with a non-numeric value. Numeric strings
// (e.g. "10") are coerced rather than rejected — expressions over upstream JSON data commonly
// produce stringified numbers, and rejecting them would force users to add a manual Number()
// conversion for an otherwise valid limit.
function requirePositiveInteger(
	context: IExecuteFunctions,
	value: unknown,
	fieldLabel: string,
	itemIndex: number,
): number {
	const numericValue = typeof value === 'string' ? Number(value) : value;
	if (typeof numericValue !== 'number' || !Number.isInteger(numericValue) || numericValue <= 0) {
		throw new NodeOperationError(
			context.getNode(),
			`${fieldLabel} must be a positive integer, got: ${JSON.stringify(value)}`,
			{ itemIndex },
		);
	}
	return numericValue;
}

// ORDER BY direction is a raw SQL keyword, not an identifier (quoteIdentifier doesn't apply) and
// not a bindable value (no `?` placeholder exists for it) — so, like combinator/operator in
// whereBuilder.ts, it's validated against an explicit allow-list instead of trusted via the
// 'ASC' | 'DESC' type an n8n expression can bypass at runtime.
function requireSortDirection(
	context: IExecuteFunctions,
	direction: unknown,
	itemIndex: number,
): 'ASC' | 'DESC' {
	if (direction !== 'ASC' && direction !== 'DESC') {
		throw new NodeOperationError(
			context.getNode(),
			`Invalid Sort direction: ${JSON.stringify(direction)}. Expected "ASC" or "DESC".`,
			{ itemIndex },
		);
	}
	return direction;
}

// Sort "Column" is required in description.ts, which — like Schema/Table — only stops the UI
// from saving an empty default; an expression can still resolve it to '' at runtime. Without
// this guard an empty column would reach quoteIdentifier() unchecked, producing `ORDER BY ""`
// and an opaque Exasol syntax error instead of a clear validation message.
function requireSortColumn(context: IExecuteFunctions, column: string, itemIndex: number): string {
	if (!column?.trim()) {
		throw new NodeOperationError(context.getNode(), 'Sort column must not be empty.', {
			itemIndex,
		});
	}
	return column;
}

// Assembles the final SELECT statement from its already-parsed pieces. Schema, table, and
// sort-rule columns are identifiers (quoted); WHERE values are already inlined as quoted text
// literals in whereClause (see buildWhereClause()).
function buildSelectQuery(
	context: IExecuteFunctions,
	schema: string,
	table: string,
	whereClause: string,
	sortRules: Array<{ column: string; direction: unknown }>,
	limit: number | undefined,
	itemIndex: number,
): string {
	let query = `SELECT * FROM ${quoteIdentifier(schema)}.${quoteIdentifier(table)}`;
	if (whereClause) {
		query += ` ${whereClause}`;
	}
	if (sortRules.length > 0) {
		const orderBy = sortRules
			.map(
				(rule) =>
					`${quoteIdentifier(requireSortColumn(context, rule.column, itemIndex))} ${requireSortDirection(context, rule.direction, itemIndex)}`,
			)
			.join(', ');
		query += ` ORDER BY ${orderBy}`;
	}
	if (limit !== undefined) {
		query += ` LIMIT ${limit}`;
	}
	return query;
}

// Maps a driver response's first (and only) statement result to output items for one input item.
// A SELECT always yields a resultSet on success; anything else (missing/empty responseData, a
// rowCount-typed result) is treated defensively as zero rows rather than crashing.
function mapSelectResult(
	response: SQLResponse<SQLQueriesResponse>,
	itemIndex: number,
): INodeExecutionData[] {
	if (response.status === 'error') {
		throw new Error(response.exception?.text || 'Select query failed');
	}
	const result = response.responseData?.results?.[0];
	if (result?.resultType !== 'resultSet' || !result.resultSet) return [];
	return resultSetToRows(result.resultSet).map((row) => ({
		json: row,
		pairedItem: { item: itemIndex },
	}));
}

/**
 * Runs one SELECT statement. WHERE values are already inlined into `query` as quoted text literals
 * (see sqlValues.ts), so there are no parameters to bind and runRawOrPrepared() takes its raw path.
 */
async function runSelect(
	driver: ExasolDriver,
	query: string,
	itemIndex: number,
): Promise<INodeExecutionData[]> {
	const response = await runRawOrPrepared(driver, query, []);
	return mapSelectResult(response, itemIndex);
}

/**
 * Executes the "Select Rows" operation for all n8n input items.
 *
 * Builds and runs one SELECT statement per input item — schema, table, WHERE conditions, sort
 * rules, and limit can all vary per item via n8n expressions, same as every other field read
 * with getNodeParameter(name, itemIndex).
 *
 * Called with `this` bound to IExecuteFunctions so n8n's per-item parameter APIs are available
 * without passing the context explicitly.
 *
 * @param driver - an already-connected ExasolDriver instance
 * @param items  - the n8n input items for this execution
 * @returns flat list of INodeExecutionData items, one per selected row
 */
export async function execute(
	this: IExecuteFunctions,
	driver: ExasolDriver,
	items: INodeExecutionData[],
): Promise<INodeExecutionData[]> {
	const returnData: INodeExecutionData[] = [];

	for (let i = 0; i < items.length; i++) {
		try {
			const schema = requireNonEmpty(this, this.getNodeParameter('schema', i), 'Schema', i);
			const table = requireNonEmpty(this, this.getNodeParameter('table', i), 'Table', i);
			const combineConditions = this.getNodeParameter('combineConditions', i, 'AND');
			const whereClause = buildWhereClause(readWhereConditions(this, i), combineConditions);
			const sortRules = readSortRules(this, i);
			const returnAll = this.getNodeParameter('returnAll', i, true) as boolean;
			const limit = returnAll
				? undefined
				: requirePositiveInteger(this, this.getNodeParameter('limit', i, 50), 'Limit', i);

			const query = buildSelectQuery(this, schema, table, whereClause, sortRules, limit, i);

			try {
				returnData.push(...(await runSelect(driver, query, i)));
			} catch (error) {
				// Neither the driver (@exasol/exasol-driver-ts) nor mapSelectResult() include the
				// SQL text in their error messages, so it's appended here — otherwise a failure
				// like "table not found" gives no clue which of the per-item queries caused it.
				throw new NodeOperationError(
					this.getNode(),
					`${(error as Error).message} (query: ${queryForError(query)})`,
					{ itemIndex: i },
				);
			}
		} catch (error) {
			if (this.continueOnFail()) {
				returnData.push({
					json: { error: (error as Error).message },
					pairedItem: { item: i },
				});
				continue;
			}
			throw error instanceof NodeOperationError
				? error
				: new NodeOperationError(this.getNode(), error as Error, { itemIndex: i });
		}
	}

	return returnData;
}
