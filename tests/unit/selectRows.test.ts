import type { IExecuteFunctions, INodeExecutionData } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';

// Must be imported before Exasol.node below: this module calls jest.mock('@exasol/exasol-driver-ts'),
// which only replaces the driver for modules required afterwards in this file's require order.
import { setupMockDriver, type MockDriver } from './testHelpers/mockDriver';
import { itValidatesSchemaAndTable } from './testHelpers/schemaTableValidation';
import { Exasol } from '../../nodes/Exasol/Exasol.node';
import { SESSION_FORMATS } from '../../nodes/Exasol/operations/shared/statementRunner';

// Builds the SQLResponse<SQLQueriesResponse> shape returned by driver.query(..., 'raw') for a
// SELECT result. The Exasol wire format is column-major:
// data[colIdx][rowIdx]. This helper converts the friendlier row-major input so tests stay
// readable.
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

describe('Select Rows operation', () => {
	let node: Exasol;
	let mockDriver: MockDriver;

	beforeEach(() => {
		node = new Exasol();
		({ mockDriver } = setupMockDriver());
		mockDriver.query.mockResolvedValue(selectResult([]));
	});

	afterEach(() => {
		jest.clearAllMocks();
	});

	/**
	 * Builds a minimal IExecuteFunctions context wired to the "Select Rows" parameter shape.
	 * getNodeParameter dispatches by name, mirroring the fixedCollection shapes n8n produces
	 * for "where" ({ conditions: [...] }) and "sort" ({ rules: [...] }).
	 */
	function makeContext(
		opts: {
			items?: INodeExecutionData[];
			schema?: string;
			table?: string;
			returnAll?: boolean;
			// unknown, not number: some tests simulate an n8n expression resolving to a
			// non-numeric value, which getNodeParameter would return as-is at runtime.
			limit?: unknown;
			combineConditions?: unknown;
			where?: { conditions?: Array<{ column: string; operator: string; value?: unknown }> };
			sort?: { rules?: Array<{ column: string; direction: unknown }> };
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
			getInputData: jest.fn().mockReturnValue(opts.items ?? [{ json: {} }]),
			getNodeParameter: jest
				.fn()
				.mockImplementation((name: string, _itemIndex?: number, fallback?: unknown) => {
					if (name === 'operation') return 'selectRows';
					if (name === 'schema') return opts.schema ?? 'MY_SCHEMA';
					if (name === 'table') return opts.table ?? 'MY_TABLE';
					if (name === 'returnAll') return opts.returnAll ?? fallback ?? true;
					if (name === 'limit') return opts.limit ?? fallback ?? 50;
					if (name === 'combineConditions') return opts.combineConditions ?? fallback ?? 'AND';
					if (name === 'where') return opts.where ?? fallback ?? {};
					if (name === 'sort') return opts.sort ?? fallback ?? {};
					throw new Error(`Unexpected parameter name in mock: ${name}`);
				}),
			continueOnFail: jest.fn().mockReturnValue(opts.continueOnFail ?? false),
			getNode: jest.fn().mockReturnValue({ name: 'Exasol', type: 'exasol' }),
			addExecutionHints: jest.fn(),
		} as unknown as IExecuteFunctions;
	}

	// ── Basic SELECT ──────────────────────────────────────────────────────────────

	it('builds SELECT * FROM "schema"."table" when there are no WHERE conditions', async () => {
		mockDriver.query.mockResolvedValue(selectResult([{ ID: 1 }]));

		const [result] = await node.execute.call(makeContext());

		expect(mockDriver.query).toHaveBeenCalledWith(
			'SELECT * FROM "MY_SCHEMA"."MY_TABLE"',
			SESSION_FORMATS,
			undefined,
			'raw',
		);
		expect(mockDriver.prepare).not.toHaveBeenCalled();
		expect(result[0].json).toEqual({ ID: 1 });
	});

	it('maps result rows to INodeExecutionData with pairedItem set to the input item index', async () => {
		mockDriver.query.mockResolvedValue(selectResult([{ ID: 1 }, { ID: 2 }]));

		const [result] = await node.execute.call(makeContext());

		expect(result).toHaveLength(2);
		expect(result[0].pairedItem).toEqual({ item: 0 });
		expect(result[1].pairedItem).toEqual({ item: 0 });
	});

	it('returns an empty array when the query yields no rows', async () => {
		mockDriver.query.mockResolvedValue(selectResult([]));

		const [result] = await node.execute.call(makeContext());

		expect(result).toHaveLength(0);
	});

	it('converts a null cell to null rather than undefined', async () => {
		mockDriver.query.mockResolvedValue(selectResult([{ ID: 1, NOTES: null }]));

		const [[item]] = await node.execute.call(makeContext());

		expect(item.json).toEqual({ ID: 1, NOTES: null });
	});

	it('returns no rows when the response has no results (defensive)', async () => {
		mockDriver.query.mockResolvedValue({
			status: 'ok',
			responseData: { numResults: 0, results: [] },
		});

		const [result] = await node.execute.call(makeContext());

		expect(result).toEqual([]);
	});

	it('returns no rows when the response has no responseData at all (defensive)', async () => {
		mockDriver.query.mockResolvedValue({ status: 'ok' });

		const [result] = await node.execute.call(makeContext());

		expect(result).toEqual([]);
	});

	it('runs one query per input item and concatenates the rows', async () => {
		mockDriver.query
			.mockResolvedValueOnce(selectResult([{ ID: 1 }]))
			.mockResolvedValueOnce(selectResult([{ ID: 2 }]));

		const ctx = makeContext({ items: [{ json: {} }, { json: {} }] });
		const [result] = await node.execute.call(ctx);

		expect(mockDriver.query).toHaveBeenCalledTimes(2);
		expect(result[0].json).toEqual({ ID: 1 });
		expect(result[0].pairedItem).toEqual({ item: 0 });
		expect(result[1].json).toEqual({ ID: 2 });
		expect(result[1].pairedItem).toEqual({ item: 1 });
	});

	// ── Return All / Limit ──────────────────────────────────────────────────────

	it('appends LIMIT when Return All is false', async () => {
		await node.execute.call(makeContext({ returnAll: false, limit: 10 }));

		expect(mockDriver.query).toHaveBeenCalledWith(
			'SELECT * FROM "MY_SCHEMA"."MY_TABLE" LIMIT 10',
			SESSION_FORMATS,
			undefined,
			'raw',
		);
	});

	it('omits LIMIT when Return All is true, regardless of the Limit field', async () => {
		await node.execute.call(makeContext({ returnAll: true, limit: 10 }));

		expect(mockDriver.query).toHaveBeenCalledWith(
			'SELECT * FROM "MY_SCHEMA"."MY_TABLE"',
			SESSION_FORMATS,
			undefined,
			'raw',
		);
	});

	// A getNodeParameter(..., 'as number') cast has no effect at runtime — an n8n expression
	// can make Limit resolve to any value. It must be validated, not just cast, before being
	// concatenated into the query text.
	it('throws NodeOperationError instead of interpolating a non-numeric Limit into the query', async () => {
		const ctx = makeContext({ returnAll: false, limit: '10; DROP SCHEMA X CASCADE; --' });

		const thrown = await node.execute.call(ctx).catch((e) => e);

		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect((thrown as NodeOperationError).message).toContain('Limit must be a positive integer');
		expect(mockDriver.query).not.toHaveBeenCalled();
	});

	it.each([0, -1, 1.5])('rejects a Limit of %p as not a positive integer', async (limit) => {
		const ctx = makeContext({ returnAll: false, limit });

		const thrown = await node.execute.call(ctx).catch((e) => e);

		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect((thrown as NodeOperationError).message).toContain('Limit must be a positive integer');
	});

	// Expressions over upstream JSON/webhook data commonly produce stringified numbers (e.g.
	// "10" instead of 10) — these should be coerced and accepted, not rejected outright.
	it('accepts a numeric-string Limit produced by an expression', async () => {
		await node.execute.call(makeContext({ returnAll: false, limit: '10' }));

		expect(mockDriver.query).toHaveBeenCalledWith(
			'SELECT * FROM "MY_SCHEMA"."MY_TABLE" LIMIT 10',
			SESSION_FORMATS,
			undefined,
			'raw',
		);
	});

	it.each(['0', '-1', '1.5'])(
		'rejects a numeric-string Limit of %p as not a positive integer',
		async (limit) => {
			const ctx = makeContext({ returnAll: false, limit });

			const thrown = await node.execute.call(ctx).catch((e) => e);

			expect(thrown).toBeInstanceOf(NodeOperationError);
			expect((thrown as NodeOperationError).message).toContain(
				'Limit must be a positive integer',
			);
		},
	);

	// ── WHERE conditions ─────────────────────────────────────────────────────────

	// Values are inlined as quoted text literals, which Exasol converts to the column's type.
	it('builds a WHERE clause with its values inlined as quoted text literals', async () => {
		const ctx = makeContext({
			where: { conditions: [{ column: 'ID', operator: 'equals', value: 42 }] },
		});
		await node.execute.call(ctx);

		expect(mockDriver.query).toHaveBeenCalledWith(
			`SELECT * FROM "MY_SCHEMA"."MY_TABLE" WHERE "ID" = '42'`,
			SESSION_FORMATS,
			undefined,
			'raw',
		);
		expect(mockDriver.prepare).not.toHaveBeenCalled();
	});

	it('combines multiple WHERE conditions with the selected combinator', async () => {
		const ctx = makeContext({
			combineConditions: 'OR',
			where: {
				conditions: [
					{ column: 'A', operator: 'equals', value: 1 },
					{ column: 'B', operator: 'like', value: '%x%' },
				],
			},
		});
		await node.execute.call(ctx);

		expect(mockDriver.query).toHaveBeenCalledWith(
			`SELECT * FROM "MY_SCHEMA"."MY_TABLE" WHERE "A" = '1' OR "B" LIKE '%x%'`,
			SESSION_FORMATS,
			undefined,
			'raw',
		);
	});

	it('renders IS NULL / IS NOT NULL without a value', async () => {
		mockDriver.query.mockResolvedValue(selectResult([]));

		const ctx = makeContext({
			where: { conditions: [{ column: 'NAME', operator: 'isNull' }] },
		});
		await node.execute.call(ctx);

		expect(mockDriver.query).toHaveBeenCalledWith(
			'SELECT * FROM "MY_SCHEMA"."MY_TABLE" WHERE "NAME" IS NULL',
			SESSION_FORMATS,
			undefined,
			'raw',
		);
		expect(mockDriver.prepare).not.toHaveBeenCalled();
	});

	// combineConditions is joined straight into the WHERE clause text — like Limit, an
	// n8n-expression-driven value bypassing its 'AND' | 'OR' type must be rejected, not used.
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

	it('combines IS NULL with a condition that takes a value', async () => {
		const ctx = makeContext({
			where: {
				conditions: [
					{ column: 'NAME', operator: 'isNull' },
					{ column: 'ID', operator: 'equals', value: 1 },
				],
			},
		});
		await node.execute.call(ctx);

		expect(mockDriver.query).toHaveBeenCalledWith(
			`SELECT * FROM "MY_SCHEMA"."MY_TABLE" WHERE "NAME" IS NULL AND "ID" = '1'`,
			SESSION_FORMATS,
			undefined,
			'raw',
		);
	});

	// ── Sort ────────────────────────────────────────────────────────────────────

	it('appends ORDER BY for a single sort rule', async () => {
		await node.execute.call(
			makeContext({ sort: { rules: [{ column: 'NAME', direction: 'DESC' }] } }),
		);

		expect(mockDriver.query).toHaveBeenCalledWith(
			'SELECT * FROM "MY_SCHEMA"."MY_TABLE" ORDER BY "NAME" DESC',
			SESSION_FORMATS,
			undefined,
			'raw',
		);
	});

	it('appends ORDER BY with multiple rules in priority order', async () => {
		await node.execute.call(
			makeContext({
				sort: {
					rules: [
						{ column: 'A', direction: 'ASC' },
						{ column: 'B', direction: 'DESC' },
					],
				},
			}),
		);

		expect(mockDriver.query).toHaveBeenCalledWith(
			'SELECT * FROM "MY_SCHEMA"."MY_TABLE" ORDER BY "A" ASC, "B" DESC',
			SESSION_FORMATS,
			undefined,
			'raw',
		);
	});

	// Sort direction is a raw SQL keyword, not an identifier or a bindable value — an n8n
	// expression resolving to something other than 'ASC'/'DESC' must be rejected, not
	// concatenated into the ORDER BY clause as-is.
	it('throws NodeOperationError instead of interpolating an invalid Sort direction', async () => {
		const ctx = makeContext({
			sort: { rules: [{ column: 'NAME', direction: '"NAME"; DROP SCHEMA X CASCADE; --' }] },
		});

		const thrown = await node.execute.call(ctx).catch((e) => e);

		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect((thrown as NodeOperationError).message).toContain('Invalid Sort direction');
		expect(mockDriver.query).not.toHaveBeenCalled();
	});

	// Sort "Column" is required in the UI, which only stops an empty default from being saved —
	// an n8n expression can still resolve it to '' at runtime and must be rejected before it
	// reaches quoteIdentifier() unchecked.
	it('throws NodeOperationError instead of interpolating an empty Sort column', async () => {
		const ctx = makeContext({
			sort: { rules: [{ column: '', direction: 'ASC' }] },
		});

		const thrown = await node.execute.call(ctx).catch((e) => e);

		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect((thrown as NodeOperationError).message).toContain('Sort column must not be empty');
		expect(mockDriver.query).not.toHaveBeenCalled();
	});

	it('combines WHERE, ORDER BY, and LIMIT in the correct clause order', async () => {
		await node.execute.call(
			makeContext({
				where: { conditions: [{ column: 'ID', operator: 'greaterThan', value: 0 }] },
				sort: { rules: [{ column: 'ID', direction: 'ASC' }] },
				returnAll: false,
				limit: 5,
			}),
		);

		expect(mockDriver.query).toHaveBeenCalledWith(
			`SELECT * FROM "MY_SCHEMA"."MY_TABLE" WHERE "ID" > '0' ORDER BY "ID" ASC LIMIT 5`,
			SESSION_FORMATS,
			undefined,
			'raw',
		);
	});

	// ── Statement lifecycle ─────────────────────────────────────────────────────

	it('never prepares a statement', async () => {
		await node.execute.call(makeContext());

		expect(mockDriver.prepare).not.toHaveBeenCalled();
	});

	// ── Error handling ───────────────────────────────────────────────

	it('throws NodeOperationError when the driver reports status: error', async () => {
		mockDriver.query.mockResolvedValue({
			status: 'error',
			exception: { sqlCode: 'E-1', text: 'table not found' },
		});

		await expect(node.execute.call(makeContext())).rejects.toBeInstanceOf(NodeOperationError);
	});

	it('uses a fallback message when the error response has no exception details', async () => {
		mockDriver.query.mockResolvedValue({ status: 'error', exception: undefined });

		const ctx = makeContext({ continueOnFail: true });
		const [[item]] = await node.execute.call(ctx);

		expect(item.json).toEqual({
			error: 'Select query failed (query: SELECT * FROM "MY_SCHEMA"."MY_TABLE")',
		});
	});

	it('stores the error in json when continueOnFail is true', async () => {
		mockDriver.query.mockRejectedValue(new Error('bad query'));

		const ctx = makeContext({ continueOnFail: true });
		const [[item]] = await node.execute.call(ctx);

		expect(item.json).toEqual({
			error: 'bad query (query: SELECT * FROM "MY_SCHEMA"."MY_TABLE")',
		});
	});

	// The query text is only known once buildSelectQuery() has run, so it must be appended by an
	// inner try/catch around runSelect() specifically — not the outer per-item catch, which also
	// handles validation errors (e.g. empty Schema) that occur before any query exists.
	it('includes the executed SQL query in the error message', async () => {
		mockDriver.query.mockRejectedValue(new Error('connection reset'));

		const ctx = makeContext({ schema: 'S', table: 'T', continueOnFail: true });
		const [[item]] = await node.execute.call(ctx);

		expect(item.json).toEqual({
			error: 'connection reset (query: SELECT * FROM "S"."T")',
		});
	});

	it('leaves the Where values out of the query in the error message', async () => {
		mockDriver.query.mockRejectedValue(new Error('connection reset'));

		const ctx = makeContext({
			schema: 'S',
			table: 'T',
			where: { conditions: [{ column: 'EMAIL', operator: 'equals', value: 'a@b.c' }] },
			continueOnFail: true,
		});
		const [[item]] = await node.execute.call(ctx);

		expect(item.json).toEqual({
			error: 'connection reset (query: SELECT * FROM "S"."T" WHERE "EMAIL" = ?)',
		});
	});

	it('sets pairedItem on error output when continueOnFail is true', async () => {
		mockDriver.query.mockRejectedValue(new Error('bad query'));

		const ctx = makeContext({ items: [{ json: {} }, { json: {} }], continueOnFail: true });
		const [result] = await node.execute.call(ctx);

		expect(result).toHaveLength(2);
		expect(result[0].pairedItem).toEqual({ item: 0 });
		expect(result[1].pairedItem).toEqual({ item: 1 });
	});

	it('throws NodeOperationError when continueOnFail is false', async () => {
		mockDriver.query.mockRejectedValue(new Error('bad query'));

		await expect(node.execute.call(makeContext({ continueOnFail: false }))).rejects.toBeInstanceOf(
			NodeOperationError,
		);
	});

	// ── Validation ───────────────────────────────────────────────────────────────

	itValidatesSchemaAndTable({
		execute: (ctx) => node.execute.call(ctx),
		makeContext,
		assertNotExecuted: () => {
			expect(mockDriver.query).not.toHaveBeenCalled();
			expect(mockDriver.prepare).not.toHaveBeenCalled();
		},
		// A leading/trailing-whitespace Schema or Table must not be quoted verbatim as a SQL
		// identifier — Exasol would treat " MY_SCHEMA" as a literal name containing a space, which
		// never matches the real schema and fails with a confusing not-found error instead of the
		// clear validation message this trims down to.
		assertTrimmedSqlExecuted: () =>
			expect(mockDriver.query).toHaveBeenCalledWith(
				'SELECT * FROM "MY_SCHEMA"."MY_TABLE"',
				SESSION_FORMATS,
				undefined,
				'raw',
			),
	});

	it('throws NodeOperationError for a whitespace-only Schema', async () => {
		const ctx = makeContext({ schema: '   ' });

		const thrown = await node.execute.call(ctx).catch((e) => e);

		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect((thrown as NodeOperationError).message).toContain('Schema must not be empty');
	});

	it('continues processing later items after an earlier one fails with continueOnFail', async () => {
		mockDriver.query
			.mockRejectedValueOnce(new Error('first fails'))
			.mockResolvedValueOnce(selectResult([{ ID: 2 }]));

		const ctx = makeContext({
			items: [{ json: {} }, { json: {} }],
			continueOnFail: true,
		});
		const [result] = await node.execute.call(ctx);

		expect(result[0].json).toEqual({
			error: 'first fails (query: SELECT * FROM "MY_SCHEMA"."MY_TABLE")',
		});
		expect(result[1].json).toEqual({ ID: 2 });
	});
});
