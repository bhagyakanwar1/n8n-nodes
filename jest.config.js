/** @type {import('jest').Config} */

// Shared by both projects — avoids duplicating the ts-jest transform config.
const tsJestTransform = {
	'^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.test.json' }],
};

module.exports = {
	// Coverage settings must be at root level — Jest silently ignores them inside
	// individual project configs when using --selectProjects.
	collectCoverage: true,
	coverageDirectory: 'coverage',
	// Explicitly enumerate source roots so every file is instrumented regardless
	// of whether a test imports it. Without this, Jest only instruments files
	// that happen to be imported — files not yet wired into the import chain
	// simply vanish from coverage/lcov.info and SonarCloud reports 0%.
	collectCoverageFrom: ['nodes/**/*.ts', 'credentials/**/*.ts'],
	coveragePathIgnorePatterns: ['/node_modules/', '/dist/'],

	// passWithNoTests at root so --selectProjects itest doesn't fail when no
	// *.itest.ts files exist yet.
	passWithNoTests: true,

	projects: [
		{
			displayName: 'unit',
			testEnvironment: 'node',
			testMatch: ['<rootDir>/tests/unit/**/*.test.ts'],
			transform: tsJestTransform,
			modulePathIgnorePatterns: ['<rootDir>/dist/'],
		},
		{
			displayName: 'itest',
			testEnvironment: 'node',
			testMatch: ['<rootDir>/tests/integration/**/*.itest.ts'],
			transform: tsJestTransform,
			modulePathIgnorePatterns: ['<rootDir>/dist/'],
			// Raises the test timeout via jest.setTimeout(); a testTimeout here would be ignored
			// (see the comment in jestSetup.ts).
			setupFilesAfterEnv: ['<rootDir>/tests/integration/jestSetup.ts'],
			// Suites must run sequentially, so that only one of them starts exasol/docker-db and
			// the others reuse it. maxWorkers can't enforce that here: like testTimeout, it is a
			// root-level option that Jest ignores in a project, so the itest script passes
			// --runInBand instead.
		},
	],
};
