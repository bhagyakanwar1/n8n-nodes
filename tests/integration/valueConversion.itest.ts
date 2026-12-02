import { NodeOperationError } from 'n8n-workflow';

import type { ExasolDriver } from '@exasol/exasol-driver-ts';

import { Exasol } from '../../nodes/Exasol/Exasol.node';
import { useExasolTestFixture } from './fixtures';
import { buildExecuteFunctions, perItem } from './nodeTestHelper';

/**
 * Values reach Exasol as text, which Exasol converts to each column's type (see sqlValues.ts).
 * These tests cover every operation that sends values — Insert, Update, Upsert, Delete and Select
 * Rows' Where — against DOUBLE, BOOLEAN, DATE, TIMESTAMP, DECIMAL and VARCHAR columns, with both
 * the strings the UI's Value fields produce and the JS types input JSON and expressions produce.
 *
 * Before, bound values failed unless their JS type matched the column type exactly (e.g.
 * "getDouble: JSON value is not a double." for '1.5' or 2 into DOUBLE), and inlined numbers made
 * Exasol compare VARCHAR columns numerically.
 */
describe('Value conversion to column types', () => {
	const fixture = useExasolTestFixture({
		setupData: async (driver: ExasolDriver, schema: string) => {
			await driver.execute(
				`CREATE TABLE ${schema}.T (ID DECIMAL(18,0), F DOUBLE, B BOOLEAN, D DATE, TS TIMESTAMP, V VARCHAR(20))`,
			);
			await driver.execute(
				`INSERT INTO ${schema}.T VALUES ` +
					`(1, 1.5, TRUE, DATE '2025-01-15', TIMESTAMP '2025-01-15 10:00:00', '5'), ` +
					`(2, 2, FALSE, DATE '2025-02-01', TIMESTAMP '2025-02-01 08:30:00.250', '05'), ` +
					`(3, 10, NULL, NULL, NULL, '5.0')`,
			);
			// The issue's repro table: a VARCHAR key holding numbers written differently.
			await driver.execute(`CREATE TABLE ${schema}.K (K VARCHAR(10), V VARCHAR(10))`);
			await driver.execute(
				`INSERT INTO ${schema}.K VALUES ('5', 'a'), ('05', 'b'), ('5.0', 'c'), ('6', 'd')`,
			);
		},
	});

	/** One row of T as plain JS values; ID is coerced since DECIMAL may come back as a string. */
	type Row = {
		ID: number;
		F: number | null;
		B: boolean | null;
		D: string | null;
		TS: string | null;
		V: string | null;
	};

	async function rowsOfT(): Promise<Row[]> {
		const result = await fixture.connection.query(
			`SELECT ID, F, B, D, TS, V FROM ${fixture.schema}.T ORDER BY ID`,
		);
		return result.getRows().map((row) => ({ ...row, ID: Number(row.ID) }) as Row);
	}

	async function keysOfK(): Promise<string[]> {
		const result = await fixture.connection.query(`SELECT K FROM ${fixture.schema}.K ORDER BY K`);
		return result.getRows().map((row) => row.K as string);
	}

	async function run(operation: string, params: Record<string, unknown>, items = [{ json: {} }]) {
		const ctx = buildExecuteFunctions({
			container: fixture.container,
			operation,
			params: { schema: fixture.schema, table: 'T', ...params },
			items,
		});
		const [result] = await new Exasol().execute.call(ctx);
		return result;
	}

	const where = (column: string, operator: string, value: unknown) => ({
		where: { conditions: [{ column, operator, value }] },
	});

	// The node sends Exasol's default number and date formats with every statement, so '1.5' and
	// '2025-01-15' convert even on a database configured with e.g. a decimal comma or 'DD.MM.YYYY'
	// dates (Exasol then rejects them with "invalid character value for cast"). Changing the
	// system-wide settings would affect other sessions on the test database, so these tests read
	// the settings from inside the node's session, and change them for that session only.
	it("runs every operation in a session with Exasol's default number and date formats", async () => {
		const result = await run('executeQuery', {
			query:
				'SELECT PARAMETER_NAME, SESSION_VALUE FROM EXA_PARAMETERS ' +
				"WHERE PARAMETER_NAME IN ('NLS_NUMERIC_CHARACTERS', 'NLS_DATE_FORMAT', 'NLS_TIMESTAMP_FORMAT') " +
				'ORDER BY PARAMETER_NAME',
		});

		expect(result.map((item) => item.json)).toEqual([
			{ PARAMETER_NAME: 'NLS_DATE_FORMAT', SESSION_VALUE: 'YYYY-MM-DD' },
			{ PARAMETER_NAME: 'NLS_NUMERIC_CHARACTERS', SESSION_VALUE: '.,' },
			{ PARAMETER_NAME: 'NLS_TIMESTAMP_FORMAT', SESSION_VALUE: 'YYYY-MM-DD HH24:MI:SS.FF6' },
		]);
	});

	// Stands in for a session that loses the formats during an execution, e.g. the new session the
	// driver opens after a broken connection: the next statement must bring them back.
	it('restores the formats with the next statement after the session changed them', async () => {
		const result = await run(
			'executeQuery',
			{
				restrictToSelect: false,
				query: perItem([
					"ALTER SESSION SET NLS_NUMERIC_CHARACTERS = ',.'",
					"SELECT CAST('1.5' AS DOUBLE) AS F FROM DUAL",
				]),
			},
			[{ json: {} }, { json: {} }],
		);

		expect(result[1].json).toEqual({ F: 1.5 });
	});

	describe('Select Rows', () => {
		// The Value field always sends a string; previously DOUBLE and BOOLEAN filters failed.
		it.each([
			['DOUBLE', 'F', 'equals', '1.5', [1]],
			['DOUBLE, numeric order', 'F', 'lessThan', '10', [1, 2]],
			['BOOLEAN', 'B', 'equals', 'true', [1]],
			['DATE', 'D', 'equals', '2025-02-01', [2]],
			['TIMESTAMP', 'TS', 'equals', '2025-01-15 10:00:00', [1]],
			['DECIMAL, numeric order', 'ID', 'greaterThanOrEqual', '2', [2, 3]],
			['VARCHAR, text comparison', 'V', 'equals', '5', [1]],
		])('filters a %s column with a string value', async (_label, column, operator, value, ids) => {
			const result = await run('selectRows', {
				...where(column, operator, value),
				sort: { rules: [{ column: 'ID', direction: 'ASC' }] },
			});

			expect(result.map((item) => Number(item.json.ID))).toEqual(ids);
		});

		// Values from input JSON or expressions keep their JS type.
		it.each([
			['a number against DOUBLE', 'F', 2, [2]],
			['a boolean against BOOLEAN', 'B', false, [2]],
			['a Date against TIMESTAMP', 'TS', new Date('2025-02-01T08:30:00.250Z'), [2]],
			['a number against VARCHAR, compared as text', 'V', 5, [1]],
		])('filters with %s', async (_label, column, value, ids) => {
			const result = await run('selectRows', where(column, 'equals', value));

			expect(result.map((item) => Number(item.json.ID))).toEqual(ids);
		});

		it('rejects an object value', async () => {
			const thrown = await run('selectRows', where('V', 'equals', { a: 1 })).catch((e) => e);

			expect(thrown).toBeInstanceOf(NodeOperationError);
			expect((thrown as NodeOperationError).message).toMatch(
				/^Value for column "V" is of type object, which can't be written to a column as is\./,
			);
		});
	});

	describe('Insert', () => {
		it('inserts JS-typed values from input JSON into every column type', async () => {
			const result = await run('insert', {}, [
				{
					json: {
						ID: 4,
						F: 10,
						B: true,
						D: '2025-03-01',
						TS: new Date('2025-03-01T12:00:00.000Z'),
						V: 12345,
					},
				},
			]);

			expect(result).toEqual([{ json: { affectedRows: 1 }, pairedItem: [{ item: 0 }] }]);
			expect((await rowsOfT())[3]).toEqual({
				ID: 4,
				F: 10,
				B: true,
				D: '2025-03-01',
				TS: '2025-03-01 12:00:00.000000',
				V: '12345',
			});
		});

		it('inserts the strings the Define Below Value fields send into every column type', async () => {
			await run('insert', {
				dataMode: 'defineBelow',
				columns: {
					mappings: [
						{ column: 'ID', value: '4' },
						{ column: 'F', value: '1.25' },
						{ column: 'B', value: 'false' },
						{ column: 'D', value: '2025-03-01' },
						{ column: 'TS', value: '2025-03-01 12:00:00.5' },
						{ column: 'V', value: 'x' },
					],
				},
			});

			expect((await rowsOfT())[3]).toEqual({
				ID: 4,
				F: 1.25,
				B: false,
				D: '2025-03-01',
				TS: '2025-03-01 12:00:00.500000',
				V: 'x',
			});
		});

		it('inserts NULL into a column that is NULL in every row', async () => {
			await run('insert', {}, [
				{ json: { ID: 4, D: null, TS: null } },
				{ json: { ID: 5, D: null, TS: null } },
			]);

			const rows = await rowsOfT();
			expect(rows.slice(3).map((row) => [row.ID, row.D, row.TS])).toEqual([
				[4, null, null],
				[5, null, null],
			]);
		});

		it('rejects a nested object, naming the column and row, and inserts nothing', async () => {
			const thrown = await run('insert', {}, [
				{ json: { ID: 4, V: 'ok' } },
				{ json: { ID: 5, V: { a: 1 } } },
			]).catch((e) => e);

			expect(thrown).toBeInstanceOf(NodeOperationError);
			expect((thrown as NodeOperationError).message).toMatch(
				/^Value for column "V" in row 1 is of type object, which can't be written to a column as is\. To store it as JSON text, convert it with JSON\.stringify\(\) in an expression, e\.g\. \{\{ JSON\.stringify\(\$json\.meta\) \}\}\.$/,
			);
			expect(await rowsOfT()).toHaveLength(3);
		});

		it('reports a value Exasol cannot convert with the database error', async () => {
			const thrown = await run('insert', {}, [{ json: { ID: 4, F: 'abc' } }]).catch((e) => e);

			expect(thrown).toBeInstanceOf(NodeOperationError);
			expect((thrown as NodeOperationError).message).toMatch(
				/^data exception - invalid character value for cast; Value: 'abc' in write of column T\.F /,
			);
		});
	});

	describe('Update', () => {
		it('sets and filters DOUBLE and BOOLEAN columns with the strings the UI sends', async () => {
			const result = await run('update', {
				dataMode: 'defineBelow',
				columns: {
					mappings: [
						{ column: 'F', value: '3.5' },
						{ column: 'B', value: 'true' },
						{ column: 'TS', value: '2026-01-01 00:00:00' },
					],
				},
				...where('F', 'equals', '2'),
			});

			expect(result).toEqual([{ json: { affectedRows: 1 }, pairedItem: { item: 0 } }]);
			expect((await rowsOfT())[1]).toMatchObject({
				ID: 2,
				F: 3.5,
				B: true,
				TS: '2026-01-01 00:00:00.000000',
			});
		});

		it('sets JS-typed values from input JSON, filtering a BOOLEAN column', async () => {
			await run('update', where('B', 'equals', 'false'), [
				{ json: { F: 7, D: new Date('2026-05-06T00:00:00.000Z'), V: 42 } },
			]);

			expect((await rowsOfT())[1]).toMatchObject({ ID: 2, F: 7, D: '2026-05-06', V: '42' });
		});
	});

	describe('Delete', () => {
		// The issue's repro: `"K" = 5` compared numerically and deleted '5', '05' and '5.0'.
		it('compares a number with a VARCHAR column as text', async () => {
			const ctx = buildExecuteFunctions({
				container: fixture.container,
				operation: 'delete',
				params: { schema: fixture.schema, table: 'K', ...where('K', 'equals', 5) },
			});
			const [result] = await new Exasol().execute.call(ctx);

			expect(result).toEqual([{ json: { affectedRows: 1 }, pairedItem: { item: 0 } }]);
			expect(await keysOfK()).toEqual(['05', '5.0', '6']);
		});

		it.each([
			['DOUBLE, numeric order', 'F', 'greaterThan', '9', [1, 2]],
			['BOOLEAN', 'B', 'equals', 'true', [2, 3]],
			['DATE', 'D', 'equals', '2025-01-15', [2, 3]],
			['TIMESTAMP', 'TS', 'lessThan', '2025-02-01 08:30:00.250', [2, 3]],
		])(
			'deletes by a %s column with a string value',
			async (_label, column, operator, value, remaining) => {
				await run('delete', where(column, operator, value));

				expect((await rowsOfT()).map((row) => row.ID)).toEqual(remaining);
			},
		);
	});

	// A CHAR column is padded with spaces, and only a value Exasol types as CHAR — like the quoted
	// literals the node inlines — compares equal to it; a VARCHAR-typed value such as
	// CAST(? AS VARCHAR(…)) would match nothing.
	describe('CHAR columns', () => {
		beforeEach(async () => {
			await fixture.connection.execute(
				`CREATE TABLE ${fixture.schema}.C (ID DECIMAL(5,0), C CHAR(10))`,
			);
			await fixture.connection.execute(
				`INSERT INTO ${fixture.schema}.C VALUES (1, 'abc'), (2, 'de')`,
			);
		});

		async function charRows(): Promise<Array<[number, string | null]>> {
			const result = await fixture.connection.query(
				`SELECT ID, C FROM ${fixture.schema}.C ORDER BY ID`,
			);
			return result.getRows().map((row) => [Number(row.ID), row.C as string | null]);
		}

		async function runOnC(
			operation: string,
			params: Record<string, unknown>,
			items = [{ json: {} }],
		) {
			const ctx = buildExecuteFunctions({
				container: fixture.container,
				operation,
				params: { schema: fixture.schema, table: 'C', ...params },
				items,
			});
			const [result] = await new Exasol().execute.call(ctx);
			return result;
		}

		it.each([
			['equals', 'abc', [1]],
			['notEquals', 'abc', [2]],
			['lessThan', 'b', [1]],
			['like', 'ab%', [1]],
		])('filters with %s in Select Rows', async (operator, value, ids) => {
			const result = await runOnC('selectRows', where('C', operator, value));

			expect(result.map((item) => Number(item.json.ID))).toEqual(ids);
		});

		it('inserts, updates and deletes by a CHAR column', async () => {
			await runOnC('insert', {}, [{ json: { ID: 3, C: 'xyz' } }]);
			const updated = await runOnC('update', where('C', 'equals', 'de'), [{ json: { C: 'fg' } }]);
			const deleted = await runOnC('delete', where('C', 'equals', 'abc'));

			expect(updated).toEqual([{ json: { affectedRows: 1 }, pairedItem: { item: 0 } }]);
			expect(deleted).toEqual([{ json: { affectedRows: 1 }, pairedItem: { item: 0 } }]);
			expect(await charRows()).toEqual([
				[2, 'fg        '],
				[3, 'xyz       '],
			]);
		});
	});

	// TRUE/FALSE convert to a numeric flag column (1/0); the text 'true' doesn't.
	describe('booleans in a DECIMAL(1,0) flag column', () => {
		beforeEach(async () => {
			await fixture.connection.execute(
				`CREATE TABLE ${fixture.schema}.FLAGS (ID DECIMAL(5,0), FLAG DECIMAL(1,0), B BOOLEAN)`,
			);
		});

		async function flagRows(): Promise<Array<[number, number | null, boolean | null]>> {
			const result = await fixture.connection.query(
				`SELECT ID, FLAG, B FROM ${fixture.schema}.FLAGS ORDER BY ID`,
			);
			return result
				.getRows()
				.map((row) => [
					Number(row.ID),
					row.FLAG === null ? null : Number(row.FLAG),
					row.B as boolean | null,
				]);
		}

		async function runOnFlags(
			operation: string,
			params: Record<string, unknown>,
			items = [{ json: {} }],
		) {
			const ctx = buildExecuteFunctions({
				container: fixture.container,
				operation,
				params: { schema: fixture.schema, table: 'FLAGS', ...params },
				items,
			});
			const [result] = await new Exasol().execute.call(ctx);
			return result;
		}

		it('inserts, upserts and deletes by booleans, also next to NULLs', async () => {
			await runOnFlags('insert', {}, [
				{ json: { ID: 1, FLAG: true, B: true } },
				{ json: { ID: 2, FLAG: false, B: null } },
			]);
			await runOnFlags('upsert', { conflictColumns: ['ID'] }, [
				{ json: { ID: 2, FLAG: true, B: false } },
				{ json: { ID: 3, FLAG: null, B: null } },
			]);
			await runOnFlags('delete', where('FLAG', 'equals', true), [{ json: {} }]);

			expect(await flagRows()).toEqual([[3, null, null]]);
		});
	});

	describe('Upsert', () => {
		// The issue's repro: K = 5 matched '05' and '5.0' (rowCount 2) instead of inserting '5'.
		it('matches a number against a VARCHAR conflict column as text', async () => {
			await fixture.connection.execute(`DELETE FROM ${fixture.schema}.K WHERE K = '5'`);
			const ctx = buildExecuteFunctions({
				container: fixture.container,
				operation: 'upsert',
				params: { schema: fixture.schema, table: 'K', conflictColumns: ['K'] },
				items: [{ json: { K: 5, V: 'new' } }],
			});
			const [result] = await new Exasol().execute.call(ctx);

			expect(result).toEqual([{ json: { affectedRows: 1 }, pairedItem: [{ item: 0 }] }]);
			const rows = await fixture.connection.query(
				`SELECT K, V FROM ${fixture.schema}.K ORDER BY K`,
			);
			expect(rows.getRows()).toEqual([
				{ K: '05', V: 'b' },
				{ K: '5', V: 'new' },
				{ K: '5.0', V: 'c' },
				{ K: '6', V: 'd' },
			]);
		});

		it('updates and inserts values of every column type', async () => {
			const result = await run('upsert', { conflictColumns: ['ID'] }, [
				{
					json: {
						ID: '2',
						F: '2.75',
						B: 'true',
						D: '2026-01-02',
						TS: new Date('2026-01-02T03:04:05.006Z'),
						V: 7,
					},
				},
				{
					json: {
						ID: 4,
						F: 1e-3,
						B: false,
						D: new Date('2026-01-03T00:00:00.000Z'),
						TS: '2026-01-03 00:00:00',
						V: 'x',
					},
				},
			]);

			expect(result).toEqual([
				{ json: { affectedRows: 2 }, pairedItem: [{ item: 0 }, { item: 1 }] },
			]);
			const rows = await rowsOfT();
			expect(rows[1]).toEqual({
				ID: 2,
				F: 2.75,
				B: true,
				D: '2026-01-02',
				TS: '2026-01-02 03:04:05.006000',
				V: '7',
			});
			expect(rows[3]).toEqual({
				ID: 4,
				F: 0.001,
				B: false,
				D: '2026-01-03',
				TS: '2026-01-03 00:00:00.000000',
				V: 'x',
			});
		});

		// A VALUES column that is NULL in every row used to be typed BOOLEAN, failing with
		// "Incomparable Types: BOOLEAN and DATE!" even when no row matched.
		it('clears DATE and TIMESTAMP columns that are NULL in every row', async () => {
			const result = await run('upsert', { conflictColumns: ['ID'] }, [
				{ json: { ID: 1, D: null, TS: null } },
			]);

			expect(result).toEqual([{ json: { affectedRows: 1 }, pairedItem: [{ item: 0 }] }]);
			expect((await rowsOfT())[0]).toMatchObject({ ID: 1, D: null, TS: null });
		});

		// buildRow() fills a mapped column without a value with NULL, in every row here.
		it('null-fills a DATE column mapped without a value', async () => {
			await run('upsert', {
				conflictColumns: ['ID'],
				dataMode: 'defineBelow',
				columns: { mappings: [{ column: 'ID', value: '1' }, { column: 'D' }] },
			});

			expect((await rowsOfT())[0]).toMatchObject({ ID: 1, D: null });
		});

		// Previously stored as the text '[object Object]' without an error.
		it('rejects a nested object, naming the column and row, and writes nothing', async () => {
			const thrown = await run('upsert', { conflictColumns: ['ID'] }, [
				{ json: { ID: 1, V: { a: 1 } } },
			]).catch((e) => e);

			expect(thrown).toBeInstanceOf(NodeOperationError);
			expect((thrown as NodeOperationError).message).toMatch(
				/^Value for column "V" in row 0 is of type object, which can't be written to a column as is\./,
			);
			expect((await rowsOfT())[0].V).toBe('5');
		});
	});
});
