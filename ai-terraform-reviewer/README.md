# ai-terraform-reviewer

A Node.js 22 (ESM) CLI that summarizes infrastructure plans with Claude (or OpenAI) for a change advisory board, and optionally posts the summary as a comment on a Bitbucket Cloud pull request.

It understands:

- **Terraform** – `terraform show -json plan.tfplan` output
- **CloudFormation / CDK** – `aws cloudformation describe-change-set` output

The model never sees the raw plan. The plan is parsed into stats and per-resource deltas first; counts come only from those stats, sensitive values are redacted, and no-ops are dropped.

## Quick start

```bash
npm install
cp .env.example .env            # add ANTHROPIC_API_KEY

terraform plan -out=plan.tfplan
terraform show -json plan.tfplan > plan.json
terraform show -no-color plan.tfplan > plan.txt      # optional readable diff

node src/cli.js review --plan-file plan.json --diff-file plan.txt
```

CloudFormation:

```bash
aws cloudformation describe-change-set --stack-name app --change-set-name release > changeset.json
cdk diff --no-color > diff.txt 2>&1                    # optional readable diff

node src/cli.js review --plan-file changeset.json --diff-file diff.txt
```

Post to a pull request:

```bash
node src/cli.js review --plan-file plan.json --diff-file plan.txt \
  --tfsec-file tfsec.json -o console,bitbucket -w my-workspace -r my-repo -p 123
```

After applying, post an apply summary:

```bash
terraform apply -no-color plan.tfplan | tee apply.txt
node src/cli.js review --plan-file plan.json --summary-type apply --apply-file apply.txt \
  -o bitbucket -w my-workspace -r my-repo -p 123
```

## CLI

`node src/cli.js review [options]` — exit code `0` on success, `1` on any error.

| Option | Description |
| --- | --- |
| `--plan-file <path>` | **Required.** `terraform show -json` or `describe-change-set` output |
| `--plan-format <fmt>` | `terraform`, `cfn-changeset` or `auto` (default). `auto`: JSON with `resource_changes` → terraform; with `Changes` or `ChangeSetName` → cfn |
| `--summary-type <type>` | `plan` (default) or `apply` |
| `--diff-file <path>` | Readable `terraform show` / `cdk diff` output (preferred source of exact deltas) |
| `--apply-file <path>` | Apply output; adds an **Apply Result** section |
| `--tfsec-file <path>` | tfsec JSON report |
| `-w, --workspace` | Bitbucket workspace (or `BITBUCKET_WORKSPACE`) |
| `-r, --repo` | Bitbucket repository slug |
| `-p, --pr <int>` | Pull request id |
| `-o, --output` | Comma-separated: `console` (default), `file`, `bitbucket` |
| `-f, --output-file` | Output file for `file`. Default `tf-summary-<ws>-<repo>-pr<id>.md`, or `tf-summary-local.md` |

`-w/-r/-p` and Bitbucket credentials are required **only** when `-o` includes `bitbucket`. If they are supplied anyway, the PR title, branches and description are fetched as extra context (a failure there is logged and ignored).

## Configuration (`.env`)

| Variable | Default | Notes |
| --- | --- | --- |
| `LLM_PROVIDER` | `anthropic` | `anthropic` or `openai` |
| `LLM_TEMPERATURE` | `0` | Clamped to 0–1 |
| `ANTHROPIC_API_KEY` | | |
| `ANTHROPIC_MODEL` | `claude-haiku-4-5-20251001` | |
| `ANTHROPIC_MAX_TOKENS` | `16384` | A warning is logged if the reply stops at `max_tokens` |
| `ANTHROPIC_PROMPT_CACHE_ENABLED` | `true` | Sends the system prompt with `cache_control: ephemeral` |
| `OPENAI_API_KEY` | | |
| `OPENAI_MODEL` | `gpt-4.1-mini` | |
| `OPENAI_MAX_TOKENS` | `16384` | |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | Any OpenAI-compatible `/chat/completions` endpoint |
| `BITBUCKET_USERNAME` | | Basic auth user |
| `BITBUCKET_API_TOKEN` | | Basic auth token (needs pull request write scope) |
| `BITBUCKET_WORKSPACE` | | Default for `-w` |
| `LOG_LEVEL` | `info` | Logs go to stderr; the summary goes to stdout |

LLM calls retry twice and Bitbucket calls three times (exponential backoff with jitter on 429, 5xx, 529/overloaded and network errors). Both have a 120 s timeout.

## Per-repo rules: `.tf-review.json`

An optional file in the working directory, merged over these defaults:

```json
{
  "ignore_paths": [],
  "critical_resource_types": [],
  "custom_instructions": null,
  "provider": null,
  "model": null
}
```

- `ignore_paths` — resource addresses (Terraform) or logical IDs (CFN) to skip. Globs: `*` matches any characters **including dots**, and the pattern is anchored, e.g. `aws_cloudwatch_log_group.*`, `module.legacy*`.
- `critical_resource_types` — extra types to treat as stateful (globs allowed), e.g. `["aws_lambda_function"]`.
- `custom_instructions` — appended to the system prompt.
- `provider` / `model` — override `LLM_PROVIDER` / the provider's model for this repo.

## How it works

1. **Parse** (`src/plan.js`, `src/cfnChangeset.js`). Every change is bucketed into create / update / delete / replace / noop. Stateful resources (RDS, DynamoDB, S3, EBS, KMS, …) that are deleted or replaced are flagged as **high-risk**. Top-level before/after deltas are kept (each value cut to 2000 chars). Values marked sensitive in the plan are replaced with `(sensitive value)`.
2. **tfsec** (`src/tfsec.js`). `CRITICAL`/`HIGH` → critical, `MEDIUM` → warning, `LOW` → suggestion. For Terraform, findings under `terraform/modules/<key>/` are dropped unless `<key>` is a module touched by the plan (`module.a.module.b["x"]` → `a.b`); they are reported as a count only. With no tfsec file the model is told explicitly that scan results are unavailable and must not invent findings. The key match is exact against the full dotted key.
3. **Prompt budget** (`src/promptBudget.js`). Input is capped at 180,000 tokens (estimated as chars ÷ 3.5). The first level that fits is used:

   | Level | Values | Diff | Apply | tfsec | PR description |
   | --- | --- | --- | --- | --- | --- |
   | `full` | 1500 chars | 40k chars | 20k | 100 | yes |
   | `compact-values` | 400 | 20k | 8k | 25 | no |
   | `relevant-diff` | 400 | 12k, filtered to relevant lines ±8 lines of context | none | 25 | no |
   | `structured-only` | names only | none | none | none | no |
   | hard truncate | | | | | |

   Every level except `full` adds a compact-output instruction to the system prompt, and anything dropped is named in the prompt so the model does not guess at it.
4. **Summarize** (`src/llm.js`) — Anthropic `messages.create`, or OpenAI-compatible `/chat/completions`, normalized to one shape. A wrapping code fence in the reply is stripped.
5. **Deliver** (`src/output.js`, `src/bitbucket.js`) — console (coloured: 🔴 red, 🟡 yellow, 🟢 green), file, and/or a Bitbucket comment (`POST /2.0/repositories/{ws}/{repo}/pullrequests/{id}/comments`) headed `## AI Plan Summary` or `## AI Apply Summary`.

The summary follows a fixed layout: counts line, one table per non-empty bucket (Add / Change / Destroy), Permissions and Security Changes, Operational Impact, Replacement and Destruction Analysis, Overall Risk Assessment, Warnings and Uncertainties, Recommended Post-Deployment Validation, Apply Result (apply output only), and a final context line.

## Docker

```bash
docker build -t ai-terraform-reviewer .
docker run --rm --env-file .env -v "$PWD:/work" -w /work ai-terraform-reviewer \
  review --plan-file plan.json -o console
```

The image runs as the non-root `node` user under `dumb-init`. Mounting your working directory lets the CLI read the plan files and `.tf-review.json`, and write the output file.

## Bitbucket CI example

```yaml
pipelines:
  pull-requests:
    '**':
      - step:
          name: AI plan summary
          image: node:22-alpine
          script:
            - terraform init && terraform plan -out=plan.tfplan
            - terraform show -json plan.tfplan > plan.json
            - terraform show -no-color plan.tfplan > plan.txt
            - npm ci --omit=dev
            - node src/cli.js review --plan-file plan.json --diff-file plan.txt
                -o bitbucket -w "$BITBUCKET_WORKSPACE" -r "$BITBUCKET_REPO_SLUG" -p "$BITBUCKET_PR_ID"
```

Store `ANTHROPIC_API_KEY`, `BITBUCKET_USERNAME` and `BITBUCKET_API_TOKEN` as secured repository variables.

## Tests

```bash
npm test        # node --test
```

Parsers, tfsec scoping, the prompt budget ladder, the LLM/Bitbucket clients (stubbed), console rendering, and the CLI end to end against a local stub of the Anthropic and OpenAI APIs. No network or API keys are needed.

## Notes

- `ignore_paths` filters the parsed plan, not the readable diff or apply output. The prompt tells the model not to report on ignored resources, but it can still see them in those files.
- Summaries are generated from the plan data; treat them as a review aid, not a substitute for reading the plan.
- Plan JSON can contain secrets. Sensitive attributes flagged by Terraform are redacted before anything is sent to the model or posted, but values that are not flagged sensitive are sent as-is.
