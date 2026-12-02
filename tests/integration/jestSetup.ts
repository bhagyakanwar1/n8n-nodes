// Raises the per-test and per-hook timeout for integration tests only. A `testTimeout` in the
// itest project config (jest.config.js) has no effect: Jest's test runner (jest-circus) reads only
// the root-level `testTimeout`, which would also apply to unit tests. Without this, every test and
// hook gets Jest's 5 s default — too short for a slow database, and a hook that times out leaves
// its connection busy, so the following tests fail with E-EDJS-8 ("pool reached its limit").
// 5 minutes; the beforeAll hooks that start the container pass their own CONTAINER_HOOK_TIMEOUT_MS.
jest.setTimeout(300_000);
