import { randomUUID } from 'crypto';
import { connect as tlsConnect } from 'tls';

import type { IExecuteFunctions, ILoadOptionsFunctions, INodeExecutionData } from 'n8n-workflow';

import { ExasolDriver } from '@exasol/exasol-driver-ts';
import type { ExaWebsocket, WebsocketOptions } from '@exasol/exasol-driver-ts';
import WebSocket from 'ws';

import type { StartedTestContainer } from 'testcontainers';

// Default credentials for exasol/docker-db.
const DOCKER_DB_USER = 'sys';
const DOCKER_DB_PASSWORD = 'exasol';

/** Connection details extracted from a running testcontainers container. */
export interface ContainerCredentials {
	host: string;
	port: number;
	user: string;
	password: string;
	/**
	 * Always false: exasol/docker-db uses a self-signed TLS certificate, which the default
	 * validation rejects (E-EDJS-49). connection.itest.ts covers the validating modes.
	 */
	validateServerCertificate: boolean;
}

/**
 * Returns the host/port/user/password needed to connect to the Exasol
 * container started by `startExasolContainer()`. The port is the host-side
 * mapped port for the container's 8563 listener.
 */
export function getContainerCredentials(container: StartedTestContainer): ContainerCredentials {
	return {
		host: container.getHost(),
		port: container.getMappedPort(8563),
		user: DOCKER_DB_USER,
		password: DOCKER_DB_PASSWORD,
		validateServerCertificate: false,
	};
}

/**
 * Reads the SHA-256 fingerprint of the server's TLS certificate, in the format an Exasol
 * connection string expects (64 hex characters, no colons). Equivalent to
 * `openssl s_client … | openssl x509 -fingerprint -sha256`.
 */
export async function getServerFingerprint(host: string, port: number): Promise<string> {
	return new Promise((resolve, reject) => {
		// Validation is off only to read the certificate; no data is sent over this socket.
		const socket = tlsConnect({ host, port, rejectUnauthorized: false }, () => {
			const fingerprint = socket.getPeerCertificate().fingerprint256;
			socket.destroy();
			resolve(fingerprint.replace(/:/g, ''));
		});
		socket.on('error', reject);
	});
}

/**
 * Opens a direct `ExasolDriver` connection to the container. Use this in
 * `beforeEach`/`afterEach` to run DDL (CREATE SCHEMA, INSERT, DROP …)
 * without going through the n8n node layer.
 *
 * The caller is responsible for calling `driver.close()` when done.
 */
export async function openConnection(container: StartedTestContainer): Promise<ExasolDriver> {
	const creds = getContainerCredentials(container);
	// ws.WebSocket does not structurally match ExaWebsocket (missing readyState=0),
	// so the cast through unknown is intentional — same pattern as Exasol.node.ts.
	// The driver decides whether to validate the certificate (here: no, see
	// validateServerCertificate in getContainerCredentials) and passes the result on.
	const wsFactory = (url: string, options?: WebsocketOptions): ExaWebsocket =>
		new WebSocket(url, {
			rejectUnauthorized: options?.rejectUnauthorized ?? true,
		}) as unknown as ExaWebsocket;
	const driver = new ExasolDriver(wsFactory, creds);
	await driver.connect();
	return driver;
}

/**
 * Creates a uniquely named schema in the container and returns its name.
 * Intended for use in `beforeEach` to give each test a clean, isolated
 * schema that can be dropped in `afterEach` without affecting other tests.
 */
export async function createSchema(driver: ExasolDriver): Promise<string> {
	const name = 'TEST_' + randomUUID().replace(/-/g, '').toUpperCase().substring(0, 16);
	await driver.execute(`CREATE SCHEMA ${name}`);
	return name;
}

/**
 * Drops the schema and all its objects. Call in `afterEach` to keep the
 * database clean between test runs.
 */
export async function dropSchema(driver: ExasolDriver, schema: string): Promise<void> {
	await driver.execute(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
}

/**
 * A factory function that returns a different value per input-item index.
 * Use this in `params` when the same parameter needs a distinct value for
 * each n8n input item — e.g. a per-row query string.
 *
 * Example: `params: { query: perItem(['SELECT 1', 'SELECT 2']) }`
 */
export function perItem<T>(values: T[]): (itemIndex: number) => T {
	return (itemIndex: number) => values[itemIndex];
}

/**
 * Options for `buildExecuteFunctions`. `params` maps n8n parameter names to
 * their values. Pass a plain value (including arrays) for parameters that are
 * the same across all items; use `perItem([...])` for parameters that vary
 * per input item.
 *
 * This mirrors the `makeContext` helper in unit tests but substitutes real
 * container credentials instead of hardcoded placeholders.
 */
export interface ExecuteFunctionsOpts {
	/** The container whose credentials populate `getCredentials('exasolApi')`. */
	container: StartedTestContainer;
	/** n8n input items. Defaults to a single item with an empty json object. */
	items?: INodeExecutionData[];
	/** Value returned by `getNodeParameter('operation', 0)`. Defaults to 'executeQuery'. */
	operation?: string;
	/**
	 * Values returned by `getNodeParameter(name, itemIndex)`.
	 * Scalar and array values are returned as-is for every item.
	 * Pass `perItem([v0, v1, ...])` to return a different value per item index.
	 */
	params?: Record<string, unknown | ((itemIndex: number) => unknown)>;
	/** Value returned by `continueOnFail()`. Defaults to false. */
	continueOnFail?: boolean;
	/** Overrides or additions to the ExasolApi credential fields, e.g. `resultSetMaxRows`. */
	credentials?: Record<string, unknown>;
}

/**
 * Creates a mock `IExecuteFunctions` wired to a real container for integration tests.
 *
 * `IExecuteFunctions` is the context object n8n passes into `node.execute()`.
 * It provides credential lookup, input item access, and per-item parameter
 * reads. The mock here satisfies the same interface the real n8n runtime
 * provides, so the node code under test is exercised unmodified.
 */
export function buildExecuteFunctions(opts: ExecuteFunctionsOpts): IExecuteFunctions {
	const creds = getContainerCredentials(opts.container);
	const items = opts.items ?? [{ json: {} }];

	return {
		// getCredentials is called by Exasol.node.ts to retrieve the saved
		// database connection details. Returns the container's live host/port.
		getCredentials: jest.fn().mockResolvedValue({ ...creds, schema: '', ...opts.credentials }),

		// getInputData returns the list of items flowing into the node from the
		// previous workflow step. Tests can supply custom items; defaults to one.
		getInputData: jest.fn().mockReturnValue(items),

		// getNodeParameter reads a UI field value for a specific input item.
		// The item index is needed because fields can be set via n8n expressions
		// (e.g. ={{$json.query}}) that evaluate differently per item.
		// The optional third argument is the fallback value n8n returns when the
		// parameter has not been set by the user.
		getNodeParameter: jest.fn().mockImplementation(
			(name: string, itemIndex?: number, fallback?: unknown) => {
				if (name === 'operation') return opts.operation ?? 'executeQuery';
				const val = opts.params?.[name];
				if (val === undefined) return fallback;
				if (typeof val === 'function') return (val as (i: number) => unknown)(itemIndex ?? 0);
				return val;
			},
		),

		// continueOnFail controls whether a per-item error produces an error output
		// item (true) or throws and aborts the whole execution (false).
		continueOnFail: jest.fn().mockReturnValue(opts.continueOnFail ?? false),

		getNode: jest.fn().mockReturnValue({ name: 'Exasol', type: 'exasol' }),

		// addExecutionHints surfaces a non-fatal warning in the n8n UI — e.g. when
		// Single Batch mode falls back to per-item execution. Not asserted on in
		// most tests, but must exist so the node code can call it without throwing.
		addExecutionHints: jest.fn(),
	} as unknown as IExecuteFunctions;
}

/** Options for buildLoadOptionsFunctions(). */
export interface LoadOptionsFunctionsOpts {
	/** The container whose credentials populate `getCredentials('exasolApi')`. */
	container: StartedTestContainer;
	/** Values returned by `getCurrentNodeParameter(name)`, e.g. the selected `schema`. */
	currentParams?: Record<string, unknown>;
	/** Overrides or additions to the ExasolApi credential fields, e.g. `resultSetMaxRows`. */
	credentials?: Record<string, unknown>;
}

/**
 * Creates a mock `ILoadOptionsFunctions` wired to a real container for integration tests.
 *
 * `ILoadOptionsFunctions` is the context n8n passes to a node's loadOptions methods, which fill
 * the editor's dropdowns. Unlike IExecuteFunctions it has no input items: parameters are read
 * with `getCurrentNodeParameter(name)`, the value currently set in the editor.
 */
export function buildLoadOptionsFunctions(opts: LoadOptionsFunctionsOpts): ILoadOptionsFunctions {
	const creds = getContainerCredentials(opts.container);
	return {
		getCredentials: jest.fn().mockResolvedValue({ ...creds, schema: '', ...opts.credentials }),
		getCurrentNodeParameter: jest
			.fn()
			.mockImplementation((name: string) => opts.currentParams?.[name]),
		getNode: jest.fn().mockReturnValue({ name: 'Exasol', type: 'exasol' }),
	} as unknown as ILoadOptionsFunctions;
}
