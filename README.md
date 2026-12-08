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

2. Register the stdio command once in your MCP client. Use an absolute entry-point path.

   ```sh
   node /absolute/path/to/agent-task-mcp/src/index.js
   ```

`examples/client.stdio.json` shows a common client format. Each client controls its configuration location and reviewer model. Clients start and close the stdio server; you do not need a separate background daemon. Server stdout contains only MCP messages.

No configuration file or per-project registration is required. The server resolves the current repository when a tool is called.

## Automatic project selection

Call `get_current_project` before submitting a task. It reports the repository path, selection source, execution mode, and available checks.

The server uses MCP client roots when available. If roots identify one repository, it selects that repository. Without roots, it uses the server's launch directory. A broad workspace root can use the launch directory to identify a nested repository.

For project A, the server selects A. For project B, it selects B. Each repository has separate task storage. A client that changes its roots can switch projects without restarting the server.

Client behavior matters. Some clients launch MCP processes outside the active project or expose several roots. In those cases, the calling agent can pass `project_path` to `get_current_project` or `submit_task`. This is a tool argument, not a project configuration file. The server reports missing or ambiguous context instead of guessing.

The selected path is the Git repository root. The executor still runs in a detached worktree created from that repository. Project selection does not change the original branch or switch execution to direct edits in the original directory.

Tests are detected from `package.json`, `Cargo.toml`, `go.mod`, `pytest.ini`, or pytest settings in `pyproject.toml`. Detection does not execute commands. Every project also has a `diff` check for whitespace errors. That check does not verify behavior. Dependencies are not installed automatically.

By default, state lives under `~/.local/state/agent-task-mcp/projects/<repository-hash>`. Each repository has its own `worktrees` and `private` directories.

## Optional global configuration

Use a global configuration file when you need a custom executor model or test commands. Copy `examples/config.example.json`, then pass `--config /absolute/path/to/config.json`. You can also set `AGENT_TASK_MCP_CONFIG`.

Set `projectDefaults.checks` to override automatic test detection across projects. Set `projectDefaults.protectedPaths` and `projectDefaults.forbiddenExtensions` to override artifact rules. An optional `projects` map retains explicit project registration for clients that need it; once a task is submitted for a registered project, follow-up task tools resolve it by `task_id` alone.

Relative configuration paths resolve against the configuration file. Keep `stateDir` outside target repositories. The repository must have an initial commit before task submission.

Without a configuration file, these environment variables provide optional global settings:

| Variable | Setting |
| --- | --- |
| `AGENT_TASK_MCP_STATE_DIR` | Persistent state directory |
| `AGENT_TASK_MCP_COMMAND` | Codex executable path |
| `AGENT_TASK_MCP_MODEL` | Default executor model ID |
| `AGENT_TASK_MCP_REASONING_EFFORT` | Default executor reasoning effort (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`) |
| `AGENT_TASK_MCP_PROFILE` | Executor Codex profile |

## Choose the executor model and thinking level

Set `executor.model` to the exact model ID accepted by your configured Codex provider. Set `executor.reasoningEffort` to `none`, `minimal`, `low`, `medium`, `high`, or `xhigh` to configure Codex's `model_reasoning_effort`. Set `executor.profile` to an existing Codex profile when needed. Omit any field to use the corresponding Codex default.

```json
{
  "executor": {
    "backend": "codex",
    "command": "codex",
    "model": "your-provider-model-id",
    "reasoningEffort": "high",
    "profile": "your-worker-profile"
  }
}
```

This fragment belongs inside the full server configuration. Callers can also override `model` and `reasoning_effort` per task in `submit_task`. The MCP protocol does not limit model names. The execution adapter still requires a model and API that Codex supports. Other execution adapters are not implemented yet.

Keep proxy addresses and credentials in the executor's existing configuration. Use a worker profile that does not register this bridge recursively.

## Tools

| Tool | Result | Changes state |
| --- | --- | --- |
| `get_current_project` | Active repository, selection source, and checks | Initializes project context |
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

Call `submit_task` with explicit requirements. The current project is selected automatically. Optional `model` and `reasoning_effort` (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`) arguments override the server's default executor settings for that task:

```json
{
  "model": "your-provider-model-id",
  "reasoning_effort": "high",
  "specification": {
    "goal": "Correct the returned result.",
    "requirements": [
      { "id": "R1", "target": "answer() returns 42." }
    ],
    "constraints": ["Preserve the public API."]
  }
}
```

Omit `model` or `reasoning_effort` to fall back independently to the configured executor defaults (or Codex defaults when unset). `submit_task` and `get_task_status` report the per-task `model` and `reasoning_effort` values (`null` when omitted).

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

Tasks and check state persist across restarts. Jobs from a stopped session become interrupted. Another active session keeps its task ownership. Private logs and task worktrees remain for local inspection; automatic retention cleanup is not implemented.

## Reviewer instructions

Use `examples/reviewer-instructions.md` in your MCP client. The instructions apply to any reviewer model. Allow normal source inspection, but deny direct access to `stateDir/private`.

For OpenCode v2, the local server configuration uses `mcp.servers`:

```json
{
  "mcp": {
    "servers": {
      "agent-task": {
        "type": "local",
        "command": ["node", "/absolute/path/to/agent-task-mcp/src/index.js"]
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
