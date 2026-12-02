import type { IExecuteFunctions, INodeExecutionData } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

// Must be imported before Exasol.node below: this module calls jest.mock('@exasol/exasol-driver-ts'),
// which only replaces the driver for modules required afterwards in this file's require order.
import { rowCountResult, setupMockDriver, type MockDriver } from './testHelpers/mockDriver';
import { itValidatesSchemaAndTable } from './testHelpers/schemaTableValidation';
import { Exasol } from '../../nodes/Exasol/Exasol.node';
import { SESSION_FORMATS } from '../../nodes/Exasol/operations/shared/statementRunner';

describe('Update operation', () => {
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

	type ColumnMappings = { mappings?: Array<{ column: unknown; value?: unknown }> };
	type WhereConditions = {
		conditions?: Array<{ column: string; operator: string; value?: unknown }>;
	};

	/**
	 * Builds a minimal IExecuteFunctions context wired to the "Update" parameter shape.
	 * getNodeParameter dispatches by name, mirroring the fixedCollection shapes n8n produces
	 * for "columns" ({ mappings: [...] }) and "where" ({ conditions: [...] }). A plain value
	 * applies to every item; a function receives the item index — mirrors nodeTestHelper.ts's
	 * perItem() helper, needed since Update reads its SET/WHERE parameters independently per item.
	 */
	function makeContext(
		opts: {
			items?: INodeExecutionData[];
			schema?: string;
			table?: string;
			dataMode?: unknown;
			columns?: ColumnMappings | ((itemIndex: number) => ColumnMappings);
			combineConditions?: unknown;
			where?: WhereConditions | ((itemIndex: number) => WhereConditions);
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
			getInputData: jest.fn().mockReturnValue(opts.items ?? [{ json: { NAME: 'a' } }]),
			getNodeParameter: jest
				.fn()
				.mockImplementation((name: string, itemIndex?: number, fallback?: unknown) => {
					if (name === 'operation') return 'update';
					if (name === 'schema') return opts.schema ?? 'MY_SCHEMA';
					if (name === 'table') return opts.table ?? 'MY_TABLE';
					if (name === 'dataMode') return opts.dataMode ?? fallback ?? 'autoMapInputData';
					if (name === 'columns') {
						if (typeof opts.columns === 'function') return opts.columns(itemIndex ?? 0);
						return opts.columns ?? fallback ?? {};
					}
					if (name === 'combineConditions') return opts.combineConditions ?? fallback ?? 'AND';
					if (name === 'where') {
						if (typeof opts.where === 'function') return opts.where(itemIndex ?? 0);
						// Unlike the other parameters here, the default below intentionally ignores
						// `fallback` (always {} from readWhereConditions's own getNodeParameter call):
						// most tests want a non-empty Where by default so they don't all have to pass
						// one just to get past the "Where is required" guard.
						return (
							opts.where ?? { conditions: [{ column: 'ID', operator: 'equals', value: 1 }] }
						);
					}
					throw new Error(`Unexpected parameter name in mock: ${name}`);
				}),
			continueOnFail: jest.fn().mockReturnValue(opts.continueOnFail ?? false),
			getNode: jest.fn().mockReturnValue({ name: 'Exasol', type: 'exasol' }),
		} as unknown as IExecuteFunctions;
	}

	// ── Auto-Map Input Data ─────────────────────────────────────────────────────

	it('builds an UPDATE from the item JSON keys (autoMapInputData)', async () => {
		mockDriver.query.mockResolvedValue(rowCountResult(1));

		const [result] = await node.execute.call(
			makeContext({
				items: [{ json: { NAME: 'a' } }],
				where: { conditions: [{ column: 'ID', operator: 'equals', value: 1 }] },
			}),
		);

		expect(mockDriver.query).toHaveBeenCalledWith(
			`UPDATE "MY_SCHEMA"."MY_TABLE" SET "NAME" = 'a' WHERE "ID" = '1'`,
			SESSION_FORMATS,
			undefined,
			'raw',
		);
		expect(result).toEqual([{ json: { affectedRows: 1 }, pairedItem: { item: 0 } }]);
	});

	it('runs one UPDATE per input item, with independent SET values and WHERE conditions', async () => {
		mockDriver.query.mockResolvedValue(rowCountResult(1));

		const itemsWhere: WhereConditions[] = [
			{ conditions: [{ column: 'ID', operator: 'equals', value: 1 }] },
			{ conditions: [{ column: 'ID', operator: 'equals', value: 2 }] },
		];
		const [result] = await node.execute.call(
			makeContext({
				items: [{ json: { NAME: 'a' } }, { json: { NAME: 'b' } }],
				where: (itemIndex) => itemsWhere[itemIndex],
			}),
		);

		expect(mockDriver.query).toHaveBeenCalledTimes(2);
		expect(mockDriver.query).toHaveBeenNthCalledWith(
			1,
			`UPDATE "MY_SCHEMA"."MY_TABLE" SET "NAME" = 'a' WHERE "ID" = '1'`,
			SESSION_FORMATS,
			undefined,
			'raw',
		);
		expect(mockDriver.query).toHaveBeenNthCalledWith(
			2,
			`UPDATE "MY_SCHEMA"."MY_TABLE" SET "NAME" = 'b' WHERE "ID" = '2'`,
			SESSION_FORMATS,
			undefined,
			'raw',
		);
		expect(result).toEqual([
			{ json: { affectedRows: 1 }, pairedItem: { item: 0 } },
			{ json: { affectedRows: 1 }, pairedItem: { item: 1 } },
		]);
	});

	it('turns a Where equals with an empty string into IS NULL, with no bound WHERE value', async () => {
		mockDriver.query.mockResolvedValue(rowCountResult(1));

		await node.execute.call(
			makeContext({
				items: [{ json: { NAME: 'a' } }],
				where: { conditions: [{ column: 'ID', operator: 'equals', value: '' }] },
			}),
		);

		expect(mockDriver.query).toHaveBeenCalledWith(
			`UPDATE "MY_SCHEMA"."MY_TABLE" SET "NAME" = 'a' WHERE "ID" IS NULL`,
			SESSION_FORMATS,
			undefined,
			'raw',
		);
	});

	it('writes a null JSON value as NULL', async () => {
		await node.execute.call(makeContext({ items: [{ json: { NAME: null } }] }));

		expect(mockDriver.query).toHaveBeenCalledWith(
			`UPDATE "MY_SCHEMA"."MY_TABLE" SET "NAME" = NULL WHERE "ID" = '1'`,
			SESSION_FORMATS,
			undefined,
			'raw',
		);
	});

	// ── Map Each Column Below (defineBelow) ─────────────────────────────────────

	it('builds an UPDATE from the Columns collection (defineBelow)', async () => {
		mockDriver.query.mockResolvedValue(rowCountResult(1));

		const [result] = await node.execute.call(
			makeContext({
				dataMode: 'defineBelow',
				columns: { mappings: [{ column: 'NAME', value: 'z' }] },
			}),
		);

		expect(mockDriver.query).toHaveBeenCalledWith(
			`UPDATE "MY_SCHEMA"."MY_TABLE" SET "NAME" = 'z' WHERE "ID" = '1'`,
			SESSION_FORMATS,
			undefined,
			'raw',
		);
		expect(result).toEqual([{ json: { affectedRows: 1 }, pairedItem: { item: 0 } }]);
	});

	it('binds multiple mapped columns in the order given', async () => {
		await node.execute.call(
			makeContext({
				dataMode: 'defineBelow',
				columns: {
					mappings: [
						{ column: 'NAME', value: 'z' },
						{ column: 'ALTITUDE', value: 100 },
					],
				},
			}),
		);

		expect(mockDriver.query).toHaveBeenCalledWith(
			`UPDATE "MY_SCHEMA"."MY_TABLE" SET "NAME" = 'z', "ALTITUDE" = '100' WHERE "ID" = '1'`,
			SESSION_FORMATS,
			undefined,
			'raw',
		);
	});

	it('uses null for a mapping row with no Value set (defineBelow)', async () => {
		await node.execute.call(
			makeContext({
				dataMode: 'defineBelow',
				columns: { mappings: [{ column: 'NAME' }] },
			}),
		);

		expect(mockDriver.query).toHaveBeenCalledWith(
			`UPDATE "MY_SCHEMA"."MY_TABLE" SET "NAME" = NULL WHERE "ID" = '1'`,
			SESSION_FORMATS,
			undefined,
			'raw',
		);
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
		expect(mockDriver.query).not.toHaveBeenCalled();
	});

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

	it('throws NodeOperationError when the Columns collection is empty (defineBelow)', async () => {
		const ctx = makeContext({ dataMode: 'defineBelow', columns: {} });

		const thrown = await node.execute.call(ctx).catch((e) => e);

		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect((thrown as NodeOperationError).message).toContain('No columns to update');
	});

	it('throws NodeOperationError when the item has no JSON keys (autoMapInputData)', async () => {
		const ctx = makeContext({ items: [{ json: {} }] });

		const thrown = await node.execute.call(ctx).catch((e) => e);

		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect((thrown as NodeOperationError).message).toContain('No columns to update');
	});

	// ── WHERE conditions ─────────────────────────────────────────────────────────

	it('combines multiple WHERE conditions with the selected combinator', async () => {
		await node.execute.call(
			makeContext({
				combineConditions: 'OR',
				where: {
					conditions: [
						{ column: 'A', operator: 'equals', value: 1 },
						{ column: 'B', operator: 'like', value: '%x%' },
					],
				},
			}),
		);

		expect(mockDriver.query).toHaveBeenCalledWith(
			`UPDATE "MY_SCHEMA"."MY_TABLE" SET "NAME" = 'a' WHERE "A" = '1' OR "B" LIKE '%x%'`,
			SESSION_FORMATS,
			undefined,
			'raw',
		);
	});

	it('supports IS NULL, which binds no value', async () => {
		await node.execute.call(
			makeContext({ where: { conditions: [{ column: 'NAME', operator: 'isNull' }] } }),
		);

		expect(mockDriver.query).toHaveBeenCalledWith(
			`UPDATE "MY_SCHEMA"."MY_TABLE" SET "NAME" = 'a' WHERE "NAME" IS NULL`,
			SESSION_FORMATS,
			undefined,
			'raw',
		);
	});

	it('throws NodeOperationError instead of interpolating an invalid Combine Conditions value', async () => {
		const ctx = makeContext({
			combineConditions: '1=1; DROP SCHEMA X CASCADE; --',
			where: {
				conditions: [
					{ column: 'A', operator: 'equals', value: 1 },
					{ column: 'B', operator: 'equals', value: 2 },
				],
			},
		});

		const thrown = await node.execute.call(ctx).catch((e) => e);

		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect((thrown as NodeOperationError).message).toContain('Invalid Where combinator');
		expect(mockDriver.query).not.toHaveBeenCalled();
	});

	it('throws NodeOperationError for a WHERE operator outside the known allow-list', async () => {
		const ctx = makeContext({
			where: { conditions: [{ column: 'A', operator: '1=1 OR "A" = ?', value: 1 }] },
		});

		const thrown = await node.execute.call(ctx).catch((e) => e);

		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect((thrown as NodeOperationError).message).toContain('Invalid Where operator');
	});

	// ── Empty WHERE guard ────────────────────────────────────────────────────────

	it('throws NodeOperationError when Where has no conditions, without touching the driver', async () => {
		const ctx = makeContext({ where: {} });

		const thrown = await node.execute.call(ctx).catch((e) => e);

		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect((thrown as NodeOperationError).message).toContain('Where conditions are required');
		expect(mockDriver.query).not.toHaveBeenCalled();
	});

	it('stores the empty-Where error in json when continueOnFail is true', async () => {
		const ctx = makeContext({ where: {}, continueOnFail: true });

		const [[item]] = await node.execute.call(ctx);

		expect(item.json).toMatchObject({
			error: expect.stringContaining('Where conditions are required'),
		});
	});

	// ── Value conversion ─────────────────────────────────────────────────────────

	it('inlines SET and WHERE values of any type as quoted text literals', async () => {
		await node.execute.call(
			makeContext({
				items: [{ json: { F: 1.5, B: false, S: "it's" } }],
				where: { conditions: [{ column: 'TS', operator: 'lessThan', value: new Date('2025-01-15T10:00:00.000Z') }] },
			}),
		);

		expect(mockDriver.query).toHaveBeenCalledWith(
			`UPDATE "MY_SCHEMA"."MY_TABLE" SET "F" = '1.5', "B" = FALSE, "S" = 'it''s' WHERE "TS" < '2025-01-15 10:00:00.000'`,
			SESSION_FORMATS,
			undefined,
			'raw',
		);
	});

	it('rejects a nested object in a SET value, naming the column, without querying', async () => {
		const thrown = await node.execute
			.call(makeContext({ items: [{ json: { META: { a: 1 } } }] }))
			.catch((e) => e);

		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect((thrown as NodeOperationError).message).toMatch(
			/^Value for column "META" is of type object, which can't be written to a column as is\./,
		);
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
			error: `Update failed (query: UPDATE "MY_SCHEMA"."MY_TABLE" SET "NAME" = ? WHERE "ID" = ?)`,
		});
	});

	it('defaults affectedRows to 0 when the response has no rowCount', async () => {
		mockDriver.query.mockResolvedValue({
			status: 'ok',
			responseData: { numResults: 1, results: [{ resultType: 'rowCount' }] },
		});

		const [result] = await node.execute.call(makeContext());

		expect(result).toEqual([{ json: { affectedRows: 0 }, pairedItem: { item: 0 } }]);
	});

	it('includes the executed SQL query in the error message', async () => {
		mockDriver.query.mockRejectedValue(new Error('connection reset'));

		const ctx = makeContext({ schema: 'S', table: 'T', continueOnFail: true });
		const [[item]] = await node.execute.call(ctx);

		expect(item.json).toEqual({
			error: `connection reset (query: UPDATE "S"."T" SET "NAME" = ? WHERE "ID" = ?)`,
		});
	});

	it('continues processing later items after an earlier one fails with continueOnFail', async () => {
		mockDriver.query
			.mockRejectedValueOnce(new Error('first fails'))
			.mockResolvedValueOnce(rowCountResult(1));

		const ctx = makeContext({
			items: [{ json: { NAME: 'a' } }, { json: { NAME: 'b' } }],
			continueOnFail: true,
		});
		const [result] = await node.execute.call(ctx);

		expect(result[0].json).toMatchObject({ error: expect.stringContaining('first fails') });
		expect(result[1].json).toEqual({ affectedRows: 1 });
	});

	it('sets pairedItem on error output when continueOnFail is true', async () => {
		mockDriver.query.mockRejectedValue(new Error('bad update'));

		const ctx = makeContext({
			items: [{ json: { NAME: 'a' } }, { json: { NAME: 'b' } }],
			continueOnFail: true,
		});
		const [result] = await node.execute.call(ctx);

		expect(result).toHaveLength(2);
		expect(result[0].pairedItem).toEqual({ item: 0 });
		expect(result[1].pairedItem).toEqual({ item: 1 });
	});

	it('throws NodeOperationError when continueOnFail is false', async () => {
		mockDriver.query.mockRejectedValue(new Error('bad update'));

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
				`UPDATE "MY_SCHEMA"."MY_TABLE" SET "NAME" = 'a' WHERE "ID" = '1'`,
				SESSION_FORMATS,
				undefined,
				'raw',
			),
	});
});
