# GitHub issue tracker

Use GitHub Issues for specs and tickets in `sptmru/personal-phone-assistant`, the repository configured as `origin`. Pass `--repo sptmru/personal-phone-assistant` to `gh issue` and `gh pr` commands. Use full repository paths with `gh api`.

## Issue operations

- Publish a spec or ticket with `gh issue create --title "..." --body-file <file>`.
- Fetch a ticket with `gh issue view <number> --json number,title,body,labels,comments`.
- List tickets with `gh issue list --state open`, adding `--label` as needed.
- Apply or remove labels with `gh issue edit <number> --add-label <label>` or `--remove-label <label>`.
- Record an outcome with `gh issue comment <number> --body-file <file>`, then close the issue with `gh issue close <number>` when appropriate.

## Sub-issues and dependencies

Use native GitHub relationships. In the paths below, `<repo>` is `sptmru/personal-phone-assistant`.

- Add a sub-issue with `gh api --method POST repos/<repo>/issues/<parent>/sub_issues -F sub_issue_id=<child-id>`.
- Add a blocker with `gh api --method POST repos/<repo>/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-id>`.
- Get the numeric database ID for `child-id` or `blocker-id` with `gh api repos/<repo>/issues/<number> --jq .id`.
- List open blockers with `gh api --paginate repos/<repo>/issues/<number>/dependencies/blocked_by --jq '.[] | select(.state == "open") | .number'`. An empty result after a successful request means the issue is unblocked.
- If the tracker lacks native relationships, use `Part of #<parent>` or `Blocked by: #<blocker>` in the issue body.

## Pull requests as a triage surface

**PRs as a request surface: no.** Set this to `yes` to include external pull requests in triage. When enabled, use the same labels and states through the corresponding `gh pr` commands.

## Wayfinding

- Store the map in an issue labelled `wayfinder:map`. Link tickets as sub-issues and label them `wayfinder:<type>`.
- List children in map order via `gh api --paginate repos/<repo>/issues/<map>/sub_issues`. Pick the first open, unassigned child with zero open blockers.
- Claim it with `gh issue edit <number> --add-assignee @me`. After resolving it, record the outcome, close the ticket, and link it from the map's `Decisions so far` section.
