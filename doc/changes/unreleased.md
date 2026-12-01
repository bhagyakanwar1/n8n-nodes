# n8n-nodes-exasol (unreleased)

## Summary

The credential's Host field now accepts an Exasol connection string with host ranges, host lists,
ports and certificate fingerprints, so the node can connect to clusters and to databases with
self-signed certificates, e.g. Exasol SaaS private endpoints. A new credential option turns off
certificate validation for a single credential instead of the whole n8n process. Connection errors
now show their real cause instead of `E-EDJS-1: Invalid connection`.

Connecting now times out after 20 seconds per host and, separately, for the login, also for
credentials saved with earlier versions, which waited indefinitely.

## Features

* #47: Supported Exasol connection strings and certificate fingerprints:
  * Accepted connection strings (`host[..range][/fingerprint][:port][,host…]`) in the Host field, with failover across hosts.
  * Added the credential options "Validate Server Certificate" and "Connect Timeout (Seconds)".
  * Forwarded the driver's warnings and errors to the n8n log as warnings; with `NODE_TLS_REJECT_UNAUTHORIZED=0`, the warning about disabled certificate validation is logged once per process.

## Bug Fixes

* #48: Fixed queries returning more rows than the Result Row Limit: the node emitted one item per row of the whole result set, with empty values beyond the limit.
* #50: Fixed the CI security audit failing on vulnerable development dependencies:
  * Updated the vulnerable development dependencies, including `@n8n/node-cli` 1.x, and patched the transitive `qs` with an `overrides` entry.
  * Audited only production dependencies in CI and in the publish workflow (`npm audit --omit=dev`); development dependencies stay covered by Dependabot. The remaining high findings come from `zod` 3, which all `n8n-workflow` releases depend on and which has no patched 3.x release.
  * Changed the node category from `Database` to `Data & Storage` and the Upsert action label to "Insert or update rows", as required by the new lint rules.
  * Turned off the lint rule that asks to group the operations into resources, since that would change the parameters of saved workflows.
* #53: Fixed boundary cases missed by Upsert, Insert and the editor dropdowns:
  * Rejected an empty string as Conflict Column value in Upsert, since Exasol stores it as NULL and every run inserted a duplicate row.
  * Fixed Insert failing with `Maximum call stack size exceeded` for large inputs (e.g. 13,000 items × 10 columns): the values are now sent in chunks within one transaction.
  * Fixed the Schema and Table dropdowns being cut off by the credential's Result Row Limit.
  * Fixed Where conditions comparing a column with an empty string matching no rows in Select Rows, Update and Delete. **Behavior change:** equals/not equals with an empty or `NULL` value now becomes `IS NULL`/`IS NOT NULL`, since Exasol stores an empty string as `NULL` — such conditions now select, update or delete the rows with or without a value in that column, where they matched nothing before. A value that resolves to `undefined` (e.g. an expression reading a missing field) is rejected.

## Dependency Updates

### Compile Dependency Updates

* Updated `@exasol/exasol-driver-ts:^0.4.1` to `^0.9.0`

### Development Dependency Updates

* Updated `release-it:^20.2.1` to `^21.1.3`
* Updated `@n8n/node-cli:*` to `^1.5.0`
