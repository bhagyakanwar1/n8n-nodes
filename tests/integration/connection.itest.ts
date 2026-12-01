import type { ICredentialsDecrypted, ICredentialTestFunctions } from 'n8n-workflow';

import { Exasol } from '../../nodes/Exasol/Exasol.node';
import { CONTAINER_HOOK_TIMEOUT_MS, startExasolContainer } from './containerSetup';
import {
	type ContainerCredentials,
	getContainerCredentials,
	getServerFingerprint,
} from './nodeTestHelper';

/**
 * End-to-end tests of the credential's connection settings: Exasol connection strings
 * (fingerprints, host lists), the "Validate Server Certificate" option and the errors the driver
 * reports. They run through the node's credential test ("Test" button in the credential UI), which
 * connects, runs SELECT 1 and closes the connection again.
 *
 * exasol/docker-db serves a self-signed certificate, so the default validation must fail and the
 * certificate's fingerprint, read in beforeAll, must succeed.
 */
describe('Connection settings', () => {
	let creds: ContainerCredentials;
	let fingerprint: string;
	let logger: { warn: jest.Mock; error: jest.Mock };
	const savedEnv = process.env.NODE_TLS_REJECT_UNAUTHORIZED;

	beforeAll(async () => {
		creds = getContainerCredentials(await startExasolContainer());
		fingerprint = await getServerFingerprint(creds.host, creds.port);
	}, CONTAINER_HOOK_TIMEOUT_MS);

	beforeEach(() => {
		logger = { warn: jest.fn(), error: jest.fn() };
		delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
	});

	afterEach(() => {
		if (savedEnv === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
		else process.env.NODE_TLS_REJECT_UNAUTHORIZED = savedEnv;
	});

	/**
	 * Runs the node's credential test with the container's credentials, certificate validation
	 * left at its default unless overridden.
	 */
	async function testCredential(overrides: Record<string, unknown>) {
		const data = { ...creds, schema: '', resultSetMaxRows: 1000, ...overrides };
		delete (data as Record<string, unknown>).validateServerCertificate;
		if ('validateServerCertificate' in overrides) {
			data.validateServerCertificate = overrides.validateServerCertificate as boolean;
		}
		return new Exasol().methods.credentialTest.testExasolCredentials.call(
			{ logger } as unknown as ICredentialTestFunctions,
			{ id: '1', name: 'test', type: 'exasolApi', data } as ICredentialsDecrypted,
		);
	}

	const ok = { status: 'OK', message: 'Connection successful' };

	describe('server certificate', () => {
		it('rejects the self-signed certificate by default and suggests a fingerprint', async () => {
			const result = await testCredential({});

			expect(result.status).toBe('Error');
			// The certificate error is reported per host inside the "no host reachable" error.
			expect(result.message).toMatch(/^E-EDJS-42: Could not connect to Exasol\./);
			expect(result.message).toContain(
				`E-EDJS-49: Server certificate of host '${creds.host}' is not trusted`,
			);
			expect(result.message).toContain('add the SHA-256 fingerprint of the server certificate');
		});

		it('connects with the certificate fingerprint in the host', async () => {
			await expect(testCredential({ host: `${creds.host}/${fingerprint}` })).resolves.toEqual(ok);
			expect(logger.warn).not.toHaveBeenCalled();
		});

		it('accepts the fingerprint in lower case', async () => {
			await expect(
				testCredential({ host: `${creds.host}/${fingerprint.toLowerCase()}` }),
			).resolves.toEqual(ok);
		});

		it('connects with the fingerprint and port in the host, ignoring the Port field', async () => {
			await expect(
				testCredential({ host: `${creds.host}/${fingerprint}:${creds.port}`, port: 1 }),
			).resolves.toEqual(ok);
		});

		it('rejects a different certificate fingerprint with E-EDJS-46', async () => {
			const wrong = fingerprint.startsWith('0') ? '1'.repeat(64) : '0'.repeat(64);

			const result = await testCredential({ host: `${creds.host}/${wrong}` });

			expect(result.status).toBe('Error');
			expect(result.message).toMatch(
				new RegExp(
					`^E-EDJS-46: Provided fingerprint '${wrong}' did not match server fingerprint '${fingerprint}'`,
				),
			);
		});

		it('rejects a truncated fingerprint with E-EDJS-48', async () => {
			const result = await testCredential({ host: `${creds.host}/${fingerprint.slice(0, 40)}` });

			expect(result.status).toBe('Error');
			expect(result.message).toMatch(
				/^E-EDJS-48: Certificate fingerprint '[0-9A-F]{40}' in the connection string has '40' characters/,
			);
		});

		it('connects with nocertcheck and logs a warning', async () => {
			await expect(testCredential({ host: `${creds.host}/nocertcheck` })).resolves.toEqual(ok);
			expect(logger.warn).toHaveBeenCalled();
		});

		it('connects with Validate Server Certificate off and logs a warning', async () => {
			await expect(testCredential({ validateServerCertificate: false })).resolves.toEqual(ok);
			expect(logger.warn).toHaveBeenCalled();
		});

		it('still honors NODE_TLS_REJECT_UNAUTHORIZED=0 as a fallback', async () => {
			process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

			await expect(testCredential({ validateServerCertificate: true })).resolves.toEqual(ok);
		});

		it('still checks a fingerprint when NODE_TLS_REJECT_UNAUTHORIZED=0', async () => {
			process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
			const wrong = fingerprint.startsWith('0') ? '1'.repeat(64) : '0'.repeat(64);

			const result = await testCredential({ host: `${creds.host}/${wrong}` });

			expect(result.message).toMatch(/^E-EDJS-46: Provided fingerprint '\w+' did not match/);
		});
	});

	describe('host lists', () => {
		// 127.0.0.x port 1 refuses connections immediately. IPv4 literals rather than "localhost"
		// avoid dual-stack resolution, whose error cause the driver can't always report.
		const refused = '127.0.0.1:1,127.0.0.2:1,127.0.0.3:1';

		// The driver tries hosts in random order, so in 3 of 4 runs at least one refused host comes
		// first and the driver has to fail over.
		it('fails over from refused hosts to the reachable one', async () => {
			const host = `${refused},${creds.host}/${fingerprint}:${creds.port}`;

			await expect(testCredential({ host })).resolves.toEqual(ok);
		});

		it('lists every host with its cause when none is reachable (E-EDJS-42)', async () => {
			const result = await testCredential({ host: refused });

			expect(result.status).toBe('Error');
			expect(result.message).toMatch(
				/^E-EDJS-42: Could not connect to Exasol\. Tried '3' host\(s\)/,
			);
			// The hosts are tried in random order, so each one's entry is checked on its own.
			for (const host of ['127.0.0.1', '127.0.0.2', '127.0.0.3']) {
				expect(result.message).toContain(
					`wss://${host}:1: E-EDJS-16: Socket error: 'connect ECONNREFUSED ${host}:1'`,
				);
			}
		});

		it('reports an invalid connection string', async () => {
			const result = await testCredential({ host: `${creds.host}/not-a-fingerprint` });

			expect(result.status).toBe('Error');
			expect(result.message).toMatch(
				/^E-EDJS-39: Invalid connection string '.*\/not-a-fingerprint'\. Use the format host\[\.\.range\]/,
			);
		});
	});

	describe('login', () => {
		it('shows the driver login error unchanged for a wrong password (E-EDJS-51)', async () => {
			const result = await testCredential({
				host: `${creds.host}/${fingerprint}`,
				password: 'wrong-password',
			});

			expect(result.status).toBe('Error');
			expect(result.message).toMatch(
				/^E-EDJS-51: Login failed: code: '08004', message: 'Connection exception - authentication failed\.'/,
			);
		});
	});
});
