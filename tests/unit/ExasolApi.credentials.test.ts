import { ExasolApi } from '../../credentials/ExasolApi.credentials';

describe('ExasolApi credential type', () => {
	const creds = new ExasolApi();

	it('has the correct internal name', () => {
		expect(creds.name).toBe('exasolApi');
	});

	it('requires host, port, user and password fields', () => {
		const names = creds.properties.map((p) => p.name);
		for (const field of ['host', 'port', 'user', 'password']) {
			expect(names).toContain(field);
		}
	});

	it('defaults port to 8563', () => {
		const portProp = creds.properties.find((p) => p.name === 'port');
		expect(portProp?.default).toBe(8563);
	});

	it('defaults resultSetMaxRows to 1000', () => {
		const resultSetMaxRowsProp = creds.properties.find((p) => p.name === 'resultSetMaxRows');
		expect(resultSetMaxRowsProp?.type).toBe('number');
		expect(resultSetMaxRowsProp?.default).toBe(1000);
	});

	it('keeps the host field name, so saved credentials still load', () => {
		const hostProp = creds.properties.find((p) => p.name === 'host');
		expect(hostProp?.displayName).toBe('Host or Connection String');
	});

	it('validates the server certificate by default', () => {
		const prop = creds.properties.find((p) => p.name === 'validateServerCertificate');
		expect(prop?.type).toBe('boolean');
		expect(prop?.default).toBe(true);
	});

	it('defaults connectTimeout to 20 seconds and allows 0', () => {
		const prop = creds.properties.find((p) => p.name === 'connectTimeout');
		expect(prop?.type).toBe('number');
		expect(prop?.default).toBe(20);
		expect(prop?.typeOptions?.minValue).toBe(0);
		expect(prop?.typeOptions?.maxValue).toBe(2147483);
	});
});
