import { configWithoutCloudSupport } from '@n8n/node-cli/eslint';

export default [
	...configWithoutCloudSupport,
	{
		rules: {
			// The Exasol driver and ws are required runtime dependencies for this node.
			// The no-runtime-dependencies rule targets n8n Cloud compatibility, which is
			// not a goal for this self-hosted integration package.
			'@n8n/community-nodes/no-runtime-dependencies': 'off',
		},
	},
	{
		// The rule asks to group more than 5 operations into resources, a node-panel UX
		// recommendation. Adding a "resource" parameter to this node would change the
		// parameters of workflows saved with earlier versions, so the flat operation list
		// stays until a new node version (typeVersion) is introduced.
		files: ['nodes/Exasol/Exasol.node.ts'],
		rules: {
			'@n8n/community-nodes/resource-operation-pattern': 'off',
		},
	},
	{
		// The "overrides" entry patches a vulnerable transitive dev dependency (qs) that an
		// n8n package pins to an exact version. It does not touch the production dependency
		// tree, so it has no effect on n8n installations of this package.
		files: ['package.json'],
		rules: {
			'@n8n/community-nodes/no-overrides-field': 'off',
		},
	},
	{
		// Test infrastructure is not n8n node code: it has no node context, no
		// IExecuteFunctions, and no getNode(). The n8n-specific rules that require
		// NodeApiError/NodeOperationError do not apply here, and console output is
		// the standard way to report container startup progress in test helpers.
		files: ['tests/**'],
		rules: {
			'no-console': 'off',
			'@n8n/community-nodes/require-node-api-error': 'off',
		},
	},
];
