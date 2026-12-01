import { NodeOperationError } from 'n8n-workflow';

import { Exasol } from '../../nodes/Exasol/Exasol.node';
import { useExasolTestFixture } from './fixtures';
import { readItemsWithAltitude, setupItemsWithAltitude } from './itemsFixture';
import { buildExecuteFunctions } from './nodeTestHelper';

describe('Update operation', () => {
	const fixture = useExasolTestFixture({ setupData: setupItemsWithAltitude });

	const rowsInItems = () => readItemsWithAltitude(fixture);

	it('updates a single matching row via Auto-Map Input Data and leaves others unchanged', async () => {
		const ctx = buildExecuteFunctions({
			container: fixture.container,
			operation: 'update',
			params: {
				schema: fixture.schema,
				table: 'ITEMS',
				where: { conditions: [{ column: 'ID', operator: 'equals', value: 1 }] },
			},
			items: [{ json: { NAME: 'Val Thorens (updated)' } }],
		});
		const [result] = await new Exasol().execute.call(ctx);

		expect(result).toEqual([{ json: { affectedRows: 1 }, pairedItem: { item: 0 } }]);
		expect(await rowsInItems()).toEqual([
			{ ID: 1, NAME: 'Val Thorens (updated)', ALTITUDE: 2300 },
			{ ID: 2, NAME: 'Courchevel', ALTITUDE: 1850 },
			{ ID: 3, NAME: 'Kitzbuhel', ALTITUDE: 762 },
		]);
	});

	it('updates every row matching a broader WHERE condition', async () => {
		const ctx = buildExecuteFunctions({
			container: fixture.container,
			operation: 'update',
			params: {
				schema: fixture.schema,
				table: 'ITEMS',
				dataMode: 'defineBelow',
				columns: { mappings: [{ column: 'ALTITUDE', value: 0 }] },
				where: { conditions: [{ column: 'ALTITUDE', operator: 'greaterThan', value: 1000 }] },
			},
			items: [{ json: {} }],
		});
		const [result] = await new Exasol().execute.call(ctx);

		expect(result).toEqual([{ json: { affectedRows: 2 }, pairedItem: { item: 0 } }]);
		expect(await rowsInItems()).toEqual([
			{ ID: 1, NAME: 'Val Thorens', ALTITUDE: 0 },
			{ ID: 2, NAME: 'Courchevel', ALTITUDE: 0 },
			{ ID: 3, NAME: 'Kitzbuhel', ALTITUDE: 762 },
		]);
	});

	it('updates rows using Map Each Column Below (defineBelow)', async () => {
		const ctx = buildExecuteFunctions({
			container: fixture.container,
			operation: 'update',
			params: {
				schema: fixture.schema,
				table: 'ITEMS',
				dataMode: 'defineBelow',
				columns: { mappings: [{ column: 'NAME', value: 'Kitzbuhel (updated)' }] },
				where: { conditions: [{ column: 'ID', operator: 'equals', value: 3 }] },
			},
			items: [{ json: {} }],
		});
		const [result] = await new Exasol().execute.call(ctx);

		expect(result).toEqual([{ json: { affectedRows: 1 }, pairedItem: { item: 0 } }]);
		expect(await rowsInItems()).toContainEqual({
			ID: 3,
			NAME: 'Kitzbuhel (updated)',
			ALTITUDE: 762,
		});
	});

	it('affects zero rows and reports affectedRows: 0 when WHERE matches nothing', async () => {
		const ctx = buildExecuteFunctions({
			container: fixture.container,
			operation: 'update',
			params: {
				schema: fixture.schema,
				table: 'ITEMS',
				where: { conditions: [{ column: 'ID', operator: 'equals', value: 999 }] },
			},
			items: [{ json: { NAME: 'nobody' } }],
		});
		const [result] = await new Exasol().execute.call(ctx);

		expect(result).toEqual([{ json: { affectedRows: 0 }, pairedItem: { item: 0 } }]);
		expect(await rowsInItems()).toEqual([
			{ ID: 1, NAME: 'Val Thorens', ALTITUDE: 2300 },
			{ ID: 2, NAME: 'Courchevel', ALTITUDE: 1850 },
			{ ID: 3, NAME: 'Kitzbuhel', ALTITUDE: 762 },
		]);
	});

	it('throws NodeOperationError when Where has no conditions, and writes nothing', async () => {
		const ctx = buildExecuteFunctions({
			container: fixture.container,
			operation: 'update',
			params: { schema: fixture.schema, table: 'ITEMS' },
			items: [{ json: { NAME: 'should not land' } }],
		});

		const thrown = await new Exasol().execute.call(ctx).catch((e) => e);

		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect((thrown as NodeOperationError).message).toContain('Where conditions are required');
		expect(await rowsInItems()).toEqual([
			{ ID: 1, NAME: 'Val Thorens', ALTITUDE: 2300 },
			{ ID: 2, NAME: 'Courchevel', ALTITUDE: 1850 },
			{ ID: 3, NAME: 'Kitzbuhel', ALTITUDE: 762 },
		]);
	});

	it('throws NodeOperationError for an unknown table', async () => {
		const ctx = buildExecuteFunctions({
			container: fixture.container,
			operation: 'update',
			params: {
				schema: fixture.schema,
				table: 'NO_SUCH_TABLE',
				where: { conditions: [{ column: 'ID', operator: 'equals', value: 1 }] },
			},
			items: [{ json: { NAME: 'x' } }],
		});

		const thrown = await new Exasol().execute.call(ctx).catch((e) => e);

		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect((thrown as NodeOperationError).message).toContain(
			`(query: UPDATE "${fixture.schema}"."NO_SUCH_TABLE"`,
		);
	});

	it('updates the rows where the column is NULL when equals has an empty value', async () => {
		await fixture.connection.execute(`UPDATE ${fixture.schema}.ITEMS SET NAME = '' WHERE ID = 2`);
		const ctx = buildExecuteFunctions({
			container: fixture.container,
			operation: 'update',
			params: {
				schema: fixture.schema,
				table: 'ITEMS',
				dataMode: 'defineBelow',
				columns: { mappings: [{ column: 'ALTITUDE', value: 0 }] },
				where: { conditions: [{ column: 'NAME', operator: 'equals', value: '' }] },
			},
			items: [{ json: {} }],
		});
		const [result] = await new Exasol().execute.call(ctx);

		expect(result).toEqual([{ json: { affectedRows: 1 }, pairedItem: { item: 0 } }]);
		expect(await rowsInItems()).toEqual([
			{ ID: 1, NAME: 'Val Thorens', ALTITUDE: 2300 },
			{ ID: 2, NAME: null, ALTITUDE: 0 },
			{ ID: 3, NAME: 'Kitzbuhel', ALTITUDE: 762 },
		]);
	});

	// Documented in the user guide's warning: not equals with an empty value becomes IS NOT NULL.
	it('updates every row with a value when not equals has an empty value', async () => {
		await fixture.connection.execute(`UPDATE ${fixture.schema}.ITEMS SET NAME = '' WHERE ID = 2`);
		const ctx = buildExecuteFunctions({
			container: fixture.container,
			operation: 'update',
			params: {
				schema: fixture.schema,
				table: 'ITEMS',
				dataMode: 'defineBelow',
				columns: { mappings: [{ column: 'ALTITUDE', value: 0 }] },
				where: { conditions: [{ column: 'NAME', operator: 'notEquals', value: '' }] },
			},
			items: [{ json: {} }],
		});
		const [result] = await new Exasol().execute.call(ctx);

		expect(result).toEqual([{ json: { affectedRows: 2 }, pairedItem: { item: 0 } }]);
		expect(await rowsInItems()).toEqual([
			{ ID: 1, NAME: 'Val Thorens', ALTITUDE: 0 },
			{ ID: 2, NAME: null, ALTITUDE: 1850 },
			{ ID: 3, NAME: 'Kitzbuhel', ALTITUDE: 0 },
		]);
	});
});
