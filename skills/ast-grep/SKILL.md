---
name: ast-grep
description: Search and rewrite code by its syntax tree with ast-grep (ast_grep_search, ast_grep_edit). Use for questions about code shape and for repo-wide mechanical refactors; plain grep stays better for text.
---

# ast-grep: code by shape

`ast_grep_search` finds code that has a given **syntax shape**; `ast_grep_edit` rewrites it in every
matching file. A pattern is ordinary code with **metavariables**:

| Metavariable | Matches                                            |
| ------------ | -------------------------------------------------- |
| `$A`         | exactly one node (an expression, an identifier...) |
| `$$$`        | any number of nodes (arguments, statements)        |
| `$$$ARGS`    | the same, captured as `ARGS` for the rewrite       |
| `$_`         | one node, not captured                             |

The same name twice must match the same code: `$A && $A()` finds `cb && cb()` but not `a && b()`.

## When to use which

- Text, names, comments, strings: `grep`.
- Shape (a call with these arguments, a missing `await`, a JSX prop, nested ifs): `ast_grep_search`.
- The same change in many places: `ast_grep_edit`. One place: the normal edit tool.

## Search examples

```json
{ "pattern": "console.log($$$ARGS)", "lang": "ts", "paths": ["src"] }
{ "pattern": "useEffect($F, [])", "lang": "tsx" }
{ "pattern": "fetch($URL)", "globs": ["!**/node_modules/**"], "limit": 50 }
{ "pattern": "except: $$$", "lang": "py" }
{ "pattern": "unwrap()", "lang": "rust", "strictness": "relaxed" }
```

## Rewrite: preview, then apply

1. Preview (writes nothing, returns a diff):

   ```json
   { "pattern": "console.log($$$ARGS)", "rewrite": "logger.info($$$ARGS)", "lang": "ts" }
   ```

2. Read the diff. If it is right, the same call with `"apply": true` writes it.

More rewrites:

```json
{ "pattern": "$A && $A()", "rewrite": "$A?.()", "lang": "ts" }
{ "pattern": "assertEquals($A, $B)", "rewrite": "assertEqual($A, $B)", "lang": "py" }
{ "pattern": "oldApi($$$ARGS)", "rewrite": "newApi($$$ARGS)", "paths": ["src", "test"] }
```

## When nothing matches

- A pattern matches a **whole node**: `env::var($X)` does not match `std::env::var($X)`; try both forms.
- Set `lang` when the file extension does not tell (`.js` with JSX: `tsx` or `jsx`).
- Absorb the rest with `$$$`: `function $F($$$) { $$$ }`.
- `strictness: "relaxed"` ignores comments and some trivia; `"ast"` ignores more.
- Zero matches is a normal answer, not an error.
