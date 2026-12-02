import { Exasol } from '../../nodes/Exasol/Exasol.node';
import { useExasolTestFixture } from './fixtures';
import { buildLoadOptionsFunctions, createSchema, dropSchema } from './nodeTestHelper';

// The loadOptions methods fill the Schema and Table dropdowns in the node editor. The credential's
// Result Row Limit protects workflow executions from unbounded results, but must not cut off
// these lists.
describe('loadOptions (Schema / Table dropdowns)', () => {
	const TABLE_COUNT = 9;
	const tableNames = Array.from({ length: TABLE_COUNT }, (_, i) => `T${i + 1}`);

	const fixture = useExasolTestFixture({
		setupData: async (driver, schema) => {
			for (const table of tableNames) {
				await driver.execute(`CREATE TABLE ${schema}.${table} (ID INTEGER)`);
			}
			await driver.execute(`CREATE VIEW ${schema}.V1 AS SELECT ID FROM ${schema}.T1`);
		},
	});

	/** Builds a loadOptions context with Result Row Limit 2 and the test schema selected. */
	function limitedContext() {
		return buildLoadOptionsFunctions({
			container: fixture.container,
			currentParams: { schema: fixture.schema },
			credentials: { resultSetMaxRows: 2 },
		});
	}

	it('listTables lists every table despite a Result Row Limit of 2', async () => {
		const options = await new Exasol().methods.loadOptions.listTables.call(limitedContext());

		expect(options.map((option) => option.value)).toEqual(tableNames);
	});

	it('listTablesAndViews lists every table and view despite a Result Row Limit of 2', async () => {
		const options = await new Exasol().methods.loadOptions.listTablesAndViews.call(
			limitedContext(),
		);

		expect(options.map((option) => option.value)).toEqual([...tableNames, 'V1']);
	});

	it('listSchemas lists more schemas than the Result Row Limit of 2', async () => {
		// A fresh database may contain no schema besides the test schema, so two more are created.
		const extraSchemas = [
			await createSchema(fixture.connection),
			await createSchema(fixture.connection),
		];
		try {
			const options = await new Exasol().methods.loadOptions.listSchemas.call(limitedContext());

			expect(options.map((option) => option.value)).toEqual(
				expect.arrayContaining([fixture.schema, ...extraSchemas]),
			);
		} finally {
			for (const schema of extraSchemas) await dropSchema(fixture.connection, schema);
		}
	});
});
