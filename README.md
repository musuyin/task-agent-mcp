# Agent task MCP

Agent task MCP runs implementation tasks in separate Git worktrees. It withholds the executor task list until an independent reviewer records an acceptance report.

The MCP client selects the reviewer model. The server configuration selects the executor model. Tool names and report fields do not depend on a model vendor or client. The first execution adapter uses `codex exec`.

## Review sequence

```mermaid
flowchart LR
  User[User] <--> Reviewer[Reviewer in any MCP client]
  Reviewer -->|Specification| Server[Agent task MCP]
  Server --> Executor[Configured executor]
  Executor --> Code[Task worktree]
  Executor --> Private[Private logs and task list]
  Code -->|Source inspection| Reviewer
  Reviewer -->|Configured checks| Server
  Server -->|Independent check results| Reviewer
  Reviewer -->|Frozen acceptance report| Server
  Server -->|Delayed task-list disclosure| Reviewer
```

The reviewer inspects source code and runs checks before reading the executor task list. Acceptance records an assessment. It does not imply that the code passes.

## Install and configure

Requirements: Node.js 22 or later, Git, and an authenticated Codex CLI.

1. Install the dependencies:

   ```sh
   npm ci --ignore-scripts
   ```

2. Copy `examples/config.example.json` to `config.local.json`.
3. Set the registered repository path and its acceptance commands. The repository must have an initial commit.
4. Set `stateDir` outside every registered repository. Relative paths resolve against the configuration file.
5. Register the stdio command in your MCP client. Use absolute paths for the entry point and configuration file.

   ```sh
   node /absolute/path/to/agent-task-mcp/src/index.js --config /absolute/path/to/agent-task-mcp/config.local.json
   ```

`examples/client.stdio.json` shows a common client format. Each client controls its configuration location and reviewer model. Clients start the stdio server; you do not need a separate background daemon. Server stdout contains only MCP messages.

You can also set `AGENT_TASK_MCP_CONFIG` instead of passing `--config`.

## Choose the executor model

Set `executor.model` to the exact model ID accepted by your configured Codex provider. Set `executor.profile` to an existing Codex profile when needed. Omit either field to use the corresponding Codex default.

```json
{
  "executor": {
    "backend": "codex",
    "command": "codex",
    "model": "your-provider-model-id",
    "profile": "your-worker-profile"
  }
}
```

This fragment belongs inside the full server configuration. The MCP protocol does not limit model names. The execution adapter still requires a model and API that Codex supports. Other execution adapters are not implemented yet.

Keep proxy addresses and credentials in the executor's existing configuration. Use a worker profile that does not register this bridge recursively.

## Tools

| Tool | Result | Changes state |
| --- | --- | --- |
| `submit_task` | Task ID, status, and frozen specification | Starts implementation |
| `get_task_status` | Status, original requirements, and available checks | No |
| `get_code_changes` | Current revision, worktree path, and changed file paths | No |
| `read_code` | Text source content and revision | No |
| `run_checks` | Independent check-run ID | Starts checks |
| `get_check_results` | Exit codes and bounded independent output | No |
| `record_acceptance` | Immutable requirement findings and check references | Unlocks task list |
| `get_task_list` | Executor claims and the recorded acceptance report | Records disclosure |

No tool reads raw executor logs, final messages, arbitrary private paths, or MCP resources. A request for the task list before acceptance returns `TASK_LIST_LOCKED`.

## Submit a task

Call `submit_task` with a registered project and explicit requirements:

```json
{
  "project": "my-project",
  "specification": {
    "goal": "Correct the returned result.",
    "requirements": [
      { "id": "R1", "target": "answer() returns 42." }
    ],
    "constraints": ["Preserve the public API."]
  }
}
```

The server starts from the repository's committed `HEAD`. It preserves uncommitted changes in the original repository. Commit the intended baseline before submission. The worktree is detached; implementation does not change the original branch. The server does not merge or push code.

One implementation task runs at a time. Tool calls return immediately while implementation or checks run. Poll the status to continue.

## Record independent acceptance

1. Read the actual source against the original requirements.
2. Run every configured check. Check commands come from the server configuration, not the model.
3. Read the check results and assess each requirement.
4. Pass the current revision, completed check-run IDs, and requirement findings to `record_acceptance`.

```json
{
  "task_id": "TASK_UUID",
  "report": {
    "revision": "CURRENT_SHA256_REVISION",
    "check_run_ids": ["CHECK_RUN_UUID"],
    "findings": [
      {
        "requirement_id": "R1",
        "verdict": "met",
        "evidence": "Source inspection and the independent check confirm the expected result."
      }
    ]
  }
}
```

The identifiers above are placeholders. Verdicts are `met`, `not_met`, and `not_verified`. Failing checks permit a recorded failed review. They do not permit an all-met verdict. Checks that modify source require another review and check run against the new revision.

After recording acceptance, call `get_task_list`. The server labels the list as `executor_claims`. Compare it with the frozen findings. The server blocks disclosure if source changes after acceptance. A disclosed task list cannot be removed from a model's context; start a fresh task and review context for another independent assessment.

## Artifact rules

The executor returns only task items with IDs, requirement references, concise actions, file paths, and `done` or `not_done` status. The output schema excludes rationale and narrative reports. These statuses remain executor claims.

By default, the server rejects changes to `.md`, `.mdx`, `.rst`, `.adoc`, `AGENTS.md`, and `.gitignore`. New or modified explanation documents move to private storage. Existing documents are restored from the task baseline. Unchanged project documents remain readable.

Set `protectedPaths` to preserve acceptance files. Each entry matches an exact relative path, or a directory prefix ending in `/`. For example, use `tests/acceptance/` or `scripts/acceptance-test.js`. Protected source code remains readable when a task violates the rule.

The checks execute the configured commands in the task worktree. They do not automatically install dependencies. Protect the acceptance files you rely on. Process reruns alone do not establish that modified tests remain valid.

Artifact rules and revision hashes cover tracked files and untracked files that Git does not ignore. They do not inspect ignored output directories. Rules classify paths and extensions; they do not classify the meaning of source comments or arbitrary JSON files.

## Storage and access limits

```text
stateDir/
  worktrees/TASK_ID/                 # Reviewable source
  private/TASK_ID/
    specification.json
    output_schema.json
    raw_stream.jsonl
    stderr.log
    raw_final.json
    rejected_documents/
    checks/CHECK_RUN_ID/
    state.json                       # Task list and acceptance record
```

The private directory uses owner-only permissions. The server returns independent check output separately from executor output. Check output and source content remain untrusted data.

**This server enforces an MCP disclosure boundary, not operating-system isolation.** A client with direct filesystem or shell access can read files under the same user account. Configure the client's permissions to deny private storage. Use separate runtime accounts or a sandbox with separate mounts when you need an operating-system boundary.

`read_code` rejects path traversal, Git metadata, symlink reads, binary files, and files larger than 2 MB. Revision hashes include binary assets without exposing their contents. Submodules are not supported in this version.

The server validates report structure, requirement coverage, check execution, and revision consistency. It cannot prove that a reviewer independently reasoned about the code or that a written evidence statement is correct. It does not recover private model reasoning.

Tasks and check state persist across restarts. Running jobs become interrupted after restart. Private logs and task worktrees remain for local inspection; automatic retention cleanup is not implemented.

## Reviewer instructions

Use `examples/reviewer-instructions.md` in your MCP client. The instructions apply to any reviewer model. Allow normal source inspection, but deny direct access to `stateDir/private`.

For OpenCode v2, the local server configuration uses `mcp.servers`:

```json
{
  "mcp": {
    "servers": {
      "agent-task": {
        "type": "local",
        "command": ["node", "/absolute/path/to/agent-task-mcp/src/index.js", "--config", "/absolute/path/to/agent-task-mcp/config.local.json"]
      }
    }
  }
}
```

Client permission formats differ. For OpenCode v2, deny `read` and `external_directory` on the absolute private path. Shell or other tools can bypass a read-only rule; disable them or use runtime isolation for a strict boundary. Source can remain readable through `read_code` and permitted client tools.

## Verify the server

```sh
npm run check
npm test
```

Tests use temporary Git repositories and fixture executors. They exercise real local checks, MCP calls, and process capture. They do not call a paid model or require proxy credentials.
