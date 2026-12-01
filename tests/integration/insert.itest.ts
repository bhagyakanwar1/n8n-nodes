import { NodeOperationError } from 'n8n-workflow';

import type { ExasolDriver } from '@exasol/exasol-driver-ts';

import { Exasol } from '../../nodes/Exasol/Exasol.node';
import { useExasolTestFixture } from './fixtures';
import { buildExecuteFunctions } from './nodeTestHelper';

describe('Insert operation', () => {
	const fixture = useExasolTestFixture({
		setupData: async (driver: ExasolDriver, schema: string) => {
			await driver.execute(`CREATE TABLE ${schema}.ITEMS (ID INTEGER, NAME VARCHAR(100))`);
		},
	});

	// ID comes back over the wire as either a number or a numeric string depending on the
	// driver's decoding of INTEGER — coerced here with Number() so assertions don't depend on
	// which representation the driver happens to choose (same pattern as selectRows.itest.ts).
	async function rowsInItems(): Promise<Array<{ ID: number; NAME: string | null }>> {
		const result = await fixture.connection.query(
			`SELECT ID, NAME FROM ${fixture.schema}.ITEMS ORDER BY ID`,
		);
		return result.getRows().map((row) => ({ ID: Number(row.ID), NAME: row.NAME as string | null }));
	}

	it('inserts a single row via Auto-Map Input Data and verifies it landed', async () => {
		const ctx = buildExecuteFunctions({
			container: fixture.container,
			operation: 'insert',
			params: { schema: fixture.schema, table: 'ITEMS' },
			items: [{ json: { ID: 1, NAME: 'Val Thorens' } }],
		});
		const [result] = await new Exasol().execute.call(ctx);

		expect(result).toEqual([{ json: { affectedRows: 1 }, pairedItem: [{ item: 0 }] }]);
		expect(await rowsInItems()).toEqual([{ ID: 1, NAME: 'Val Thorens' }]);
	});

	it('inserts 5 rows in one batch and verifies affectedRows and row count', async () => {
		const items = Array.from({ length: 5 }, (_, i) => ({
			json: { ID: i + 1, NAME: `Resort ${i + 1}` },
		}));
		const ctx = buildExecuteFunctions({
			container: fixture.container,
			operation: 'insert',
			params: { schema: fixture.schema, table: 'ITEMS' },
			items,
		});
		const [result] = await new Exasol().execute.call(ctx);

		expect(result).toEqual([
			{ json: { affectedRows: 5 }, pairedItem: [0, 1, 2, 3, 4].map((item) => ({ item })) },
		]);
		expect(await rowsInItems()).toHaveLength(5);
	});

	it('inserts rows using Map Each Column Below (defineBelow)', async () => {
		const ctx = buildExecuteFunctions({
			container: fixture.container,
			operation: 'insert',
			params: {
				schema: fixture.schema,
				table: 'ITEMS',
				dataMode: 'defineBelow',
				columns: { mappings: [{ column: 'ID', value: 7 }, { column: 'NAME', value: 'Kitzbuhel' }] },
			},
			items: [{ json: {} }],
		});
		const [result] = await new Exasol().execute.call(ctx);

		expect(result).toEqual([{ json: { affectedRows: 1 }, pairedItem: [{ item: 0 }] }]);
		expect(await rowsInItems()).toEqual([{ ID: 7, NAME: 'Kitzbuhel' }]);
	});

	it('throws NodeOperationError for an unknown table', async () => {
		const ctx = buildExecuteFunctions({
			container: fixture.container,
			operation: 'insert',
			params: { schema: fixture.schema, table: 'NO_SUCH_TABLE' },
			items: [{ json: { ID: 1, NAME: 'x' } }],
		});

		const thrown = await new Exasol().execute.call(ctx).catch((e) => e);

		// The driver's prepare() unconditionally reads response.responseData.statementHandle
		// (see the identical caveat in selectRows/execute.ts's runSelect() about .columns), so a
		// failed createPreparedStatement — e.g. for a nonexistent table — surfaces as a generic
		// "Cannot read properties of undefined" TypeError rather than Exasol's own SQL exception
		// text. What we can still assert: it's a NodeOperationError, attributed with the SQL that
		// caused it, and nothing was written to the table.
		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect((thrown as NodeOperationError).message).toContain(
			`(query: INSERT INTO "${fixture.schema}"."NO_SUCH_TABLE"`,
		);
		expect(await rowsInItems()).toEqual([]);
	});

	// The driver takes the values as spread arguments, which Node limits (~124k on Node 22): 130,000
	// values in one call failed with "Maximum call stack size exceeded". They are sent in chunks.
	describe('large inputs', () => {
		/** Builds `count` items for a 10-column table WIDE (ID, C1..C9). */
		function wideItems(count: number, name: (i: number) => string = () => 'x') {
			return Array.from({ length: count }, (_, i) => ({
				json: Object.fromEntries([
					['ID', i],
					...Array.from({ length: 9 }, (_, c) => [`C${c + 1}`, name(i)]),
				]),
			}));
		}

		/** Creates WIDE with VARCHAR(5) columns, so a longer value makes a row fail. */
		async function createWideTable(): Promise<void> {
			const columns = Array.from({ length: 9 }, (_, c) => `C${c + 1} VARCHAR(5)`).join(', ');
			await fixture.connection.execute(`CREATE TABLE ${fixture.schema}.WIDE (ID INTEGER, ${columns})`);
		}

		/** Counts the rows in WIDE. */
		async function wideRowCount(): Promise<number> {
			const result = await fixture.connection.query(`SELECT COUNT(*) AS N FROM ${fixture.schema}.WIDE`);
			return Number(result.getRows()[0].N);
		}

		it('inserts 13,000 items × 10 columns', async () => {
			await createWideTable();
			const ctx = buildExecuteFunctions({
				container: fixture.container,
				operation: 'insert',
				params: { schema: fixture.schema, table: 'WIDE' },
				items: wideItems(13_000),
			});

			const [result] = await new Exasol().execute.call(ctx);

			expect(result[0].json).toEqual({ affectedRows: 13_000 });
			expect(await wideRowCount()).toBe(13_000);
		});

		it('inserts no row when a row in a later chunk fails', async () => {
			await createWideTable();
			const ctx = buildExecuteFunctions({
				container: fixture.container,
				operation: 'insert',
				params: { schema: fixture.schema, table: 'WIDE' },
				// The last item's values are too long for VARCHAR(5).
				items: wideItems(13_000, (i) => (i === 12_999 ? 'too long' : 'x')),
			});

			const thrown = await new Exasol().execute.call(ctx).catch((e) => e);

			expect(thrown).toBeInstanceOf(NodeOperationError);
			expect((thrown as Error).message).toMatch(
				/^GlobalTransactionRollback msg: data exception - string data, right truncation/,
			);
			expect(await wideRowCount()).toBe(0);
		});
	});
});
