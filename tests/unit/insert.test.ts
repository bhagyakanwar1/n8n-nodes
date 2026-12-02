import type { IExecuteFunctions, INodeExecutionData } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

// Must be imported before Exasol.node below: this module calls jest.mock('@exasol/exasol-driver-ts'),
// which only replaces the driver for modules required afterwards in this file's require order.
import { rowCountResult, setupMockDriver, type MockDriver } from './testHelpers/mockDriver';
import { itValidatesSchemaAndTable } from './testHelpers/schemaTableValidation';
import { Exasol } from '../../nodes/Exasol/Exasol.node';
import { SESSION_FORMATS } from '../../nodes/Exasol/operations/shared/statementRunner';

describe('Insert operation', () => {
	let node: Exasol;
	let mockDriver: MockDriver;

	beforeEach(() => {
		node = new Exasol();
		({ mockDriver } = setupMockDriver());
		mockDriver.query.mockResolvedValue(rowCountResult(0));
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
		mockDriver.query.mockResolvedValue(rowCountResult(1));

		const [result] = await node.execute.call(
			makeContext({ items: [{ json: { ID: 1, NAME: 'a' } }] }),
		);

		expect(mockDriver.query).toHaveBeenCalledWith(
			`INSERT INTO "MY_SCHEMA"."MY_TABLE" ("ID", "NAME") VALUES ('1', 'a')`,
			SESSION_FORMATS,
			undefined,
			'raw',
		);
		expect(result).toEqual([{ json: { affectedRows: 1 }, pairedItem: [{ item: 0 }] }]);
	});

	it('batches multiple items into one INSERT with one VALUES tuple per item', async () => {
		mockDriver.query.mockResolvedValue(rowCountResult(3));

		const [result] = await node.execute.call(
			makeContext({
				items: [
					{ json: { ID: 1, NAME: 'a' } },
					{ json: { ID: 2, NAME: 'b' } },
					{ json: { ID: 3, NAME: 'c' } },
				],
			}),
		);

		expect(mockDriver.query).toHaveBeenCalledWith(
			`INSERT INTO "MY_SCHEMA"."MY_TABLE" ("ID", "NAME") VALUES ('1', 'a'), ('2', 'b'), ('3', 'c')`,
			SESSION_FORMATS,
			undefined,
			'raw',
		);
		expect(mockDriver.query).toHaveBeenCalledTimes(1);
		expect(result).toEqual([{ json: { affectedRows: 3 }, pairedItem: [{ item: 0 }, { item: 1 }, { item: 2 }] }]);
	});

	it('uses only the first item to determine the column list, and null for a later item missing a key', async () => {
		await node.execute.call(
			makeContext({
				items: [{ json: { ID: 1, NAME: 'a' } }, { json: { ID: 2 } }],
			}),
		);

		expect(mockDriver.query).toHaveBeenCalledWith(
			`INSERT INTO "MY_SCHEMA"."MY_TABLE" ("ID", "NAME") VALUES ('1', 'a'), ('2', NULL)`,
			SESSION_FORMATS,
			undefined,
			'raw',
		);
	});

	// ── Map Each Column Below (defineBelow) ─────────────────────────────────────

	it('builds an INSERT from the Columns collection (defineBelow)', async () => {
		mockDriver.query.mockResolvedValue(rowCountResult(1));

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

		expect(mockDriver.query).toHaveBeenCalledWith(
			`INSERT INTO "MY_SCHEMA"."MY_TABLE" ("ID", "NAME") VALUES ('42', 'z')`,
			SESSION_FORMATS,
			undefined,
			'raw',
		);
		expect(result).toEqual([{ json: { affectedRows: 1 }, pairedItem: [{ item: 0 }] }]);
	});

	it('throws NodeOperationError for an empty column name in the Columns collection', async () => {
		const ctx = makeContext({
			dataMode: 'defineBelow',
			columns: { mappings: [{ column: '', value: 1 }] },
		});

		const thrown = await node.execute.call(ctx).catch((e) => e);

		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect((thrown as NodeOperationError).message).toContain('Column name must be a non-empty string.');
		expect(mockDriver.query).not.toHaveBeenCalled();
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
		expect((thrown as NodeOperationError).message).toContain('Column name must be a non-empty string.');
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
		expect((thrown as NodeOperationError).message).toContain('Column name must be a non-empty string.');
	});

	it('uses null for a later item whose Columns mapping omits a column present in item 0 (defineBelow)', async () => {
		const columnsByItem: ColumnMappings[] = [
			{ mappings: [{ column: 'ID', value: 1 }, { column: 'NAME', value: 'a' }] },
			{ mappings: [{ column: 'ID', value: 2 }] },
		];
		await node.execute.call(
			makeContext({
				dataMode: 'defineBelow',
				items: [{ json: {} }, { json: {} }],
				columns: (itemIndex) => columnsByItem[itemIndex],
			}),
		);

		expect(mockDriver.query).toHaveBeenCalledWith(
			`INSERT INTO "MY_SCHEMA"."MY_TABLE" ("ID", "NAME") VALUES ('1', 'a'), ('2', NULL)`,
			SESSION_FORMATS,
			undefined,
			'raw',
		);
	});

	// The column list is fixed from item 0; if a later item's own Column-name field resolves (e.g.
	// via expression) to a name outside that list, silently dropping the value as null would lose
	// data with no indication in the result — this must fail loudly instead.
	it('throws NodeOperationError when a later item maps a column name not present in item 0 (defineBelow)', async () => {
		const columnsByItem: ColumnMappings[] = [
			{ mappings: [{ column: 'ID', value: 1 }, { column: 'NAME', value: 'a' }] },
			{ mappings: [{ column: 'ID', value: 2 }, { column: 'NAAME', value: 'typo' }] },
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
		expect(mockDriver.query).not.toHaveBeenCalled();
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

	// ── Value conversion ─────────────────────────────────────────────────────────

	// Every value is inlined as quoted text, which Exasol converts to the column's type.
	it('inlines numbers, dates and quotes as quoted text literals, and booleans as keywords', async () => {
		await node.execute.call(
			makeContext({
				items: [
					{
						json: {
							N: 2.5,
							B: true,
							D: new Date('2025-01-15T10:00:00.000Z'),
							S: "O'Brien",
						},
					},
				],
			}),
		);

		expect(mockDriver.query).toHaveBeenCalledWith(
			`INSERT INTO "MY_SCHEMA"."MY_TABLE" ("N", "B", "D", "S") VALUES ('2.5', TRUE, '2025-01-15 10:00:00.000', 'O''Brien')`,
			SESSION_FORMATS,
			undefined,
			'raw',
		);
	});

	it('rejects a nested object, naming the column and row, without querying', async () => {
		const ctx = makeContext({ items: [{ json: { ID: 1 } }, { json: { ID: { a: 1 } } }] });

		const thrown = await node.execute.call(ctx).catch((e) => e);

		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect((thrown as NodeOperationError).message).toMatch(
			/^Value for column "ID" in row 1 is of type object, which can't be written to a column as is\./,
		);
		expect(mockDriver.query).not.toHaveBeenCalled();
	});

	// ── Empty input ──────────────────────────────────────────────────────────────

	it('returns an empty array and never queries the driver when there are no input items', async () => {
		const [result] = await node.execute.call(makeContext({ items: [] }));

		expect(result).toEqual([]);
		expect(mockDriver.query).not.toHaveBeenCalled();
	});

	// ── Error handling ───────────────────────────────────────────────────────────

	it('throws NodeOperationError when the driver reports status: error', async () => {
		mockDriver.query.mockResolvedValue({
			status: 'error',
			exception: { sqlCode: 'E-1', text: 'not a table' },
		});

		await expect(node.execute.call(makeContext())).rejects.toBeInstanceOf(NodeOperationError);
	});

	it('uses a fallback message when the error response has no exception details', async () => {
		mockDriver.query.mockResolvedValue({ status: 'error', exception: undefined });

		const ctx = makeContext({ continueOnFail: true });
		const [[item]] = await node.execute.call(ctx);

		expect(item.json).toEqual({
			error: `Insert failed (query: INSERT INTO "MY_SCHEMA"."MY_TABLE" ("ID", "NAME") VALUES (?, ?))`,
		});
	});

	it('defaults affectedRows to 0 when the response has no rowCount', async () => {
		mockDriver.query.mockResolvedValue({
			status: 'ok',
			responseData: { numResults: 1, results: [{ resultType: 'rowCount' }] },
		});

		const [result] = await node.execute.call(makeContext());

		expect(result).toEqual([{ json: { affectedRows: 0 }, pairedItem: [{ item: 0 }] }]);
	});

	it('includes the executed SQL query in the error message', async () => {
		mockDriver.query.mockRejectedValue(new Error('connection reset'));

		const ctx = makeContext({ schema: 'S', table: 'T', continueOnFail: true });
		const [[item]] = await node.execute.call(ctx);

		expect(item.json).toEqual({
			error: `connection reset (query: INSERT INTO "S"."T" ("ID", "NAME") VALUES (?, ?))`,
		});
	});

	// The values are inlined into the INSERT, but must not end up in n8n's UI, history and logs;
	// a batch is shortened to one row, so the message stays short for any number of items.
	it('leaves every value out of the query in the error message, shortening the batch', async () => {
		mockDriver.query.mockRejectedValue(new Error('constraint violation'));

		const ctx = makeContext({
			schema: 'S',
			table: 'T',
			items: [
				{ json: { ID: 1, NAME: 'secret' } },
				{ json: { ID: 2, NAME: true } },
				{ json: { ID: 3, NAME: null } },
			],
			continueOnFail: true,
		});
		const [[item]] = await node.execute.call(ctx);

		expect(item.json).toEqual({
			error: 'constraint violation (query: INSERT INTO "S"."T" ("ID", "NAME") VALUES (?, ?), … (3 rows))',
		});
	});

	it('returns one error item with pairedItem for every input item when continueOnFail is true', async () => {
		mockDriver.query.mockRejectedValue(new Error('bad insert'));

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
		mockDriver.query.mockRejectedValue(new Error('bad insert'));

		await expect(node.execute.call(makeContext({ continueOnFail: false }))).rejects.toBeInstanceOf(
			NodeOperationError,
		);
	});

	// ── Validation ───────────────────────────────────────────────────────────────

	itValidatesSchemaAndTable({
		execute: (ctx) => node.execute.call(ctx),
		makeContext,
		assertNotExecuted: () => expect(mockDriver.query).not.toHaveBeenCalled(),
		assertTrimmedSqlExecuted: () =>
			expect(mockDriver.query).toHaveBeenCalledWith(
				`INSERT INTO "MY_SCHEMA"."MY_TABLE" ("ID", "NAME") VALUES ('1', 'a')`,
				SESSION_FORMATS,
				undefined,
				'raw',
			),
	});
});
