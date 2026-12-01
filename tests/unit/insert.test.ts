import type { IExecuteFunctions, INodeExecutionData } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

// Must be imported before Exasol.node below: this module calls jest.mock('@exasol/exasol-driver-ts'),
// which only replaces the driver for modules required afterwards in this file's require order.
import {
	rowCountResult,
	setupMockDriver,
	type MockDriver,
	type MockStatement,
} from './testHelpers/mockDriver';
import { itValidatesSchemaAndTable } from './testHelpers/schemaTableValidation';
import { Exasol } from '../../nodes/Exasol/Exasol.node';
import { MAX_VALUES_PER_EXECUTE } from '../../nodes/Exasol/operations/insert/execute';

describe('Insert operation', () => {
	let node: Exasol;
	let mockDriver: MockDriver;
	let mockStatement: MockStatement;

	beforeEach(() => {
		node = new Exasol();
		({ mockDriver, mockStatement } = setupMockDriver());
	});

	afterEach(() => {
		jest.clearAllMocks();
	});

	/**
	 * Builds a minimal IExecuteFunctions context wired to the "Insert" parameter shape.
	 * getNodeParameter dispatches by name, mirroring the fixedCollection shape n8n produces
	 * for "columns" ({ mappings: [...] }).
	 */
	type ColumnMappings = { mappings?: Array<{ column: unknown; value?: unknown }> };

	function makeContext(
		opts: {
			items?: INodeExecutionData[];
			schema?: string;
			table?: string;
			dataMode?: unknown;
			// A plain value applies to every item; a function receives the item index — mirrors
			// nodeTestHelper.ts's perItem() helper, needed to simulate a "Columns" mapping that
			// differs between items (e.g. one item's expression omitting a value).
			columns?: ColumnMappings | ((itemIndex: number) => ColumnMappings);
			continueOnFail?: boolean;
		} = {},
	): IExecuteFunctions {
		return {
			getCredentials: jest.fn().mockResolvedValue({
				host: 'localhost',
				port: 8563,
				user: 'u',
				password: 'p',
				schema: '',
			}),
			getInputData: jest.fn().mockReturnValue(opts.items ?? [{ json: { ID: 1, NAME: 'a' } }]),
			getNodeParameter: jest
				.fn()
				.mockImplementation((name: string, itemIndex?: number, fallback?: unknown) => {
					if (name === 'operation') return 'insert';
					if (name === 'schema') return opts.schema ?? 'MY_SCHEMA';
					if (name === 'table') return opts.table ?? 'MY_TABLE';
					if (name === 'dataMode') return opts.dataMode ?? fallback ?? 'autoMapInputData';
					if (name === 'columns') {
						if (typeof opts.columns === 'function') return opts.columns(itemIndex ?? 0);
						return opts.columns ?? fallback ?? {};
					}
					throw new Error(`Unexpected parameter name in mock: ${name}`);
				}),
			continueOnFail: jest.fn().mockReturnValue(opts.continueOnFail ?? false),
			getNode: jest.fn().mockReturnValue({ name: 'Exasol', type: 'exasol' }),
		} as unknown as IExecuteFunctions;
	}

	// ── Auto-Map Input Data ─────────────────────────────────────────────────────

	it('builds a single-row INSERT from the first item JSON keys (autoMapInputData)', async () => {
		mockStatement.execute.mockResolvedValue(rowCountResult(1));

		const [result] = await node.execute.call(
			makeContext({ items: [{ json: { ID: 1, NAME: 'a' } }] }),
		);

		expect(mockDriver.prepare).toHaveBeenCalledWith(
			'INSERT INTO "MY_SCHEMA"."MY_TABLE" ("ID", "NAME") VALUES (?, ?)',
		);
		expect(mockStatement.execute).toHaveBeenCalledWith(1, 'a');
		expect(result).toEqual([{ json: { affectedRows: 1 }, pairedItem: [{ item: 0 }] }]);
	});

	it('inserts multiple items with one single-row INSERT executed once with all values', async () => {
		mockStatement.execute.mockResolvedValue(rowCountResult(3));

		const [result] = await node.execute.call(
			makeContext({
				items: [
					{ json: { ID: 1, NAME: 'a' } },
					{ json: { ID: 2, NAME: 'b' } },
					{ json: { ID: 3, NAME: 'c' } },
				],
			}),
		);

		expect(mockDriver.prepare).toHaveBeenCalledWith(
			'INSERT INTO "MY_SCHEMA"."MY_TABLE" ("ID", "NAME") VALUES (?, ?)',
		);
		expect(mockStatement.execute).toHaveBeenCalledTimes(1);
		expect(mockStatement.execute).toHaveBeenCalledWith(1, 'a', 2, 'b', 3, 'c');
		expect(mockDriver.prepare).toHaveBeenCalledTimes(1);
		// A single execute() is atomic by itself, so no transaction is needed.
		expect(mockDriver.execute).not.toHaveBeenCalled();
		expect(result).toEqual([
			{ json: { affectedRows: 3 }, pairedItem: [{ item: 0 }, { item: 1 }, { item: 2 }] },
		]);
	});

	it('uses only the first item to determine the column list, and null for a later item missing a key', async () => {
		await node.execute.call(
			makeContext({
				items: [{ json: { ID: 1, NAME: 'a' } }, { json: { ID: 2 } }],
			}),
		);

		expect(mockStatement.execute).toHaveBeenCalledWith(1, 'a', 2, null);
	});

	// ── Map Each Column Below (defineBelow) ─────────────────────────────────────

	it('builds an INSERT from the Columns collection (defineBelow)', async () => {
		mockStatement.execute.mockResolvedValue(rowCountResult(1));

		const [result] = await node.execute.call(
			makeContext({
				dataMode: 'defineBelow',
				columns: {
					mappings: [
						{ column: 'ID', value: 42 },
						{ column: 'NAME', value: 'z' },
					],
				},
			}),
		);

		expect(mockDriver.prepare).toHaveBeenCalledWith(
			'INSERT INTO "MY_SCHEMA"."MY_TABLE" ("ID", "NAME") VALUES (?, ?)',
		);
		expect(mockStatement.execute).toHaveBeenCalledWith(42, 'z');
		expect(result).toEqual([{ json: { affectedRows: 1 }, pairedItem: [{ item: 0 }] }]);
	});

	it('throws NodeOperationError for an empty column name in the Columns collection', async () => {
		const ctx = makeContext({
			dataMode: 'defineBelow',
			columns: { mappings: [{ column: '', value: 1 }] },
		});

		const thrown = await node.execute.call(ctx).catch((e) => e);

		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect((thrown as NodeOperationError).message).toContain(
			'Column name must be a non-empty string.',
		);
		expect(mockDriver.prepare).not.toHaveBeenCalled();
	});

	// column?.trim() short-circuits on undefined without calling .trim() — distinct from the ''
	// case above, which does call .trim(). An n8n expression resolving Column to a non-string
	// exercises this path at runtime even though the UI type says string.
	it('throws NodeOperationError for an undefined column name in the Columns collection', async () => {
		const ctx = makeContext({
			dataMode: 'defineBelow',
			columns: { mappings: [{ column: undefined, value: 1 }] },
		});

		const thrown = await node.execute.call(ctx).catch((e) => e);

		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect((thrown as NodeOperationError).message).toContain(
			'Column name must be a non-empty string.',
		);
	});

	// A truthy non-string Column (e.g. a number from an expression) passes `column?.trim` being
	// truthy-checked via `?.` alone, since `?.` only guards null/undefined — must still be caught.
	it('throws NodeOperationError for a numeric column name in the Columns collection', async () => {
		const ctx = makeContext({
			dataMode: 'defineBelow',
			columns: { mappings: [{ column: 42, value: 1 }] },
		});

		const thrown = await node.execute.call(ctx).catch((e) => e);

		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect((thrown as NodeOperationError).message).toContain(
			'Column name must be a non-empty string.',
		);
	});

	it('uses null for a later item whose Columns mapping omits a column present in item 0 (defineBelow)', async () => {
		const columnsByItem: ColumnMappings[] = [
			{
				mappings: [
					{ column: 'ID', value: 1 },
					{ column: 'NAME', value: 'a' },
				],
			},
			{ mappings: [{ column: 'ID', value: 2 }] },
		];
		await node.execute.call(
			makeContext({
				dataMode: 'defineBelow',
				items: [{ json: {} }, { json: {} }],
				columns: (itemIndex) => columnsByItem[itemIndex],
			}),
		);

		expect(mockStatement.execute).toHaveBeenCalledWith(1, 'a', 2, null);
	});

	// The column list is fixed from item 0; if a later item's own Column-name field resolves (e.g.
	// via expression) to a name outside that list, silently dropping the value as null would lose
	// data with no indication in the result — this must fail loudly instead.
	it('throws NodeOperationError when a later item maps a column name not present in item 0 (defineBelow)', async () => {
		const columnsByItem: ColumnMappings[] = [
			{
				mappings: [
					{ column: 'ID', value: 1 },
					{ column: 'NAME', value: 'a' },
				],
			},
			{
				mappings: [
					{ column: 'ID', value: 2 },
					{ column: 'NAAME', value: 'typo' },
				],
			},
		];
		const ctx = makeContext({
			dataMode: 'defineBelow',
			items: [{ json: {} }, { json: {} }],
			columns: (itemIndex) => columnsByItem[itemIndex],
		});

		const thrown = await node.execute.call(ctx).catch((e) => e);

		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect((thrown as NodeOperationError).message).toContain('Item 1 maps column(s)');
		expect((thrown as NodeOperationError).message).toContain('NAAME');
		expect(mockStatement.execute).not.toHaveBeenCalled();
	});

	it('throws NodeOperationError when the Columns collection is empty (defineBelow)', async () => {
		const ctx = makeContext({ dataMode: 'defineBelow', columns: {} });

		const thrown = await node.execute.call(ctx).catch((e) => e);

		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect((thrown as NodeOperationError).message).toContain('No columns to insert');
	});

	it('throws NodeOperationError when the first item has no JSON keys (autoMapInputData)', async () => {
		const ctx = makeContext({ items: [{ json: {} }] });

		const thrown = await node.execute.call(ctx).catch((e) => e);

		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect((thrown as NodeOperationError).message).toContain('No columns to insert');
	});

	// ── Empty input ──────────────────────────────────────────────────────────────

	it('returns an empty array and never queries the driver when there are no input items', async () => {
		const [result] = await node.execute.call(makeContext({ items: [] }));

		expect(result).toEqual([]);
		expect(mockDriver.prepare).not.toHaveBeenCalled();
	});

	// ── Statement lifecycle ──────────────────────────────────────────────────────

	it('closes the prepared statement after execution', async () => {
		await node.execute.call(makeContext());

		expect(mockStatement.close).toHaveBeenCalledTimes(1);
	});

	it('returns the result when closing the prepared statement fails', async () => {
		mockStatement.execute.mockResolvedValue(rowCountResult(1));
		mockStatement.close.mockRejectedValue(new Error('close failed'));

		const [result] = await node.execute.call(makeContext());

		expect(result).toEqual([{ json: { affectedRows: 1 }, pairedItem: [{ item: 0 }] }]);
	});

	it('closes the prepared statement even when execution fails', async () => {
		mockStatement.execute.mockRejectedValue(new Error('boom'));

		await expect(node.execute.call(makeContext())).rejects.toThrow();

		expect(mockStatement.close).toHaveBeenCalledTimes(1);
	});

	// ── Error handling ───────────────────────────────────────────────────────────

	it('throws NodeOperationError when the driver reports status: error', async () => {
		mockStatement.execute.mockResolvedValue({
			status: 'error',
			exception: { sqlCode: 'E-1', text: 'not a table' },
		});

		await expect(node.execute.call(makeContext())).rejects.toBeInstanceOf(NodeOperationError);
	});

	it('uses a fallback message when the error response has no exception details', async () => {
		mockStatement.execute.mockResolvedValue({ status: 'error', exception: undefined });

		const ctx = makeContext({ continueOnFail: true });
		const [[item]] = await node.execute.call(ctx);

		expect(item.json).toEqual({
			error:
				'Insert failed (query: INSERT INTO "MY_SCHEMA"."MY_TABLE" ("ID", "NAME") VALUES (?, ?))',
		});
	});

	it('defaults affectedRows to 0 when the response has no rowCount', async () => {
		mockStatement.execute.mockResolvedValue({
			status: 'ok',
			responseData: { numResults: 1, results: [{ resultType: 'rowCount' }] },
		});

		const [result] = await node.execute.call(makeContext());

		expect(result).toEqual([{ json: { affectedRows: 0 }, pairedItem: [{ item: 0 }] }]);
	});

	it('includes the executed SQL query in the error message', async () => {
		mockStatement.execute.mockRejectedValue(new Error('connection reset'));

		const ctx = makeContext({ schema: 'S', table: 'T', continueOnFail: true });
		const [[item]] = await node.execute.call(ctx);

		expect(item.json).toEqual({
			error: 'connection reset (query: INSERT INTO "S"."T" ("ID", "NAME") VALUES (?, ?))',
		});
	});

	it('returns one error item with pairedItem for every input item when continueOnFail is true', async () => {
		mockStatement.execute.mockRejectedValue(new Error('bad insert'));

		const ctx = makeContext({
			items: [{ json: { ID: 1 } }, { json: { ID: 2 } }],
			continueOnFail: true,
		});
		const [result] = await node.execute.call(ctx);

		expect(result).toHaveLength(1);
		expect(result[0].pairedItem).toEqual([{ item: 0 }, { item: 1 }]);
		expect(result[0].json).toMatchObject({ error: expect.stringContaining('bad insert') });
	});

	it('throws NodeOperationError when continueOnFail is false', async () => {
		mockStatement.execute.mockRejectedValue(new Error('bad insert'));

		await expect(node.execute.call(makeContext({ continueOnFail: false }))).rejects.toBeInstanceOf(
			NodeOperationError,
		);
	});

	// ── Chunking large inputs ────────────────────────────────────────────────────

	describe('large inputs', () => {
		/** Builds `count` items with `columnCount` columns C0..Cn, valued by item index. */
		function itemsWith(count: number, columnCount: number): INodeExecutionData[] {
			return Array.from({ length: count }, (_, i) => ({
				json: Object.fromEntries(Array.from({ length: columnCount }, (_, c) => [`C${c}`, i])),
			}));
		}

		/** Context with one row more than fits into one execute() call (2 columns). */
		function twoChunkContext(): IExecuteFunctions {
			return makeContext({ items: itemsWith(MAX_VALUES_PER_EXECUTE / 2 + 1, 2) });
		}

		/** Number of values passed to each stmt.execute() call, in call order. */
		function valuesPerExecute(): number[] {
			return mockStatement.execute.mock.calls.map((args: unknown[]) => args.length);
		}

		/**
		 * Transaction statements sent via driver.execute(), in call order: the SQL text, followed
		 * by the autocommit value when the call sets that session attribute.
		 */
		function transactionStatements(): string[] {
			return mockDriver.execute.mock.calls.map((args: unknown[]) => {
				const [sql, attributes] = args as [string, { autocommit?: boolean } | undefined];
				return attributes ? `${sql} (autocommit ${attributes.autocommit})` : sql;
			});
		}

		/**
		 * Makes driver.execute() fail with `message` for `statement` — when called with session
		 * attributes if `withAttributes`, otherwise when called without.
		 */
		function failTransactionStatement(statement: string, message: string, withAttributes = false) {
			mockDriver.execute.mockImplementation(async (sql: string, attributes?: unknown) => {
				if (sql === statement && (attributes !== undefined) === withAttributes) {
					throw new Error(message);
				}
				return 0;
			});
		}

		it('sends exactly MAX_VALUES_PER_EXECUTE values in one execute() without a transaction', async () => {
			mockStatement.execute.mockResolvedValue(rowCountResult(MAX_VALUES_PER_EXECUTE / 2));

			const [result] = await node.execute.call(
				makeContext({ items: itemsWith(MAX_VALUES_PER_EXECUTE / 2, 2) }),
			);

			expect(valuesPerExecute()).toEqual([MAX_VALUES_PER_EXECUTE]);
			expect(mockDriver.execute).not.toHaveBeenCalled();
			expect(result[0].json).toEqual({ affectedRows: MAX_VALUES_PER_EXECUTE / 2 });
		});

		it('splits one row more into two execute() calls in one transaction and sums affectedRows', async () => {
			mockStatement.execute
				.mockResolvedValueOnce(rowCountResult(MAX_VALUES_PER_EXECUTE / 2))
				.mockResolvedValueOnce(rowCountResult(1));

			const [result] = await node.execute.call(twoChunkContext());

			expect(mockDriver.prepare).toHaveBeenCalledTimes(1);
			expect(mockDriver.prepare).toHaveBeenCalledWith(
				'INSERT INTO "MY_SCHEMA"."MY_TABLE" ("C0", "C1") VALUES (?, ?)',
			);
			expect(valuesPerExecute()).toEqual([MAX_VALUES_PER_EXECUTE, 2]);
			// The last row's values (item index 15000) are in the second chunk.
			expect(mockStatement.execute).toHaveBeenLastCalledWith(
				MAX_VALUES_PER_EXECUTE / 2,
				MAX_VALUES_PER_EXECUTE / 2,
			);
			expect(transactionStatements()).toEqual([
				'COMMIT (autocommit false)',
				'COMMIT',
				'COMMIT (autocommit true)',
			]);
			expect(mockStatement.close).toHaveBeenCalledTimes(1);
			// The prepared statement holds the driver's only connection: it must be prepared after
			// autocommit is off, and closed before the COMMIT.
			const [autocommitOff, commit] = mockDriver.execute.mock.invocationCallOrder;
			expect(autocommitOff).toBeLessThan(mockDriver.prepare.mock.invocationCallOrder[0]);
			expect(mockStatement.close.mock.invocationCallOrder[0]).toBeLessThan(commit);
			expect(result[0].json).toEqual({ affectedRows: MAX_VALUES_PER_EXECUTE / 2 + 1 });
		});

		it('keeps whole rows in each chunk when the column count does not divide the limit', async () => {
			const columnCount = 7;
			const rowsPerChunk = Math.floor(MAX_VALUES_PER_EXECUTE / columnCount);

			await node.execute.call(makeContext({ items: itemsWith(rowsPerChunk + 1, columnCount) }));

			expect(valuesPerExecute()).toEqual([rowsPerChunk * columnCount, columnCount]);
		});

		it('sends one row per execute() when a row has more values than the limit', async () => {
			const columnCount = MAX_VALUES_PER_EXECUTE + 1;

			await node.execute.call(makeContext({ items: itemsWith(2, columnCount) }));

			expect(valuesPerExecute()).toEqual([columnCount, columnCount]);
		});

		it('rolls back and reports the error when a later chunk fails', async () => {
			mockStatement.execute
				.mockResolvedValueOnce(rowCountResult(MAX_VALUES_PER_EXECUTE / 2))
				.mockResolvedValueOnce({ status: 'error', exception: { text: 'data exception' } });

			const thrown = await node.execute.call(twoChunkContext()).catch((e) => e);

			expect(thrown).toBeInstanceOf(NodeOperationError);
			expect((thrown as Error).message).toBe(
				'data exception (query: INSERT INTO "MY_SCHEMA"."MY_TABLE" ("C0", "C1") VALUES (?, ?))',
			);
			expect(transactionStatements()).toEqual([
				'COMMIT (autocommit false)',
				'ROLLBACK',
				'COMMIT (autocommit true)',
			]);
			expect(mockStatement.close.mock.invocationCallOrder[0]).toBeLessThan(
				mockDriver.execute.mock.invocationCallOrder[1],
			);
		});

		it('rolls back and reports the error when COMMIT fails', async () => {
			failTransactionStatement('COMMIT', 'commit conflict');

			const thrown = await node.execute.call(twoChunkContext()).catch((e) => e);

			expect((thrown as Error).message).toMatch(/^commit conflict \(query: INSERT INTO /);
			expect(transactionStatements()).toEqual([
				'COMMIT (autocommit false)',
				'COMMIT',
				'ROLLBACK',
				'COMMIT (autocommit true)',
			]);
		});

		it('reports the original error when ROLLBACK fails as well', async () => {
			mockStatement.execute.mockRejectedValue(new Error('connection reset'));
			failTransactionStatement('ROLLBACK', 'rollback failed');

			const thrown = await node.execute.call(twoChunkContext()).catch((e) => e);

			expect((thrown as Error).message).toMatch(/^connection reset \(query: INSERT INTO /);
			expect(transactionStatements()).toEqual([
				'COMMIT (autocommit false)',
				'ROLLBACK',
				'COMMIT (autocommit true)',
			]);
		});

		it('fails without inserting when autocommit cannot be turned off', async () => {
			failTransactionStatement('COMMIT', 'attribute rejected', true);

			const thrown = await node.execute.call(twoChunkContext()).catch((e) => e);

			expect((thrown as Error).message).toMatch(/^attribute rejected \(query: INSERT INTO /);
			expect(mockDriver.prepare).not.toHaveBeenCalled();
			expect(transactionStatements()).toEqual(['COMMIT (autocommit false)']);
		});

		it('rolls back and reports the error when prepare() fails inside the transaction', async () => {
			mockDriver.prepare.mockRejectedValue(new Error('object MY_TABLE not found'));

			const thrown = await node.execute.call(twoChunkContext()).catch((e) => e);

			expect((thrown as Error).message).toMatch(/^object MY_TABLE not found \(query: INSERT INTO /);
			expect(mockStatement.close).not.toHaveBeenCalled();
			expect(transactionStatements()).toEqual([
				'COMMIT (autocommit false)',
				'ROLLBACK',
				'COMMIT (autocommit true)',
			]);
		});

		// The driver replaces a broken connection without reporting it, and the new session has
		// autocommit on (reproduced against Exasol by killing the session): continuing there would
		// commit chunks one by one, or COMMIT nothing and report success. ROLLBACK and the
		// autocommit restore are skipped too: the database has rolled back the lost session, and
		// they would only reconnect.
		it('fails without preparing when the connection breaks after autocommit is turned off', async () => {
			mockDriver.execute.mockImplementation(async (_sql: string, attributes?: unknown) => {
				if (attributes) mockDriver.broken = true;
				return 0;
			});

			const thrown = await node.execute.call(twoChunkContext()).catch((e) => e);

			expect(thrown).toBeInstanceOf(NodeOperationError);
			expect((thrown as Error).message).toMatch(
				/^The connection to the database was lost during the Insert transaction\. /,
			);
			expect(mockDriver.prepare).not.toHaveBeenCalled();
			expect(transactionStatements()).toEqual(['COMMIT (autocommit false)']);
		});

		it('fails without COMMIT when the connection breaks while inserting', async () => {
			mockStatement.close.mockImplementation(async () => {
				mockDriver.broken = true;
			});

			const thrown = await node.execute.call(twoChunkContext()).catch((e) => e);

			expect(thrown).toBeInstanceOf(NodeOperationError);
			expect((thrown as Error).message).toMatch(
				/^The connection to the database was lost during the Insert transaction\. /,
			);
			expect(transactionStatements()).toEqual(['COMMIT (autocommit false)']);
		});

		it('reports a chunk failure on a lost connection without ROLLBACK', async () => {
			mockStatement.execute.mockImplementation(async () => {
				mockDriver.broken = true;
				throw new Error('E-EDJS-3: Connection is broken');
			});

			const thrown = await node.execute.call(twoChunkContext()).catch((e) => e);

			expect((thrown as Error).message).toMatch(/^E-EDJS-3: Connection is broken \(query: /);
			expect(transactionStatements()).toEqual(['COMMIT (autocommit false)']);
		});

		it('returns the result when turning autocommit back on fails', async () => {
			mockStatement.execute.mockResolvedValue(rowCountResult(1));
			mockDriver.execute.mockImplementation(
				async (_sql: string, attributes?: { autocommit?: boolean }) => {
					if (attributes?.autocommit === true) throw new Error('restore failed');
					return 0;
				},
			);

			const [result] = await node.execute.call(twoChunkContext());

			expect(result[0].json).toEqual({ affectedRows: 2 });
			expect(transactionStatements()).toEqual([
				'COMMIT (autocommit false)',
				'COMMIT',
				'COMMIT (autocommit true)',
			]);
		});
	});

	// ── Validation ───────────────────────────────────────────────────────────────

	itValidatesSchemaAndTable({
		execute: (ctx) => node.execute.call(ctx),
		makeContext,
		assertNotExecuted: () => expect(mockDriver.prepare).not.toHaveBeenCalled(),
		assertTrimmedSqlExecuted: () =>
			expect(mockDriver.prepare).toHaveBeenCalledWith(
				'INSERT INTO "MY_SCHEMA"."MY_TABLE" ("ID", "NAME") VALUES (?, ?)',
			),
	});
});
