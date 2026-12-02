# Check schema changes against ADRs

`vizier check-diff` is a local, deterministic check for a repository's versioned
JSON schemas. It cites the applicable ADR from Git in each finding. It uses
neither a model nor a Vizier account. The command is available from the
`@agenda-intelligence/vizier-mcp-proxy` package when built from source.

## Configure a repository

Commit `.vizier/adr-policy.json` with paths relative to the repository root:

```json
{
  "version": 1,
  "schemaDirectory": "schemas/v1",
  "mirrorDirectory": "src/agenda_intelligence/data/schemas/v1",
  "compatibilityAdr": "docs/adr/0003-v1-compatibility-policy.md",
  "mirrorAdr": "docs/adr/0001-top-level-assets-are-authoring-sources.md"
}
```

The command pairs changed `*.schema.json` files by relative path. It checks
removal of a schema, removal of a declared required property, newly required
properties, removed enum values, and byte equality with the packaged mirror.
The compatibility checks walk the root object, nested `properties` and
`items`. Other JSON Schema constructs such as references, combinators and
changes to numeric ranges need separate validation.

## Check a committed change

```sh
vizier check-diff --base origin/main --head HEAD --json
```

The base and head are compared directly. In pull request CI, check the
synthetic merge commit against the pull request's base SHA. The policy and ADR
text come from the base commit so a proposed change cannot alter the checks it
receives. Use an explicit `--policy <file>` only to try an operator-owned
policy before committing it. The referenced ADRs still come from the base.

Exit codes are `0` for passed checks, `1` for a compatibility or mirror
finding, and `2` if the check could not run. JSON output includes the file,
rule code, ADR path and excerpt, and a JSON Pointer where applicable.

## Preview an edit in Codex

Use `vizier check-diff --codex-hook` as a [Codex PreToolUse hook](https://learn.chatgpt.com/docs/hooks#pretooluse)
with matcher `^apply_patch$`. The hook uses the committed policy at the
checkout's HEAD, previews relevant text edits in memory, and returns ADR
guidance to Codex. It is advisory. When an edit cannot be previewed, such as a
move or an ambiguous hunk, the guidance points to the final-diff check in CI.
Mirror parity is checked on the final diff so source and mirror edits can
occur in separate tool calls.
