# Skill reference

A **skill** is a directory of Markdown and optional supporting files that a runtime
can load for an Agent. A single machine keeps the content of managed skills on its
disk, a hosted deployment in the database; the database also holds a skill's identity,
metadata, ACL and content revision.

## Source kinds

Agent references have two forms:

- `managed`: a platform resource with a DB row, ACL and managed files directory;
- `project`: a name that the selected runtime discovers from the task worktree.

The Skill CRUD API manages only the first kind. Project skills are not platform
resources and have no DB row, owner or ACL.

## Layout

```
~/.agent-workflow/skills/<id>/
└── files/
    ├── SKILL.md
    ├── references/
    │   └── api.md
    ├── examples/
    │   └── example.ts
    └── README.md
```

`SKILL.md` is required. Supporting files are copied with the selected managed
skill so the runtime can read them. A directory named `.claude-plugin` is excluded
from the staged copy because plugins are a separate resource type and can declare
hooks, agents and MCP servers.

## File names

A file is named by its path inside the skill, such as `references/api.md`. One rule
holds for the file API, the page, ZIP archives, resource packages and fusion, on a single
machine and on a hosted deployment. The drafts of the Builder follow it too, but are
refused when a name is not in its stored form already, or is not plain ASCII.

- **Stored in one form.** `\` becomes `/`; `./`, doubled slashes and a slash at the
  end are dropped. `./a.md` is stored as `a.md`, `docs//b.md` and `docs\b.md` as
  `docs/b.md`. The answer to a read or a write gives the stored path.
- **Not allowed**: `..` as a step of the path (`a..b.md` is fine), a `/` or a drive
  letter at the start, a path that names no file, the character U+0000, a name of more
  than 255 bytes, a path of more than 1,024 bytes. Bytes are counted in UTF-8, where a
  Chinese character has three. The disk of a single machine may take less: on macOS the
  folder the skill lies in counts towards the 1,024, and on Windows no file name can hold
  `:`, `?` or `*`. Answer: 422 `skill-file-path-invalid`;
  `details.reason` is `parent`, `absolute`, `drive`, `empty`, `nul` or `too-long`. For
  U+0000 in a request the answer is 422 `text-nul-character` instead, with the name of the
  field, as everywhere in the API.
- **No clash with another file**: a file cannot take the name of a folder or lie below
  a file, and two names have to differ in more than upper/lower case or the way their
  letters are encoded. Answer: 409 `skill-file-path-conflict`; `details.existing` is the
  name that is already there. A folder is there as long as a file lies below it.
- **`SKILL.md` is not one of these files**, in any spelling (409 `skill-md-protected`).
  `POST /api/skills/:id/save` changes it.

A refused write leaves the skill as it was. In a ZIP archive only the skill with such a
name is left out; `..` or a leading `/` in any entry refuses the whole archive.

Older releases stored names that the rule no longer allows. They stay as they are: each
can be read, changed and deleted by exactly the name the file list shows, and the
skill's other files, its version history and its export work as before. Where a file and
a folder have the same name, deleting that name deletes the file first and the folder
the next time. An import applies the rule, so a package with a name that is not allowed
or clashes cannot be imported until the name is changed in the skill it was exported from.
Three things need such a name gone first, and say which file it is: an export where two
names differ only in `\` and `/` (409 `skill-file-path-conflict`), a fusion whose
workspace cannot hold the file (422 `fusion-workspace-path-invalid`), and a hosted run of
an agent with the skill, which does not take `\`, control characters or a folder called
`.crewstation` in a name.

## SKILL.md frontmatter

```yaml
---
name: lint
description: TypeScript lint rules…
---
# Body markdown
```

| Field | Type | Required | Notes |
| --- | --- | --- | --- |
| `name` | string | yes | Must match `^[a-z0-9][a-z0-9_-]*$` |
| `description` | string | yes | Shown in resource pickers |
| other keys | any YAML | no | Round-trip through `frontmatterExtra` |

## Runtime delivery

For OpenCode, selected managed skills are copied to the current runtime config at
`skills/<name>/`; OpenCode discovers project skills from the worktree normally.

For Claude Code, the platform:

- renders each managed skill into the system prompt with its attachment root and
  supporting-file list;
- temporarily projects the same sanitized directory into the disposable task
  worktree for native skill discovery, then removes only the directories it created;
- leaves machine and project skills available through Claude Code's normal discovery.

The projection is a compatibility mechanism, not an immutable snapshot or sandbox.
Changes to a managed skill after dispatch are still fenced by the platform's resource
revision checks before assembly.

## CRUD

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/skills` | list visible managed skills |
| GET | `/api/skills/:id` | read metadata |
| POST | `/api/skills` | create a managed skill and `SKILL.md` |
| GET | `/api/skills/:id/content` | read frontmatter, body and the OCC token |
| POST | `/api/skills/:id/save` | save description, frontmatter and body with the OCC token |
| GET | `/api/skills/:id/files` | recursively list files and folders |
| GET/PUT/DELETE | `/api/skills/:id/file?path=…` | read, write or delete a supporting file |
| DELETE | `/api/skills/:id` | delete when no Agent still references it |

`PUT /api/skills/:id` and `PUT /api/skills/:id/content` are retired and answer 410; use
`POST /api/skills/:id/save`.

External symlink-backed skills and the former import-external API remain removed.
