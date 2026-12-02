# n8n-nodes-exasol
[![CI](https://github.com/exasol/n8n-nodes/actions/workflows/ci.yml/badge.svg)](https://github.com/exasol/n8n-nodes/actions/workflows/ci.yml)
[![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=com.exasol%3An8n-nodes&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=com.exasol%3An8n-nodes)

An n8n community node for interacting with Exasol databases.
## Features

- Execute custom SQL queries
- Insert, update, delete, and upsert records
- Select rows without writing SQL
- Explore schemas, tables, and metadata
- Use Exasol as a tool in n8n AI Agents
- Support for parameterized queries


## Table of Contents

- [Installation](#installation)
- [Compatibility](#compatibility)
- [Local Development Quick Start](#local-development-quick-start)
- [Credentials](#credentials)
- [Operations](#operations)
- [Example Workflows](#example-workflows)
- [Resources](#resources)
- [Version History](#version-history)
- [License](#license)

## Installation

Follow the [n8n community node installation guide](https://docs.n8n.io/integrations/community-nodes/installation/) to install this package in your n8n instance.

```markdown 
Package name: `n8n-nodes-exasol`

GitHub repository: `exasol/n8n-nodes`

```

For additional installation and management options, see:

- https://docs.n8n.io/integrations/community-nodes/
- https://docs.n8n.io/integrations/community-nodes/installation-and-management/

## Compatibility

- Requires `n8n-workflow` `>=2.0.0`.
- CI tests against Node.js 22, 24, and 26.
- Depends on @exasol/exasol-driver-ts ^0.9.0
  
## Local Development Quick Start
Use this section if you want to build, test, or contribute to the project locally.

### Prerequisites
- Node.js 22 LTS (recommended)
- npm
- Access to an Exasol database
  
Node.js 22 LTS is recommended because it matches the current LTS release and avoids build issues that may occur with newer Node.js versions.

### Step 1: Clone the repository
```bash
git clone https://github.com/exasol/n8n-nodes.git
cd n8n-nodes
```
### Step 2: Install dependencies
```bash
npm install
```

### Step 3: Start the local development environment 
```bash
npm run dev
```
This command starts a local n8n instance with the Exasol node loaded automatically and rebuilds the project when source files change.

Open the n8n editor:

```text
http://localhost:5678
```

### Step 4: Verify the setup
Create an Exasol [credential](#credentials) and execute:

```sql
SELECT CURRENT_TIMESTAMP;
```
A successful response confirms that:

- n8n is running
- the Exasol node is loaded
- the credentials are configured correctly
- the database connection is working

### Alternative: Use an Existing n8n Installation

If you want to test the node in your own n8n installation instead of using `npm run dev`:

From the repository root:

```bash
npm link
```

Then register the node with your local n8n installation:

```bash
mkdir -p ~/.n8n/custom
cd ~/.n8n/custom

npm init -y        # first time only
npm link n8n-nodes-exasol
```

Start n8n:

```bash
n8n start
```

Open:

```text
http://localhost:5678
```

The Exasol node should now be available in the node picker.

### Next Steps

See the [Developer Guide](doc/developer-guide.md) for:

- contributor workflow
- running tests
- local database testing
- release process

## Credentials

The Exasol node uses **ExasolApi** credentials. You will need:

- **Host** – Exasol database hostname
- **Port** – WebSocket port (default: `8563`)
- **User** – Database username
- **Password** – Database password
- **Schema** _(optional)_ – Default schema for queries
- **Result Row Limit** _(optional)_ – Maximum rows fetched per query (default: `1000`; `0` = no limit)

## Operations
### Database

| Operation | Description |
| --- | --- |
| Execute Query | Execute one or more SQL statements |
| Select Rows | Select rows from a table using structured filters |
| Insert | Insert rows into a table |
| Update | Update rows in a table using structured filters |
| Delete | Delete rows from a table using structured filters |
| Create or Update | Create a new record, or update the current one if it already exists (upsert) |

### Schema Explorer (read-only, for AI agent use)

| Operation | Description |
| --- | --- |
| List Schemas | List all schemas in the database |
| List Tables | List tables (and optionally views) in a schema |
| Describe Table | Describe a table or view's columns and constraints |

These operations are commonly used in AI Agent workflows to understand database structure before generating SQL.
See the [User Guide](doc/user-guide.md) for each operation's fields and behavior (WHERE requirements, batching, execution modes, upsert conflict handling, and so on), and [Example workflows](#example-workflows) below for runnable demos of every operation.

## Credentials

The Exasol node uses **ExasolApi** credentials. You will need:

- **Host or Connection String** – host name, IP address, or an Exasol connection string with host
  ranges, host lists and a certificate fingerprint, e.g. `10.0.0.10..12/<fingerprint>:8563`
- **Port** – WebSocket port for hosts without their own port (default: `8563`)
- **User** – Database username
- **Password** – Database password
- **Schema** _(optional)_ – Default schema for queries
- **Result Row Limit** _(optional)_ – Maximum rows fetched per query (default: `1000`; `0` = no limit)
- **Validate Server Certificate** _(optional)_ – Validate the server certificate (default: on)
- **Connect Timeout (Seconds)** _(optional)_ – Per-host connect timeout (default: `20`; `0` = none)

See [Credentials in the User Guide](doc/user-guide.md#credentials) for the connection string
syntax, certificate fingerprints, and self-signed certificates.

## Compatibility

- Requires `n8n-workflow` `>=2.0.0`.
- CI tests against Node.js 22, 24, and 26.
- Depends on `@exasol/exasol-driver-ts` `^0.9.0`.

## Example workflows
Importable example workflows covering CRUD operations, Schema Explorer, ETL use cases, and AI Agent integration are available in:
[examples/](examples/README.md).

## Resources

- [n8n community nodes documentation](https://docs.n8n.io/integrations/community-nodes/)
- [Exasol documentation](https://docs.exasol.com/)
- [exasol-driver-ts](https://github.com/exasol/exasol-driver-ts)
- [User Guide](doc/user-guide.md) — per-operation field reference
- [Developer Guide](doc/developer-guide.md) — contributor onboarding, build/test workflow
- [Community node vs. built-in node gaps](doc/community-vs-builtin.md)
- [Open questions](doc/open-questions.md)


## Version history

See [Changelog](doc/changes/changelog.md) for release notes.

## License

[MIT](LICENSE)
