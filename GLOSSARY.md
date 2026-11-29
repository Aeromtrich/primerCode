# PrimerCode

PrimerCode is a single-context coding assistant whose **Agent** coordinates model responses, project tools, permissions, and saved conversation history.

## Agent interaction

**Agent turn**:
A single user request and the sequence of model responses and **Tool results** needed to complete it.
_Avoid_: Request, task run

**Tool call**:
A model-issued request to invoke one named project capability with structured input.
_Avoid_: Function call, command

**Tool result**:
The structured outcome of a **Tool call**, including success or an error that the model can act on.
_Avoid_: Tool response, output

**Permission confirmation**:
The user's decision to allow a potentially state-changing **Tool call** for the current interaction or session.
_Avoid_: Authorization, approval policy

**Project root**:
The directory boundary within which PrimerCode's file tools resolve model-provided paths.
_Avoid_: Workspace, repository root
