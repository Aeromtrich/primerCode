# Effect at the Agent orchestration boundary

PrimerCode uses Effect for the Agent's typed stream, orchestration, cancellation, and dependency injection while keeping the Anthropic SDK, filesystem, subprocess, SessionStore, permissions, and logger behind small adapters. This preserves the existing CLI and storage boundaries while making the Agent loop testable without real model requests.
