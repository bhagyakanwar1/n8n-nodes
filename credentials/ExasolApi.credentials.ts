import type { ICredentialType, INodeProperties } from 'n8n-workflow';

export class ExasolApi implements ICredentialType {
	name = 'exasolApi';

	displayName = 'Exasol API';

	// Path is relative to this file; the SVG lives with the node, not in a separate icons/ dir.
	icon = 'file:../nodes/Exasol/exasol.svg' as const;

	documentationUrl = 'https://github.com/exasol/n8n-nodes';

	properties: INodeProperties[] = [
		{
			// Field name stays "host" so credentials saved before connection strings were supported
			// keep working: a plain host name is a valid connection string.
			displayName: 'Host or Connection String',
			name: 'host',
			type: 'string',
			default: '',
			required: true,
			placeholder: 'exasol.example.com or 10.0.0.10..12/<fingerprint>:8563',
			description:
				'Host name, IP address or Exasol connection string: ' +
				'host[..range][/fingerprint][:port][,host…]. A range like 10.0.0.10..12 connects to ' +
				'any of these hosts, and further hosts are tried when one is unreachable. A SHA-256 ' +
				'fingerprint accepts only the server certificate with this fingerprint (e.g. for a ' +
				'self-signed certificate); "nocertcheck" in its place accepts any certificate.',
		},
		{
			displayName: 'Port',
			name: 'port',
			type: 'number',
			// Exasol's default WebSocket SQL API port.
			default: 8563,
			required: true,
			description: "Port for hosts that don't specify their own port in the connection string",
		},
		{
			displayName: 'User',
			name: 'user',
			type: 'string',
			default: '',
			required: true,
		},
		{
			displayName: 'Password',
			name: 'password',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			required: true,
		},
		{
			displayName: 'Schema',
			name: 'schema',
			type: 'string',
			default: '',
			description: 'Default schema for queries (optional)',
		},
		{
			displayName: 'Result Row Limit',
			name: 'resultSetMaxRows',
			type: 'number',
			default: 1000,
			typeOptions: { minValue: 0 },
			description:
				'Maximum number of rows fetched per result set for any query run with this credential. ' +
				'Caps memory usage against unbounded queries — especially relevant when this node is ' +
				'driven by an AI agent as a tool. Set to 0 to explicitly opt out and fetch all rows. ' +
				'Does not apply to the schema and table lists in the node editor.',
		},
		{
			displayName: 'Validate Server Certificate',
			name: 'validateServerCertificate',
			type: 'boolean',
			default: true,
			description:
				'Whether to accept only server certificates issued by a trusted certificate authority ' +
				'for the host name. Turning this off accepts any certificate and is vulnerable to ' +
				'man-in-the-middle attacks — prefer adding the certificate fingerprint to the host. ' +
				'A fingerprint in the host takes precedence over this option. If the n8n process runs ' +
				'with NODE_TLS_REJECT_UNAUTHORIZED=0, certificates of hosts without a fingerprint are ' +
				'not validated, regardless of this option.',
		},
		{
			displayName: 'Connect Timeout (Seconds)',
			name: 'connectTimeout',
			type: 'number',
			default: 20,
			// Upper bound: the driver treats delays above Node's maximum timer delay (2^31-1 ms)
			// as "no timeout".
			typeOptions: { minValue: 0, maxValue: 2147483 },
			description:
				'How long to wait for the connection to a single host before trying the next one, and ' +
				'separately for the login. Set to 0 to wait indefinitely.',
		},
	];
}
