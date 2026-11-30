import type { ICredentialsDecrypted } from 'n8n-workflow';

import { ExasolDriver } from '@exasol/exasol-driver-ts';
import { Exasol } from '../../nodes/Exasol/Exasol.node';

jest.mock('@exasol/exasol-driver-ts');

const MockedExasolDriver = jest.mocked(ExasolDriver);

type MockDriver = {
	connect: jest.Mock;
	query: jest.Mock;
	close: jest.Mock;
};

describe('testExasolCredentials()', () => {
	let node: Exasol;
	let mockDriver: MockDriver;

	const credential = {
		id: '1',
		name: 'test',
		type: 'exasolApi',
		data: { host: 'db.example.com', port: 8563, user: 'admin', password: 'secret', schema: 'myschema' },
	} as ICredentialsDecrypted;

	beforeEach(() => {
		node = new Exasol();
		mockDriver = {
			connect: jest.fn().mockResolvedValue(undefined),
			query: jest.fn(),
			close: jest.fn().mockResolvedValue(undefined),
		};
		MockedExasolDriver.mockImplementation(() => mockDriver as unknown as ExasolDriver);
	});

	afterEach(() => {
		jest.clearAllMocks();
	});

	// n8n looks up this function at node.methods.credentialTest[testedBy] at runtime (see
	// Exasol.node.ts), so tests call it through that same path rather than as a top-level method.
	const testExasolCredentials = () => node.methods.credentialTest.testExasolCredentials;

	it('returns OK when connection and query succeed', async () => {
		mockDriver.query.mockResolvedValue({ getRows: () => [] });

		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const result = await testExasolCredentials().call({} as any, credential);

		expect(result).toEqual({ status: 'OK', message: 'Connection successful' });
	});

	it('returns Error when connect() rejects', async () => {
		mockDriver.connect.mockRejectedValue(new Error('Connection refused'));

		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const result = await testExasolCredentials().call({} as any, credential);

		expect(result).toEqual({ status: 'Error', message: 'Connection refused' });
	});

	it('returns Error when query() rejects', async () => {
		mockDriver.query.mockRejectedValue(new Error('Auth failed'));

		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const result = await testExasolCredentials().call({} as any, credential);

		expect(result).toEqual({ status: 'Error', message: 'Auth failed' });
	});

	it('always calls close(), even when connect() fails', async () => {
		mockDriver.connect.mockRejectedValue(new Error('fail'));

		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		await testExasolCredentials().call({} as any, credential);

		expect(mockDriver.close).toHaveBeenCalledTimes(1);
	});

	it('does not throw when close() itself rejects', async () => {
		mockDriver.connect.mockRejectedValue(new Error('connect failed'));
		mockDriver.close.mockRejectedValue(new Error('close failed'));

		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		await expect(testExasolCredentials().call({} as any, credential)).resolves.toMatchObject({
			status: 'Error',
			message: 'connect failed',
		});
	});

	it('converts empty schema string to undefined when building the driver', async () => {
		const credNoSchema = {
			...credential,
			data: { ...credential.data, schema: '' },
		} as ICredentialsDecrypted;
		mockDriver.query.mockResolvedValue({ getRows: () => [] });

		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		await testExasolCredentials().call({} as any, credNoSchema);

		expect(MockedExasolDriver).toHaveBeenCalledWith(
			expect.any(Function),
			expect.objectContaining({ schema: undefined }),
			expect.any(Object),
		);
	});

	it('converts a resultSetMaxRows of 0 to undefined (no limit) when building the driver', async () => {
		const credNoLimit = {
			...credential,
			data: { ...credential.data, resultSetMaxRows: 0 },
		} as ICredentialsDecrypted;
		mockDriver.query.mockResolvedValue({ getRows: () => [] });

		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		await testExasolCredentials().call({} as any, credNoLimit);

		expect(MockedExasolDriver).toHaveBeenCalledWith(
			expect.any(Function),
			expect.objectContaining({ resultSetMaxRows: undefined }),
			expect.any(Object),
		);
	});

	it('passes a positive resultSetMaxRows through to the driver unchanged', async () => {
		const credWithLimit = {
			...credential,
			data: { ...credential.data, resultSetMaxRows: 5000 },
		} as ICredentialsDecrypted;
		mockDriver.query.mockResolvedValue({ getRows: () => [] });

		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		await testExasolCredentials().call({} as any, credWithLimit);

		expect(MockedExasolDriver).toHaveBeenCalledWith(
			expect.any(Function),
			expect.objectContaining({ resultSetMaxRows: 5000 }),
			expect.any(Object),
		);
	});
});
