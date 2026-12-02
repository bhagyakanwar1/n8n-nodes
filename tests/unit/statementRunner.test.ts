import type { IExecuteFunctions } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

import type { ExasolDriver } from '@exasol/exasol-driver-ts';

import {
	queryForError,
	runQuery,
	runRawStatement,
	SESSION_FORMATS,
} from '../../nodes/Exasol/operations/shared/statementRunner';

// Builds the SQLResponse<SQLQueriesResponse> shape returned by both driver.query(..., 'raw') and
// stmt.execute() for a SELECT result. The Exasol wire format is column-major: data[colIdx][rowIdx].
// This helper converts the friendlier row-major input so tests stay readable — same convention as
// selectRows.test.ts's and schemaExplorer.test.ts's identical helper.
function selectResult(rows: Record<string, unknown>[]) {
	const cols = rows.length > 0 ? Object.keys(rows[0]) : [];
	return {
		status: 'ok',
		responseData: {
			numResults: 1,
			results: [
				{
					resultType: 'resultSet',
					resultSet: {
						numColumns: cols.length,
						numRows: rows.length,
						numRowsInMessage: rows.length,
						columns: cols.map((name) => ({ name, dataType: { type: 'VARCHAR' } })),
						data: cols.map((col) => rows.map((row) => row[col] ?? null)),
					},
				},
			],
		},
	};
}

type MockStatement = {
	execute: jest.Mock;
	close: jest.Mock;
};

function rowCountResult(rowCount: number) {
	return {
		status: 'ok',
		responseData: {
			numResults: 1,
			results: [{ resultType: 'rowCount', rowCount }],
		},
	};
}

describe('SESSION_FORMATS', () => {
	it("holds Exasol's default number and date formats", () => {
		expect(SESSION_FORMATS).toEqual({
			numericCharacters: '.,',
			dateFormat: 'YYYY-MM-DD',
			datetimeFormat: 'YYYY-MM-DD HH24:MI:SS.FF6',
		});
	});
});

describe('queryForError()', () => {
	// The operations inline their values into the statement; error messages must not carry them.
	it('replaces every text literal with ?, including one with an escaped quote', () => {
		expect(
			queryForError(`UPDATE "S"."T" SET "N" = 'it''s', "D" = '2025-01-15' WHERE "ID" = '1'`),
		).toBe(`UPDATE "S"."T" SET "N" = ?, "D" = ? WHERE "ID" = ?`);
	});

	it('replaces the TRUE/FALSE keywords with ?, but keeps IS NULL and NULL', () => {
		expect(
			queryForError(`UPDATE "S"."T" SET "B" = TRUE, "N" = NULL WHERE "F" = FALSE AND "C" IS NULL`),
		).toBe(`UPDATE "S"."T" SET "B" = ?, "N" = NULL WHERE "F" = ? AND "C" IS NULL`);
	});

	it('keeps quoted identifiers, even with a quote or a keyword inside', () => {
		expect(queryForError(`DELETE FROM "S"."O'Brien" WHERE "TRUE" = 'x' OR "A""B" LIKE '%y%'`)).toBe(
			`DELETE FROM "S"."O'Brien" WHERE "TRUE" = ? OR "A""B" LIKE ?`,
		);
	});

	it('keeps a single-row VALUES list', () => {
		expect(queryForError(`INSERT INTO "S"."T" ("ID", "N") VALUES ('1', NULL)`)).toBe(
			`INSERT INTO "S"."T" ("ID", "N") VALUES (?, NULL)`,
		);
	});

	// A batch of any size becomes one short message.
	it("shortens a batched Insert's VALUES list to its first row and the number of rows", () => {
		const rows = Array.from({ length: 5000 }, (_, i) => `('${i}', 'name ${i}', TRUE)`).join(', ');

		expect(queryForError(`INSERT INTO "S"."T" ("ID", "N", "B") VALUES ${rows}`)).toBe(
			`INSERT INTO "S"."T" ("ID", "N", "B") VALUES (?, ?, ?), … (5000 rows)`,
		);
	});

	it("shortens an Upsert's VALUES list and its VARCHAR-typed NULLs, keeping the rest", () => {
		const merge =
			'MERGE INTO "S"."T" target\n' +
			'USING (\n' +
			"  VALUES ('1', CAST(NULL AS VARCHAR(2000000))),\n" +
			"         ('2', 'b')\n" +
			') src("ID", "N")\n' +
			'ON target."ID" = src."ID"\n' +
			'WHEN NOT MATCHED THEN\n' +
			'  INSERT ("ID", "N") VALUES (src."ID", src."N")';

		expect(queryForError(merge)).toBe(
			'MERGE INTO "S"."T" target\n' +
				'USING (\n' +
				'  VALUES (?, NULL), … (2 rows)\n' +
				') src("ID", "N")\n' +
				'ON target."ID" = src."ID"\n' +
				'WHEN NOT MATCHED THEN\n' +
				'  INSERT ("ID", "N") VALUES (src."ID", src."N")',
		);
	});

	it('masks the rest of the statement after an unterminated text literal', () => {
		expect(queryForError(`SELECT * FROM "S"."T" WHERE "A" = 'abc`)).toBe(
			`SELECT * FROM "S"."T" WHERE "A" = ?`,
		);
	});
});

describe('runRawStatement()', () => {
	let mockDriver: { query: jest.Mock };

	beforeEach(() => {
		mockDriver = { query: jest.fn().mockResolvedValue(rowCountResult(1)) };
	});

	it('queries with the raw response type and returns the rowCount from a successful response', async () => {
		mockDriver.query.mockResolvedValue(rowCountResult(3));

		const affectedRows = await runRawStatement(
			mockDriver as unknown as ExasolDriver,
			'DELETE FROM "S"."T" WHERE "ID" = 1',
			'Statement failed',
		);

		expect(mockDriver.query).toHaveBeenCalledWith(
			'DELETE FROM "S"."T" WHERE "ID" = 1',
			SESSION_FORMATS,
			undefined,
			'raw',
		);
		expect(affectedRows).toBe(3);
	});

	it('falls back to zero affected rows when rowCount is missing from the response', async () => {
		mockDriver.query.mockResolvedValue({ status: 'ok', responseData: { results: [{}] } });

		const affectedRows = await runRawStatement(
			mockDriver as unknown as ExasolDriver,
			'DELETE FROM "S"."T" WHERE "ID" = 1',
			'Statement failed',
		);

		expect(affectedRows).toBe(0);
	});

	it('falls back to zero affected rows when the results array is empty', async () => {
		mockDriver.query.mockResolvedValue({ status: 'ok', responseData: { results: [] } });

		const affectedRows = await runRawStatement(
			mockDriver as unknown as ExasolDriver,
			'DELETE FROM "S"."T" WHERE "ID" = 1',
			'Statement failed',
		);

		expect(affectedRows).toBe(0);
	});

	it('falls back to zero affected rows when results is missing from responseData', async () => {
		mockDriver.query.mockResolvedValue({ status: 'ok', responseData: {} });

		const affectedRows = await runRawStatement(
			mockDriver as unknown as ExasolDriver,
			'DELETE FROM "S"."T" WHERE "ID" = 1',
			'Statement failed',
		);

		expect(affectedRows).toBe(0);
	});

	it('throws the failure message when responseData is missing entirely', async () => {
		mockDriver.query.mockResolvedValue({ status: 'ok' });

		await expect(
			runRawStatement(
				mockDriver as unknown as ExasolDriver,
				'DELETE FROM "S"."T" WHERE "ID" = 1',
				'Statement failed',
			),
		).rejects.toThrow('Statement failed');
	});

	it('throws the exception text when the response status is an error', async () => {
		mockDriver.query.mockResolvedValue({
			status: 'error',
			exception: { text: 'column not found' },
		});

		await expect(
			runRawStatement(
				mockDriver as unknown as ExasolDriver,
				'DELETE FROM "S"."T"',
				'Statement failed',
			),
		).rejects.toThrow('column not found');
	});

	it('falls back to the provided failure message when the error response has no exception text', async () => {
		mockDriver.query.mockResolvedValue({ status: 'error' });

		await expect(
			runRawStatement(
				mockDriver as unknown as ExasolDriver,
				'DELETE FROM "S"."T"',
				'Statement failed',
			),
		).rejects.toThrow('Statement failed');
	});
});

describe('runQuery()', () => {
	let mockStatement: MockStatement;
	let mockDriver: { query: jest.Mock; prepare: jest.Mock };
	let context: IExecuteFunctions;

	beforeEach(() => {
		mockStatement = {
			execute: jest.fn().mockResolvedValue(selectResult([])),
			close: jest.fn().mockResolvedValue(undefined),
		};
		mockDriver = {
			query: jest.fn().mockResolvedValue(selectResult([])),
			prepare: jest.fn().mockResolvedValue(mockStatement),
		};
		context = {
			getNode: jest.fn().mockReturnValue({ name: 'Exasol', type: 'exasol' }),
		} as unknown as IExecuteFunctions;
	});

	it('runs the raw path and returns pivoted rows when there are no bound params', async () => {
		mockDriver.query.mockResolvedValue(selectResult([{ ID: 1 }, { ID: 2 }]));

		const rows = await runQuery(context, mockDriver as unknown as ExasolDriver, 'SELECT * FROM T', [], 0);

		expect(mockDriver.query).toHaveBeenCalledWith('SELECT * FROM T', SESSION_FORMATS, undefined, 'raw');
		expect(mockDriver.prepare).not.toHaveBeenCalled();
		expect(rows).toEqual([{ ID: 1 }, { ID: 2 }]);
	});

	it('prepares the statement and binds params when there are bound params', async () => {
		mockStatement.execute.mockResolvedValue(selectResult([{ ID: 1 }]));

		const rows = await runQuery(
			context,
			mockDriver as unknown as ExasolDriver,
			'SELECT * FROM T WHERE ID = ?',
			[1],
			0,
		);

		expect(mockDriver.prepare).toHaveBeenCalledWith('SELECT * FROM T WHERE ID = ?');
		expect(mockStatement.execute).toHaveBeenCalledWith(1);
		expect(rows).toEqual([{ ID: 1 }]);
	});

	it('closes the prepared statement after execution', async () => {
		await runQuery(context, mockDriver as unknown as ExasolDriver, 'SELECT * FROM T WHERE ID = ?', [1], 0);

		expect(mockStatement.close).toHaveBeenCalledTimes(1);
	});

	it('closes the prepared statement even when execution fails', async () => {
		mockStatement.execute.mockRejectedValue(new Error('boom'));

		await expect(
			runQuery(context, mockDriver as unknown as ExasolDriver, 'SELECT * FROM T WHERE ID = ?', [1], 0),
		).rejects.toThrow();
		expect(mockStatement.close).toHaveBeenCalledTimes(1);
	});

	it('returns an empty array when the response has no result set (defensive)', async () => {
		mockDriver.query.mockResolvedValue({ status: 'ok', responseData: { numResults: 0, results: [] } });

		const rows = await runQuery(context, mockDriver as unknown as ExasolDriver, 'SELECT * FROM T', [], 0);

		expect(rows).toEqual([]);
	});

	it('returns an empty array when responseData has no results array (defensive)', async () => {
		mockDriver.query.mockResolvedValue({ status: 'ok', responseData: {} });

		const rows = await runQuery(context, mockDriver as unknown as ExasolDriver, 'SELECT * FROM T', [], 0);

		expect(rows).toEqual([]);
	});

	it('throws NodeOperationError when responseData is missing entirely, instead of treating it as zero rows', async () => {
		mockDriver.query.mockResolvedValue({ status: 'ok' });

		const thrown = await runQuery(
			context,
			mockDriver as unknown as ExasolDriver,
			'SELECT * FROM T',
			[],
			0,
		).catch((e) => e);

		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect((thrown as NodeOperationError).message).toBe(
			'Query returned no response data (query: SELECT * FROM T)',
		);
	});

	it('throws NodeOperationError with the query text and itemIndex when the driver reports status: error', async () => {
		mockDriver.query.mockResolvedValue({
			status: 'error',
			exception: { sqlCode: 'E-1', text: 'table not found' },
		});

		const thrown = await runQuery(
			context,
			mockDriver as unknown as ExasolDriver,
			'SELECT * FROM T',
			[],
			2,
		).catch((e) => e);

		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect((thrown as NodeOperationError).message).toBe(
			'table not found (query: SELECT * FROM T)',
		);
		expect((thrown as NodeOperationError).context).toMatchObject({ itemIndex: 2 });
	});

	it('falls back to a generic message when the error response has no exception details', async () => {
		mockDriver.query.mockResolvedValue({ status: 'error', exception: undefined });

		const thrown = await runQuery(
			context,
			mockDriver as unknown as ExasolDriver,
			'SELECT * FROM T',
			[],
			0,
		).catch((e) => e);

		expect((thrown as NodeOperationError).message).toBe('Query failed (query: SELECT * FROM T)');
	});

	it('wraps a rejected driver call with the query text too', async () => {
		mockDriver.query.mockRejectedValue(new Error('connection reset'));

		const thrown = await runQuery(
			context,
			mockDriver as unknown as ExasolDriver,
			'SELECT * FROM T',
			[],
			0,
		).catch((e) => e);

		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect((thrown as NodeOperationError).message).toBe(
			'connection reset (query: SELECT * FROM T)',
		);
	});
});
