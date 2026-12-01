import type {
	ICredentialsDecrypted,
	ICredentialTestFunctions,
	IExecuteFunctions,
	ILoadOptionsFunctions,
	Logger,
} from 'n8n-workflow';

import { ExasolDriver } from '@exasol/exasol-driver-ts';
import type { Config, ILogger, WebsocketFactory } from '@exasol/exasol-driver-ts';
import WebSocket from 'ws';

import { Exasol } from '../../nodes/Exasol/Exasol.node';

jest.mock('@exasol/exasol-driver-ts');
jest.mock('ws');

const MockedExasolDriver = jest.mocked(ExasolDriver);
const MockedWebSocket = jest.mocked(WebSocket);

/**
 * Covers how the node turns an ExasolApi credential into the driver's constructor arguments:
 * the WebSocket factory, the driver config (certificate validation, connect timeout) and the
 * logger. The credential test is used as entry point because it is the shortest path to
 * buildDriver(); the last block checks that execute() and loadOptions pass n8n's logger too.
 */
describe('driver configuration', () => {
	const baseCredential = {
		host: 'db.example.com',
		port: 8563,
		user: 'admin',
		password: 'secret',
		schema: '',
		resultSetMaxRows: 1000,
	};

	let node: Exasol;
	let logger: { warn: jest.Mock; error: jest.Mock };
	const savedEnv = process.env.NODE_TLS_REJECT_UNAUTHORIZED;

	beforeEach(() => {
		node = new Exasol();
		logger = { warn: jest.fn(), error: jest.fn() };
		delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
		MockedExasolDriver.mockImplementation(
			() =>
				({
					connect: jest.fn().mockResolvedValue(undefined),
					query: jest.fn().mockResolvedValue({ getRows: () => [] }),
					close: jest.fn().mockResolvedValue(undefined),
				}) as unknown as ExasolDriver,
		);
	});

	afterEach(() => {
		jest.clearAllMocks();
		if (savedEnv === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
		else process.env.NODE_TLS_REJECT_UNAUTHORIZED = savedEnv;
	});

	/**
	 * Runs the credential test for the given credential fields and returns the arguments the node
	 * passed to the ExasolDriver constructor.
	 */
	async function buildWith(
		data: Record<string, unknown>,
		context: Partial<ICredentialTestFunctions> = { logger: logger as unknown as Logger },
	): Promise<{ factory: WebsocketFactory; config: Partial<Config>; driverLogger: ILogger }> {
		await node.methods.credentialTest.testExasolCredentials.call(
			context as ICredentialTestFunctions,
			{ id: '1', name: 'test', type: 'exasolApi', data } as ICredentialsDecrypted,
		);
		const [factory, config, driverLogger] = MockedExasolDriver.mock.calls[0];
		return { factory, config, driverLogger: driverLogger as ILogger };
	}

	describe('WebSocket factory', () => {
		it.each([true, false])('forwards rejectUnauthorized=%s to ws', async (rejectUnauthorized) => {
			const { factory } = await buildWith(baseCredential);

			factory('wss://db.example.com:8563', { rejectUnauthorized });

			expect(MockedWebSocket).toHaveBeenCalledWith('wss://db.example.com:8563', {
				rejectUnauthorized,
			});
		});

		it('validates the certificate when the driver passes no options', async () => {
			const { factory } = await buildWith(baseCredential);

			factory('wss://db.example.com:8563');

			expect(MockedWebSocket).toHaveBeenCalledWith('wss://db.example.com:8563', {
				rejectUnauthorized: true,
			});
		});

		// The driver warns about factories whose length is below 2, assuming they ignore options.
		it('declares the options parameter', async () => {
			const { factory } = await buildWith(baseCredential);

			expect(factory.length).toBe(2);
		});
	});

	describe('connection string', () => {
		it('passes the host field to the driver unchanged, with the port as default', async () => {
			const { config } = await buildWith({
				...baseCredential,
				host: '10.0.0.10..12/AABB:8564,exasol4',
				port: 8563,
			});

			expect(config).toMatchObject({ host: '10.0.0.10..12/AABB:8564,exasol4', port: 8563 });
		});
	});

	describe('validateServerCertificate', () => {
		it.each([
			['missing (credential saved before the option existed)', undefined, true],
			['true', true, true],
			['false', false, false],
		])('maps %s to %s', async (_label, value, expected) => {
			const { config } = await buildWith({
				...baseCredential,
				validateServerCertificate: value,
			});

			expect(config.validateServerCertificate).toBe(expected);
		});

		it('turns validation off when NODE_TLS_REJECT_UNAUTHORIZED=0, even if the option is on', async () => {
			process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

			const { config } = await buildWith({ ...baseCredential, validateServerCertificate: true });

			expect(config.validateServerCertificate).toBe(false);
		});

		it('keeps validation on for other NODE_TLS_REJECT_UNAUTHORIZED values', async () => {
			process.env.NODE_TLS_REJECT_UNAUTHORIZED = '1';

			const { config } = await buildWith(baseCredential);

			expect(config.validateServerCertificate).toBe(true);
		});
	});

	describe('connectTimeout', () => {
		it.each([
			['missing (credential saved before the option existed)', undefined, undefined],
			['0 (disabled)', 0, 0],
			['20 seconds', 20, 20_000],
			['a fraction of a second', 0.5, 500],
		])('maps %s to %s ms', async (_label, value, expected) => {
			const { config } = await buildWith({ ...baseCredential, connectTimeout: value });

			expect(config.connectTimeout).toBe(expected);
		});
	});

	describe('logger', () => {
		it('forwards driver warnings to the n8n logger as one message', async () => {
			const { driverLogger } = await buildWith(baseCredential);

			driverLogger.warn('Certificate validation is disabled for', 'db.example.com');

			expect(logger.warn).toHaveBeenCalledWith(
				'Certificate validation is disabled for db.example.com',
			);
		});

		// The driver logs errors it recovers from (e.g. an unreachable host before failing over),
		// so they must not show up as errors in the n8n log.
		it('forwards driver errors as warnings, using the message of Error arguments', async () => {
			const { driverLogger } = await buildWith(baseCredential);

			driverLogger.error('Socket error:', new Error('ECONNRESET'));

			expect(logger.warn).toHaveBeenCalledWith('Socket error: ECONNRESET');
			expect(logger.error).not.toHaveBeenCalled();
		});

		it('uses the message of error-like objects such as the ws ErrorEvent', async () => {
			const { driverLogger } = await buildWith(baseCredential);

			driverLogger.error('WebSocket error:', { type: 'error', message: 'read ECONNRESET' });

			expect(logger.warn).toHaveBeenCalledWith('WebSocket error: read ECONNRESET');
		});

		// Node reports a refused connection as an ErrorEvent with an empty message, wrapping an
		// AggregateError that also has an empty message but carries the code.
		it('falls back to the code of a wrapped error when the message is empty', async () => {
			const { driverLogger } = await buildWith(baseCredential);
			const cause = Object.assign(new AggregateError([], ''), { code: 'ECONNREFUSED' });

			driverLogger.error('WebSocket error:', { type: 'error', message: '', error: cause });
			driverLogger.error(new TypeError(''));

			expect(logger.warn).toHaveBeenNthCalledWith(1, 'WebSocket error: ECONNREFUSED');
			expect(logger.warn).toHaveBeenNthCalledWith(2, 'TypeError');
		});

		it('serializes other objects as JSON, and falls back to the type tag when that fails', async () => {
			const { driverLogger } = await buildWith(baseCredential);
			const circular: Record<string, unknown> = {};
			circular.self = circular;

			driverLogger.warn('a', { code: 7 }, null, 3);
			driverLogger.warn(circular);

			expect(logger.warn).toHaveBeenNthCalledWith(1, 'a {"code":7} null 3');
			expect(logger.warn).toHaveBeenNthCalledWith(2, '[object Object]');
		});

		it('drops lower log levels', async () => {
			const { driverLogger } = await buildWith(baseCredential);

			driverLogger.info('info');
			driverLogger.log('log');
			driverLogger.debug('debug');
			driverLogger.trace('trace');

			expect(logger.warn).not.toHaveBeenCalled();
			expect(logger.error).not.toHaveBeenCalled();
		});

		describe('validation-disabled warning', () => {
			const disabledWarning =
				'[SQLClient] Server certificate validation is disabled. The connection is vulnerable to ' +
				'man-in-the-middle attacks.';

			/**
			 * Loads a fresh copy of the node module, so the once-per-process state starts unset, runs
			 * two connections with the given credential that each emit the validation-disabled
			 * warning, and returns the second connection's driver logger.
			 *
			 * @param firstHasLogger - false to run the first connection in a context without a logger
			 */
			async function freshDriverLogger(
				data: Record<string, unknown>,
				firstHasLogger = true,
			): Promise<ILogger> {
				let driverLogger: ILogger | undefined;
				await jest.isolateModulesAsync(async () => {
					const driverModule = await import('@exasol/exasol-driver-ts');
					const { Exasol: FreshExasol } = await import('../../nodes/Exasol/Exasol.node');
					const FreshDriver = jest.mocked(driverModule.ExasolDriver);
					FreshDriver.mockImplementation(
						() =>
							({
								connect: jest.fn().mockResolvedValue(undefined),
								query: jest.fn().mockResolvedValue({ getRows: () => [] }),
								close: jest.fn().mockResolvedValue(undefined),
							}) as unknown as ExasolDriver,
					);
					const fresh = new FreshExasol();
					for (const context of [firstHasLogger ? { logger } : {}, { logger }]) {
						await fresh.methods.credentialTest.testExasolCredentials.call(
							context as unknown as ICredentialTestFunctions,
							{ id: '1', name: 'test', type: 'exasolApi', data } as ICredentialsDecrypted,
						);
					}
					// Both connections' loggers share the module's once-per-process state.
					const [first, second] = FreshDriver.mock.calls.map((call) => call[2] as ILogger);
					first.warn(disabledWarning);
					second.warn(disabledWarning);
					driverLogger = second;
				});
				return driverLogger as ILogger;
			}

			it('is logged once per process when NODE_TLS_REJECT_UNAUTHORIZED=0 disables validation', async () => {
				process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

				const driverLogger = await freshDriverLogger(baseCredential);
				driverLogger.warn('other warning');

				expect(logger.warn).toHaveBeenCalledTimes(2);
				expect(logger.warn).toHaveBeenNthCalledWith(
					1,
					expect.stringMatching(
						/^\[SQLClient\] Server certificate validation is disabled.*NODE_TLS_REJECT_UNAUTHORIZED=0 \(logged once\)/,
					),
				);
				expect(logger.warn).toHaveBeenNthCalledWith(2, 'other warning');
			});

			it('is not used up by a connection without a logger', async () => {
				process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

				await freshDriverLogger(baseCredential, false);

				expect(logger.warn).toHaveBeenCalledTimes(1);
				expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('(logged once)'));
			});

			it.each(['db.example.com/nocertcheck', 'db1/NOCERTCHECK:8563,db2'])(
				'is logged on every connection when the host %s uses nocertcheck, even with the env var',
				async (host) => {
					process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

					await freshDriverLogger({ ...baseCredential, host });

					expect(logger.warn).toHaveBeenCalledTimes(2);
					expect(logger.warn).toHaveBeenCalledWith(disabledWarning);
				},
			);

			it('is logged on every connection when the credential disables validation', async () => {
				process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

				await freshDriverLogger({ ...baseCredential, validateServerCertificate: false });

				expect(logger.warn).toHaveBeenCalledTimes(2);
				expect(logger.warn).toHaveBeenCalledWith(disabledWarning);
			});

			it('is logged on every connection when validation is on (e.g. nocertcheck in the host)', async () => {
				await freshDriverLogger(baseCredential);

				expect(logger.warn).toHaveBeenCalledTimes(2);
				expect(logger.warn).toHaveBeenCalledWith(disabledWarning);
			});
		});

		it('does not throw when the context has no logger', async () => {
			process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
			const { driverLogger } = await buildWith(baseCredential, {});

			expect(() =>
				driverLogger.warn('[SQLClient] Server certificate validation is disabled.'),
			).not.toThrow();

			expect(() => driverLogger.warn('warning')).not.toThrow();
			expect(() => driverLogger.error('error')).not.toThrow();
		});
	});

	describe('logger wiring outside the credential test', () => {
		/** Asserts that the most recently built driver logs its warnings to `logger`. */
		function expectDriverUsesLogger() {
			const driverLogger = MockedExasolDriver.mock.calls.at(-1)?.[2] as ILogger;
			driverLogger.warn('warning');
			expect(logger.warn).toHaveBeenCalledWith('warning');
		}

		/** Builds a minimal ILoadOptionsFunctions context (what n8n passes to dropdown loaders). */
		const loadOptionsContext = () =>
			({
				logger,
				getCredentials: jest.fn().mockResolvedValue(baseCredential),
				getCurrentNodeParameter: jest.fn().mockReturnValue('MY_SCHEMA'),
				getNode: jest.fn().mockReturnValue({ name: 'Exasol' }),
			}) as unknown as ILoadOptionsFunctions;

		it('execute() passes the n8n logger to the driver', async () => {
			const context = {
				logger,
				getCredentials: jest.fn().mockResolvedValue(baseCredential),
				getInputData: jest.fn().mockReturnValue([]),
				getNodeParameter: jest.fn().mockReturnValue('executeQuery'),
				getNode: jest.fn().mockReturnValue({ name: 'Exasol' }),
			} as unknown as IExecuteFunctions;

			await node.execute.call(context);

			expectDriverUsesLogger();
		});

		it('listSchemas passes the n8n logger to the driver', async () => {
			await node.methods.loadOptions.listSchemas.call(loadOptionsContext());

			expectDriverUsesLogger();
		});

		it('listTables passes the n8n logger to the driver', async () => {
			MockedExasolDriver.mockImplementation(
				() =>
					({
						connect: jest.fn().mockResolvedValue(undefined),
						query: jest.fn().mockResolvedValue({ status: 'ok', responseData: { results: [] } }),
						prepare: jest.fn().mockResolvedValue({
							execute: jest.fn().mockResolvedValue({ status: 'ok', responseData: { results: [] } }),
							close: jest.fn().mockResolvedValue(undefined),
						}),
						close: jest.fn().mockResolvedValue(undefined),
					}) as unknown as ExasolDriver,
			);

			await node.methods.loadOptions.listTables.call(loadOptionsContext());

			expectDriverUsesLogger();
		});
	});
});
