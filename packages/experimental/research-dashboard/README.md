---
description: "Optional DSH Web panel for external coding-agent tasks, attempts, and bounded artifact previews."
kind: "package-reference"
---

# @deepseek-ai/dsh-research-dashboard

## Summary

The research dashboard adds a global Web panel for work tracked by the external research state API. Select a task to inspect each attempt's assigned agent, code version, execution status, evaluation results, and artifact references.

## Use this package

Start the [research state service](../../../services/research-state/README.md) and forward its loopback port to the Mac when it runs remotely. From the fork's root, build DSH and launch Web with the research overlay. Set the operator token in the Mac Host process environment.

```sh
export DSH_RESEARCH_URL=http://127.0.0.1:8098
pnpm run build:artifacts
pnpm dsh web --patch packages/experimental/research-dashboard/cordis.source.patch.yml
```

Open Research tasks in the DSH sidebar. The list refreshes every 15 seconds while open. A running attempt with a heartbeat older than 90 seconds is marked overdue. It retains its recorded execution status. Open an artifact button to see its storage path and a bounded preview. The log preview reads the tail. The panel connects through an owner-only Host route and the operator token stays on the Host.

## Model Experience

The panel contributes no tools, prompts, or tokens to model requests.

## Known Limitations and Deferred Work

This version reads task and run records. Agent decision requests and multi-agent task assignment are deferred. Artifact previews require an accessible file in a store mounted by the state service. A reference remains visible when a preview is unavailable.
