# User Guide

Field-level reference for each of the Exasol node's 9 operations: what it does, its fields, and
the behavioral details that aren't obvious from the field labels alone. For runnable, end-to-end
scenarios with expected output, see [examples/README.md](../examples/README.md) instead — this
guide is a reference, not a tutorial.

All Database operations (everything except the three Schema Explorer operations) take a **Schema**
and **Table** field backed by dropdowns populated from the database; you can also type in a value
using an [n8n expression](https://docs.n8n.io/code/expressions/) instead of picking from the list.

## Credentials

The **Exasol API** credential holds the connection settings shared by all operations.

| Field | Default | Description |
|---|---|---|
| Host or Connection String | | Host name, IP address or Exasol connection string, see below. |
| Port | `8563` | Port for hosts that don't specify their own port in the connection string. |
| User, Password | | Database login. |
| Schema | | Default schema for queries (optional). |
| Result Row Limit | `1000` | Maximum rows fetched per result set; `0` fetches all rows. Does not apply to the schema and table lists in the node editor. |
| Validate Server Certificate | on | Accept only certificates from a trusted certificate authority that match the host name. See [Server certificates](#server-certificates). |
| Connect Timeout (Seconds) | `20` | How long to wait for the connection to a single host before trying the next one, and separately for the login. `0` waits indefinitely. |

### Connection string

The host field accepts the same connection string syntax as the other Exasol drivers:

```
host[..range][/fingerprint][:port][,host[..range][/fingerprint][:port]...]
```

* A range expands the last number in a host name: `10.0.0.10..12` means `10.0.0.10`, `10.0.0.11`
  and `10.0.0.12`; `exasol1..3.example.com` means `exasol1.example.com` to `exasol3.example.com`.
* Separate several hosts or ranges with commas: `exasol1..3,exasol10`.
* Enclose IPv6 addresses in brackets: `[2001:db8::1]:8563`.
* The node tries the hosts in random order and connects to the first one it can reach. Errors
  after the connection is open, such as a wrong password, are not retried on other hosts. If no
  host can be reached, the error lists every host with the reason it failed (`E-EDJS-42`).
* A port in the connection string overrides the **Port** field. It applies to its own part and all
  preceding parts without a port, so `exasol1,exasol2:8564` uses port 8564 for both hosts.
* A fingerprint applies the same way, to its own part and all preceding parts without one.

Example: `10.0.0.10..12/A1B2…F9:8563` connects to one of three cluster nodes and accepts only the
server certificate with that fingerprint.

### Server certificates

Connections are always encrypted with TLS. The node checks the server certificate in one of three
ways:

| Mode | Accepts | Configuration |
|---|---|---|
| Validate (default) | A certificate from a trusted certificate authority that matches the host name | Default |
| Fingerprint | Only the certificate with the given SHA-256 fingerprint | `host/<fingerprint>` in the connection string |
| No validation | Any certificate | **Validate Server Certificate** off, or `host/nocertcheck` |

Exasol databases often use a self-signed certificate, for example `exasol/docker-db`, on-premise
clusters, or Exasol SaaS private endpoints reached by IP address. Validation then fails with
`E-EDJS-49`, which suggests adding the certificate fingerprint to the connection string. Prefer
the fingerprint over turning validation off: it still protects against man-in-the-middle attacks.

The fingerprint is the hexadecimal SHA-256 hash of the certificate (64 characters, colons not
allowed). You can read it with:

```bash
openssl s_client -connect exasol.example.com:8563 </dev/null 2>/dev/null \
  | openssl x509 -noout -fingerprint -sha256 | sed 's/.*=//; s/://g'
```

If the server presents a different certificate, the connection fails with `E-EDJS-46` before any
credentials are sent. A fingerprint of the wrong length fails with `E-EDJS-48`.

Turning **Validate Server Certificate** off (or using `nocertcheck`) accepts any certificate. The
node logs a warning to the n8n log when it connects this way.

> **Note:** Earlier versions of this node could only skip certificate validation through the
> environment variable `NODE_TLS_REJECT_UNAUTHORIZED=0`, which disables validation for every node
> in the n8n process. The node still honors it — with the variable set, it behaves as if
> **Validate Server Certificate** were off, while fingerprints keep being checked — but it is no
> longer needed. Remove the variable and use a fingerprint instead. For credentials that rely on
> the variable (Validate Server Certificate on, no fingerprint or `nocertcheck` in the host), the
> node logs its warning only once per n8n process instead of on every connection.

## Database operations

### Execute Query

Runs freeform SQL. Fields:

- **SQL Query** – the statement to run. Use `?` placeholders bound by the **Parameters** list below.
- **Restrict to SELECT Queries** – default **on**. Rejects any statement that isn't a read-only
  `SELECT` (or `WITH ... SELECT`) before it reaches the database, including a `SELECT ... INTO`
  clause (which creates and populates a target table despite starting with `SELECT`). This setting
  cannot be set via an n8n expression — it's a workflow-design-time choice, not data-driven — which
  matters because it means an AI agent driving this node as a tool can never flip it off itself.
  Disable it only for trusted workflows that need Execute Query to run
  `INSERT`/`UPDATE`/`DELETE`/DDL.
- **Parameters** – repeatable list of values bound to the query's `?` placeholders, left to right.
- **Execution Mode** – how multiple input items are processed:
  - **Sequentially** (default) – one auto-committed query per item; a failure stops processing
    unless `continueOnFail` is enabled.
  - **Transaction** – all items run in a single database transaction; any failure rolls back every
    item.
  - **Single Batch** – all items sent in one round-trip. Only works when no item uses Parameters —
    it falls back to Sequentially if any item does, surfacing a warning execution hint on the node
    rather than failing silently. If the batch fails, every item is reported as failed with the
    same error message, since a batch failure can't be attributed to one specific item.

### Select Rows

Structured `SELECT` built from a schema/table picker instead of raw SQL. Fields:

- **Return All** / **Limit** – return every matching row, or cap it at **Limit** (default 50).
- **Where** – repeatable list of `{ column, operator, value }` conditions, combined with a single
  AND/OR choice across all of them. Operators: equals, not equals, less/greater than (or equal),
  LIKE/NOT LIKE, REGEXP_LIKE/NOT REGEXP_LIKE, IS NULL/IS NOT NULL (the last two ignore the value).
  Exasol stores an empty string as `NULL`, so equals/not equals with an empty (or `NULL`) value
  becomes `IS NULL`/`IS NOT NULL` — the same in Update and Delete (see the warning under Update).
  A value that resolves to `undefined` — typically an expression such as `{{ $json.id }}` reading
  a field the item doesn't have — is rejected with an error, for every operator that takes a value.
  No conditions means no `WHERE` clause — every row is returned (subject to Limit).
- **Sort** – repeatable list of `{ column, direction }` rules, applied in priority order.

### Insert

Batches every input item into a single multi-row `INSERT` statement (one round-trip regardless of
item count). Returns `{ affectedRows: N }` only — Exasol has no `RETURNING` clause, so inserted
rows are never echoed back. Fields:

- **Data Mode** – **Auto-Map Input Data** (default) uses the first input item's JSON keys as the
  column list and every item's own values as its row, or **Map Each Column Below** to set an
  explicit column/value list (values support expressions, evaluated per item).

> **Warning:** Insert and Upsert send all input items in one statement, and very large inputs
> fail. Both fail at around 20,000 items with 10 columns: the database closes the connection after
> about a minute (`E-EDJS-36: Socket closed`). The exact limits depend on the data and the database. Nothing is
> written when this happens. Until a future version lifts these limits, split large inputs with
> n8n's **Loop Over Items** node into batches of a few thousand items, e.g. 5,000. Each batch is
> then written separately, so a failing batch doesn't undo the batches before it.

### Update

Issues one `UPDATE` statement per input item (unlike Insert, since one `WHERE` match can affect
several rows per item). Returns `{ affectedRows: N }`. Fields:

- **Data Mode** – same Auto-Map / Map Each Column Below choice as Insert, but for the `SET` clause.
- **Where** – same shape as Select Rows, but **required**: an item with no conditions is rejected
  rather than updating every row in the table.

> **Warning:** In Update and Delete, an equals/not equals condition with an empty value matches
> rows, it doesn't match nothing. Exasol stores an empty string as `NULL`, so the node turns
> `column = ''` into `column IS NULL` and `column != ''` into `column IS NOT NULL`; the same
> applies to a `null` value. A condition whose Value was left empty, or an expression such as
> `{{ $json.id }}` that is empty or `null` for some items, therefore updates or deletes every row where the
> column is `NULL` — or, with not equals, every row where it has a value, which can be most of the
> table. If your input may contain empty values, filter those items out before this node (e.g.
> with an **If** or **Filter** node), or use **Is Null**/**Is Not Null** explicitly when that is
> what you mean.

### Delete

Issues one `DELETE` statement per input item. No column mapping (there's no `SET` clause) — just
the schema/table pickers and **Where**, required for the same reason as Update: an empty `Where`
is rejected rather than deleting every row. Returns `{ affectedRows: N }`. The warning about
empty values under Update applies to Delete as well.

### Create or Update (Upsert)

Batches every input item into a single generated `MERGE INTO ... USING (VALUES ...) ...`
statement (one round-trip regardless of item count) — Exasol has no `INSERT ... ON CONFLICT`.
Returns `{ affectedRows: N }`. Large inputs can fail; see the warning under Insert. Fields:

- **Data Mode** / **Columns** – same Auto-Map / Map Each Column Below pattern as Insert.
- **Conflict Columns** – which of the mapped columns identify an existing row. These form the
  `MERGE`'s `ON` clause; every other mapped column is written when a row matches, and a row with no
  match is inserted.

Two validation rules worth knowing before they surprise you at runtime:

- A row with a `NULL`/missing or empty-string value in a Conflict Column is **rejected** rather
  than silently inserted as a duplicate. Exasol's `MERGE ON` clause only supports `=`, which never
  matches `NULL`, so a `NULL` conflict value can't be matched safely at the SQL level. Exasol stores
  an empty string as `NULL`, so the same applies to `''` — the default of the Value field in
  **Map Each Column Below** mode.
- Two or more rows in the same batch sharing the same Conflict Column value(s) are also
  **rejected** up front, before the statement runs. `MERGE` only matches source rows against the
  target table, never against each other, so without this check an in-batch duplicate would either
  raise an opaque database error or silently insert two rows instead of one — rejecting it early
  turns both possible outcomes into one clear, actionable error instead.

> **Note:** A `CHAR` column doesn't work as a Conflict Column: Exasol never matches the padded
> `CHAR` value against the incoming value, so every run inserts the rows again instead of updating
> them. Use a `VARCHAR` or numeric column as Conflict Column.

### Values and column types

Select Rows, Insert, Update, Delete and Upsert write every value into the statement as quoted
text, and Exasol converts it to the type of the column it is written to or compared with. So the text a Value field sends works
for any column type — `1.5` for a `DOUBLE`, `true` for a `BOOLEAN`, `2025-01-15` for a `DATE`,
`2025-01-15 10:00:00` for a `TIMESTAMP` — and so do numbers and booleans from the input JSON or an
expression:

- A `VARCHAR` or `CHAR` column is compared as text: `5` matches `'5'`, not `'05'` or `'5.0'`. A
  numeric column is compared as a number: `10` is greater than `9`.
- A number written to a `VARCHAR` column is stored as its JavaScript text, e.g. `12345`; very
  large or small numbers in exponent notation, e.g. `1e+21`. A boolean is written as `TRUE` or
  `FALSE`, which also works for a numeric column (`1`/`0`). In Upsert, this only applies when the
  field holds a boolean or no value in every item; if some item has text in that field instead,
  booleans are sent as the text `TRUE`/`FALSE`, which a numeric column doesn't accept.
- A date from an expression such as `{{ $now }}` or `{{ $today }}` is sent as a timestamp
  (`YYYY-MM-DD HH:MM:SS.FFF`) in its own time zone, the workflow's, so it is stored as n8n shows
  it. A JavaScript `Date` is sent in UTC. Date text from the input JSON is sent unchanged, and
  Exasol only accepts its own format: `2025-01-15T10:00:00Z` fails against a `TIMESTAMP` column.
- A nested object or array is rejected. To store one as JSON text, convert it in an expression,
  e.g. `{{ JSON.stringify($json.meta) }}`.
- A value Exasol can't convert fails with Exasol's error, e.g. `invalid character value for cast`
  for `abc` in a `DOUBLE` column.

The node sends Exasol's default number and date formats with every statement, so that values
convert the same on every database:

| Setting | Value |
|---|---|
| `NLS_NUMERIC_CHARACTERS` | `.,` (`.` as decimal separator, `,` as group separator) |
| `NLS_DATE_FORMAT` | `YYYY-MM-DD` |
| `NLS_TIMESTAMP_FORMAT` | `YYYY-MM-DD HH24:MI:SS.FF6` |

On a database configured with other formats, e.g. a decimal comma or `DD.MM.YYYY` dates, this also
applies to Execute Query: `DATE` and `TIMESTAMP` results, `TO_CHAR()`, and text converted to numbers
or dates in your own SQL use these formats.

> **Limitation:** An Execute Query with **Parameters** can't carry these formats itself. Outside
> **Transaction** mode, it uses them only if a query without Parameters ran before it in the same
> execution, and the database's own formats otherwise, so the same Parameter value can be read
> differently from one execution to the next.
>
> If your database uses a decimal comma or a date format other than `YYYY-MM-DD`, as is common in
> Germany and elsewhere in continental Europe — or if you're not sure — convert Parameters
> explicitly in your SQL, with a format that doesn't depend on the session, and pass the values in
> that format:
>
> | Column type | SQL | Parameter value |
> |---|---|---|
> | `DECIMAL`, `DOUBLE` | `TO_NUMBER(?, '999999999.999999')` | `1.5` |
> | `DATE` | `TO_DATE(?, 'YYYY-MM-DD')` | `2025-01-15` |
> | `TIMESTAMP` | `TO_TIMESTAMP(?, 'YYYY-MM-DD HH24:MI:SS')` | `2025-01-15 10:00:00` |
>
> The number format needs at least as many digits before and after the `.` as your values have;
> a longer value fails with `invalid character value for cast`. Use `.` in it, not `D`: `D` stands
> for the session's decimal separator, so on a database with a decimal comma
> `TO_NUMBER('1.5', '999999D99')` silently returns `15`.

Execute Query binds its **Parameters** as given, and Exasol rejects a parameter whose type doesn't
match the column's, e.g. text compared with a `DOUBLE` column (`getDouble: JSON value is not a
double.`). Cast the parameter in the SQL instead, e.g. `WHERE price = CAST(? AS DOUBLE)`, or, on a
database with other formats, convert it as shown above, e.g. `WHERE price = TO_NUMBER(?, '…')`. A
parameter inside `CAST` or `TO_NUMBER` must be text: the Value field sends text, but an expression may resolve to
a number, so convert it, e.g. `{{ String($json.price) }}`.

## Schema Explorer operations

Read-only queries against Exasol's `EXA_ALL_*` system catalog views, intended primarily for AI
agent database discovery (see [examples/README.md](../examples/README.md) Demo 4/5). Unlike the
Database operations above, these have no `Table`/Schema **write** target — Schema is used only to
scope the lookup.

### List Schemas

No fields beyond the standard ones. Returns one item per schema in the database.

### List Tables

- **Schema** – schema to list tables from.
- **Include Views** – default off. When enabled, views are unioned into the results alongside
  tables, each row tagged with a `type` of `"TABLE"` or `"VIEW"`.

### Describe Table

- **Schema**, **Table or View** – the table or view to describe (its picker includes views, unlike
  every other operation's Table field, which only offers tables).

Returns one item per column (`name`, `type`, `nullable`, `default`, `comment`), followed by one
summary item `{ constraints: [...] }`. A composite `PRIMARY KEY`/`FOREIGN KEY` that spans several
columns is collapsed into a single constraint object with a `columns` array, rather than one item
per column. Exasol's auto-generated `SYS_`-prefixed names (for constraints the user never
explicitly named) are reported as `name: null` rather than surfacing the internal identifier.
