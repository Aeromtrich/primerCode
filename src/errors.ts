import { Schema } from "effect"

export class ModelError extends Schema.TaggedError<ModelError>()("ModelError", {
  message: Schema.String,
}) {}

export class SessionError extends Schema.TaggedError<SessionError>()("SessionError", {
  message: Schema.String,
}) {}

export class ToolInputError extends Schema.TaggedError<ToolInputError>()("ToolInputError", {
  code: Schema.String,
  message: Schema.String,
}) {}

export class ToolExecutionError extends Schema.TaggedError<ToolExecutionError>()("ToolExecutionError", {
  code: Schema.String,
  message: Schema.String,
}) {}

export class PermissionDenied extends Schema.TaggedError<PermissionDenied>()("PermissionDenied", {
  message: Schema.String,
}) {}

export class LoopLimitExceeded extends Schema.TaggedError<LoopLimitExceeded>()("LoopLimitExceeded", {
  message: Schema.String,
}) {}

export class InvalidStopReason extends Schema.TaggedError<InvalidStopReason>()("InvalidStopReason", {
  message: Schema.String,
}) {}

export type AgentError = ModelError | SessionError | LoopLimitExceeded | InvalidStopReason

export type ToolFailure = ToolInputError | ToolExecutionError | PermissionDenied
