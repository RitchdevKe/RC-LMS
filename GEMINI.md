# User Workflow Preferences

## Implementation Plan & Proceed Button
- Whenever the user gives a task to think through, plan, design, or improve before implementing, ALWAYS present the request to proceed using an `implementation_plan.md` artifact in `<Artifact Directory Path>/implementation_plan.md` with:
  - `ArtifactMetadata.UserFacing = true`
  - `ArtifactMetadata.RequestFeedback = true`
  - A concise, specific `ArtifactMetadata.Summary` describing the plan.
- This ensures the UI renders the **Implementation Plan** card with the clickable **Proceed (Ctrl+Enter)** button instead of asking in plain text.
- If plan mode is active and blocks `write_file`, hand off via `exit_plan_mode` solely to write `<Artifact Directory Path>/implementation_plan.md` with `RequestFeedback: true` and stop without modifying project source files until the user clicks **Proceed**.

## Self-Contained Sub-Modules (Zero Cross-Submodule Jumps)
- Every sub-module in every portal MUST have its own distinct purpose and allow the user to complete all functionalities belonging to that sub-module **in place** (using inline forms, slide-over drawers, or modals).
- Clicking a button, card, pill, or feature inside one sub-module MUST NEVER switch the active sidebar route (`onNavigate`) to another sub-module. Users navigate between sub-modules exclusively via the sidebar menu.
- Never share identical JSX views across multiple sidebar sub-modules (e.g., `Make Payment` vs `Receipts`, `KYC Profile` vs `Documents` vs `Contracts`).
