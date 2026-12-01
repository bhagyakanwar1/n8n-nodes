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

## Dependency Updates

### Compile Dependency Updates

* Updated `@exasol/exasol-driver-ts:^0.4.1` to `^0.9.0`
