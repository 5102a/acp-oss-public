/** Pure graph domain entry: no Runtime, storage, provider or Node.js builtin dependencies. */
export { applyPatch, validateGraph, compileGraph, analyzeImpact, type CompileOptions, type ValidateOptions } from "./graph.ts";
export type { ProjectGraph, GraphNode, GraphEdge, ContextLink, GraphPatch, GraphValidationResult, ExecutionSnapshot, ImpactAnalysis } from "@acp/contract";
