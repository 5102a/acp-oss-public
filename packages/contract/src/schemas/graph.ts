import { CANVAS_EDGE_STYLES } from "../canvas-routing.ts";
import { CANVAS_LAYOUT_MODES } from "../canvas-layout.ts";
import { TimelineEditInput } from '../nodes/timeline.ts';
import { z } from "zod";

/**
 * ProjectGraph / GraphPatch / GraphRevision / ExecutionSnapshot (v0.3 Increment A).
 *
 * A ProjectGraph is the *editing* state of a project: nodes, ports, dependencies,
 * and a monotonically increasing revision. CanvasDocument holds view state only
 * (positions/ folding) and is NOT execution truth. Agents/Web may ONLY mutate the
 * graph through a typed GraphPatch; every successful patch mints a new GraphRevision
 * with optimistic locking. The GraphCompiler freezes a chosen revision into an
 * immutable ExecutionSnapshot; later graph edits never change a snapshot already
 * captured for a Run.
 *
 * First batch of node kinds is CLOSED: Material / Pipeline / StageGate /
 * Assembly / Delivery. No arbitrary script or generic DAG nodes.
 */

// ---------------------------------------------------------------------------
// Node / port vocabulary (closed)
// ---------------------------------------------------------------------------
export const NodeKind = z.enum(["material", "pipeline", "stage_gate", "assembly", "delivery", "workflow", "agent", "subject", "tool"]);
export type NodeKind = z.infer<typeof NodeKind>;

export const PortDirection = z.enum(["in", "out"]);
export type PortDirection = z.infer<typeof PortDirection>;

/** Semantic, provider-agnostic port data types. */
export const PortType = z.enum([
  "material.image",
  "material.video",
  "material.audio",
  "material.latent",
  "material.timeline",
  "material.subtitle",
  "material.subject",
  "material.report",
  "material.mask",
  "material.any",
  "scalar.text",
  "scalar.number",
]);
export type PortType = z.infer<typeof PortType>;

export const GraphPort = z
  .object({
    name: z.string().min(1),
    kind: PortType,
    direction: PortDirection,
    required: z.boolean().default(false),
  })
  .strict();
export type GraphPort = z.infer<typeof GraphPort>;

export const WorkflowIOBind = z.union([
  z.object({ kind: z.literal("widget"), node_id: z.number().int(), widget_index: z.number().int() }).strict(),
  z.object({ kind: z.literal("input"), node_id: z.number().int(), slot: z.number().int() }).strict(),
  z.object({ kind: z.literal("artifact"), node_id: z.number().int(), file_index: z.number().int().nonnegative().optional() }).strict(),
]);
export type WorkflowIOBind = z.infer<typeof WorkflowIOBind>;

export const WorkflowIOPort = z.object({
  port: z.string().min(1),
  label: z.string(),
  type: PortType,
  direction: PortDirection,
  required: z.boolean().default(false),
  advanced: z.boolean().default(false),
  bind: WorkflowIOBind,
  default: z.unknown().optional(),
}).strict();
export type WorkflowIOPort = z.infer<typeof WorkflowIOPort>;

export const WorkflowIOSchema = z.object({
  inputs: z.array(WorkflowIOPort),
  outputs: z.array(WorkflowIOPort),
}).strict();
export type WorkflowIOSchema = z.infer<typeof WorkflowIOSchema>;

/**
 * ComfyUI Workflow Document Schema and metadata
 */
export const WorkflowDocSchema = z
  .object({
    workflow_id: z.string().optional(),
    name: z.string().optional(),
    revision: z.number().int().optional(),
    doc: z.record(z.string(), z.unknown()).default({}),
    io_schema: WorkflowIOSchema.optional(),
    case_images: z.array(z.union([z.string(), z.record(z.string(), z.unknown())])).default([]),
    preview_nodes: z.array(z.string()).default([]),
  })
  .passthrough();
export type WorkflowDocSchema = z.infer<typeof WorkflowDocSchema>;
export const GateConfig = z
  .object({
    policy: z.enum(["auto_accept", "require_human", "require_quality_score"]).default("auto_accept"),
    min_quality_score: z.number().min(0).max(1).optional(),
  })
  .strict();
export type GateConfig = z.infer<typeof GateConfig>;

/**
 * GraphNode.params 约定（zod 对 params 保持宽松校验 record<string, unknown>）：
 *   kind="workflow": {
 *     workflow_id: string,
 *     io_schema: WorkflowIOSchema,
 *     instance_name?: string,
 *     backend?: "local" | "cloud",
 *     instance_overrides?: Record<string, unknown>
 *   }
 *   kind="agent": {
 *     agent_role: "director" | "writer" | "stylist" | "judge" | "browser",
 *     goal_template: string,
 *     judge_questions?: unknown[]
 *   }
 *
 * 端口模型契约：
 * workflow/agent 节点的 GraphNode.ports 是连线与校验的唯一事实；
 * workflow 节点的 ports 与 params.io_schema 中非 advanced 端口同名同类型一一对应；
 * params.io_schema 记录端口 ↔ ComfyUI 内层槽位与高级参数绑定的完整表。
 */
export const GraphNode = z
  .object({
    id: z.string().min(1),
    kind: NodeKind,
    title: z.string().min(1),
    /** pipeline node: semantic pipeline id (e.g. text-to-image). */
    pipeline_id: z.string().min(1).optional(),
    /** material node: bound material handle. */
    material_id: z.string().min(1).optional(),
    /** semantic execution profile; never a model path. */
    profile_ref: z.string().min(1).nullable().optional(),
    /** New-format identity and configuration; all three fields must appear together. */
    type_id: z.string().min(1).optional(),
    config_version: z.number().int().positive().optional(),
    config: z.record(z.string(), z.unknown()).optional(),
    params: z.record(z.string(), z.unknown()).default({}),
    ports: z.array(GraphPort).default([]),
    gate_config: GateConfig.optional(),
  })
  .strict()
  .superRefine((node, context) => {
    const present = [node.type_id, node.config_version, node.config].map((value) => value !== undefined);
    if (present.some(Boolean) && !present.every(Boolean)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["config"], message: "type_id, config_version and config must be set together" });
    }
  });
export type GraphNode = z.infer<typeof GraphNode>;

export const GraphEdge = z
  .object({
    id: z.string().min(1),
    from_node: z.string().min(1),
    from_port: z.string().min(1),
    to_node: z.string().min(1),
    to_port: z.string().min(1),
  })
  .strict();
export type GraphEdge = z.infer<typeof GraphEdge>;

/**
 * An optional resource reference offered to a node's Agent conversation.
 * It is not an execution input and never satisfies a required GraphPort.
 */
export const ContextLink = z
  .object({
    id: z.string().min(1),
    from_node: z.string().min(1),
    from_port: z.string().min(1),
    to_node: z.string().min(1),
  })
  .strict();
export type ContextLink = z.infer<typeof ContextLink>;

/**
 * View-only canvas state. Does NOT affect compilation or validation.
 * Now also carries the ComfyUI workflow.json document payload (view state only).
 */
const CanvasLayoutMode = z.enum(CANVAS_LAYOUT_MODES.map(mode => mode.value) as ["balanced", "horizontal", "vertical", "modules", "compact"]);
const CanvasLayoutPositions = z.record(z.string(), z.object({ x: z.number().finite(), y: z.number().finite(), width: z.number().finite().positive().optional(), height: z.number().finite().positive().optional() }).strict());
const CanvasEdgeStyle = z.enum(CANVAS_EDGE_STYLES.map(style => style.value) as ['orthogonal', 'rounded', 'bezier', 'straight']);
const CanvasRoutingFields = { edge_style: CanvasEdgeStyle.optional(), avoid_nodes: z.boolean().optional() };
const WorkflowCanvasView = z.object({ ...CanvasRoutingFields, layout_mode: CanvasLayoutMode.optional(), positions: CanvasLayoutPositions.optional() }).strict();

export const CanvasDocument = z
  .object({
    positions: z.record(z.string(), z.object({ x: z.number(), y: z.number(), width: z.number().positive().optional(), height: z.number().positive().optional() })).default({}),
    collapsed: z.array(z.string()).default([]),
    ...CanvasRoutingFields,
    layout_mode: CanvasLayoutMode.optional(),
    layout_auto: z.boolean().optional(),
    workflow_views: z.record(z.string(), WorkflowCanvasView).optional(),
    workflow: z.unknown().optional(),
  })
  .strict();
export type CanvasDocument = z.infer<typeof CanvasDocument>;

/** View writes use a revision independent from the executable graph revision. */
export const CanvasViewWriteInput = z
  .object({
    expected_view_revision: z.number().int().nonnegative().optional(),
    ...CanvasRoutingFields,
    layout_mode: CanvasLayoutMode.optional(),
    workflow_views: z.record(z.string(), WorkflowCanvasView).optional(),
    positions: z.record(z.string(), z.object({
      x: z.number().finite(), y: z.number().finite(),
      width: z.number().finite().positive().optional(),
      height: z.number().finite().positive().optional(),
    }).strict()).optional(),
    collapsed: z.array(z.string().min(1)).optional(),
    workflow: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export type CanvasViewWriteInput = z.infer<typeof CanvasViewWriteInput>;

export const CanvasPositionWriteInput = CanvasViewWriteInput.pick({
  expected_view_revision: true,
  positions: true,
}).required({ positions: true });
export type CanvasPositionWriteInput = z.infer<typeof CanvasPositionWriteInput>;

export const CanvasViewReadResult = z.object({
  revision: z.number().int().nonnegative(),
  view_revision: z.number().int().nonnegative(),
  doc: z.record(z.string(), z.unknown()),
}).strict();
export type CanvasViewReadResult = z.infer<typeof CanvasViewReadResult>;

export const CanvasViewSaveResult = z.object({
  revision: z.number().int().nonnegative(),
  view_revision: z.number().int().nonnegative(),
  saved: z.boolean(),
}).strict();
export type CanvasViewSaveResult = z.infer<typeof CanvasViewSaveResult>;

export const CanvasViewPositionsSaveResult = z.object({
  revision: z.number().int().nonnegative(),
  view_revision: z.number().int().nonnegative(),
  saved: z.number().int().nonnegative(),
}).strict();
export type CanvasViewPositionsSaveResult = z.infer<typeof CanvasViewPositionsSaveResult>;

/** Editable ComfyUI canvas workflow, revisioned independently from the canvas view. */
export const CanvasWorkflowReadResult = z.object({
  revision: z.number().int().nonnegative(),
  doc: z.record(z.string(), z.unknown()),
  source: z.enum(["document", "legacy", "empty"]),
}).strict();
export type CanvasWorkflowReadResult = z.infer<typeof CanvasWorkflowReadResult>;

export const CanvasWorkflowWriteInput = z.object({
  expected_revision: z.number().int().nonnegative(),
  doc: z.record(z.string(), z.unknown()),
}).strict();
export type CanvasWorkflowWriteInput = z.infer<typeof CanvasWorkflowWriteInput>;

export const CanvasWorkflowSaveResult = z.object({ revision: z.number().int().positive(), saved: z.literal(true) }).strict();
export type CanvasWorkflowSaveResult = z.infer<typeof CanvasWorkflowSaveResult>;

export const ProjectGraph = z
  .object({
    project_id: z.string().min(1),
    revision: z.number().int().nonnegative(),
    nodes: z.array(GraphNode).default([]),
    edges: z.array(GraphEdge).default([]),
    context_links: z.array(ContextLink).optional(),
    canvas: CanvasDocument.optional(),
  })
  .strict();
export type ProjectGraph = z.infer<typeof ProjectGraph>;

// ---------------------------------------------------------------------------
// GraphPatch: the ONLY mutation surface (typed, discriminated)
// ---------------------------------------------------------------------------
export const AddNodeOp = z.object({ op: z.literal("add_node"), node: GraphNode }).strict();
export const RemoveNodeOp = z.object({ op: z.literal("remove_node"), node_id: z.string().min(1) }).strict();
export const AddEdgeOp = z.object({ op: z.literal("add_edge"), edge: GraphEdge }).strict();
export const RemoveEdgeOp = z.object({ op: z.literal("remove_edge"), edge_id: z.string().min(1) }).strict();
export const AddContextLinkOp = z.object({ op: z.literal("add_context_link"), link: ContextLink }).strict();
export const RemoveContextLinkOp = z.object({ op: z.literal("remove_context_link"), link_id: z.string().min(1) }).strict();
export const SetMaterialOp = z.object({ op: z.literal("set_material"), node_id: z.string().min(1), material_id: z.string().min(1) }).strict();
export const RenameNodeOp = z.object({ op: z.literal("rename_node"), node_id: z.string().min(1), title: z.string().min(1) }).strict();
export const SetPortsOp = z.object({ op: z.literal("set_ports"), node_id: z.string().min(1), ports: z.array(GraphPort) }).strict();
export const SetNodeConfigOp = z.object({ op: z.literal("set_node_config"), node_id: z.string().min(1), type_id: z.string().min(1), config_version: z.literal(1), config: z.record(z.string(), z.unknown()) }).strict();
export const BindParamOp = z
  .object({ op: z.literal("bind_param"), node_id: z.string().min(1), param: z.string().min(1), value: z.unknown() })
  .strict();
export const UnbindParamOp = z
  .object({ op: z.literal("unbind_param"), node_id: z.string().min(1), param: z.string().min(1) })
  .strict();
export const SetGateOp = z
  .object({ op: z.literal("set_gate"), node_id: z.string().min(1), gate_config: GateConfig })
  .strict();

export const EditTimelineOp = z.object({ op: z.literal('edit_timeline'), node_id: z.string().min(1), edits: TimelineEditInput.shape.edits }).strict();

export const GraphPatchOp = z.discriminatedUnion("op", [
  AddNodeOp,
  RemoveNodeOp,
  AddEdgeOp,
  RemoveEdgeOp,
  AddContextLinkOp,
  RemoveContextLinkOp,
  SetMaterialOp,
  RenameNodeOp,
  SetPortsOp,
  SetNodeConfigOp,
  BindParamOp,
  EditTimelineOp,
  UnbindParamOp,
  SetGateOp,
]);
export type GraphPatchOp = z.infer<typeof GraphPatchOp>;

export const GraphPatch = z
  .object({
    /** Optimistic lock: caller must supply the revision it read. */
    base_revision: z.number().int().nonnegative(),
    ops: z.array(GraphPatchOp).min(1),
    note: z.string().optional(),
  })
  .strict();
export type GraphPatch = z.infer<typeof GraphPatch>;

export const GraphRevision = z
  .object({
    project_id: z.string().min(1),
    revision: z.number().int().nonnegative(),
    parent_revision: z.number().int().nullable(),
    graph: ProjectGraph,
    summary: z.string(),
    created_at: z.string().min(1),
  })
  .strict();
export type GraphRevision = z.infer<typeof GraphRevision>;

// ---------------------------------------------------------------------------
// Validation / compilation / impact
// ---------------------------------------------------------------------------
export const GraphIssue = z
  .object({
    severity: z.enum(["error", "warning"]),
    code: z.string().min(1),
    node_id: z.string().nullable(),
    message: z.string().min(1),
  })
  .strict();
export type GraphIssue = z.infer<typeof GraphIssue>;

export const GraphValidationResult = z
  .object({
    ok: z.boolean(),
    issues: z.array(GraphIssue),
  })
  .strict();
export type GraphValidationResult = z.infer<typeof GraphValidationResult>;

export const GraphBudget = z
  .object({
    max_cost: z.number().nonnegative().default(10),
    max_egress_mb: z.number().nonnegative().default(2048),
  })
  .strict();
export type GraphBudget = z.infer<typeof GraphBudget>;

/** One compiled, frozen node inside an immutable ExecutionSnapshot. */
export const CompiledGraphNode = z
  .object({
    node_id: z.string().min(1),
    kind: NodeKind,
    pipeline_id: z.string().nullable(),
    profile_ref: z.string().nullable(),
    params: z.record(z.string(), z.unknown()),
    depends_on: z.array(z.string()),
    input_material_sha256: z.record(z.string(), z.string()),
  })
  .strict();
export type CompiledGraphNode = z.infer<typeof CompiledGraphNode>;

/**
 * Immutable ExecutionSnapshot. The content_hash is a deterministic SHA-256 over
 * the canonical (sorted) compiled node set; compiling the SAME graph revision
 * twice MUST produce the SAME content_hash.
 */
export const ExecutionSnapshot = z
  .object({
    snapshot_id: z.string().min(1),
    project_id: z.string().min(1),
    graph_revision: z.number().int().nonnegative(),
    nodes: z.array(CompiledGraphNode),
    /** node_id -> upstream node_ids it depends on. */
    dependencies: z.record(z.string(), z.array(z.string())),
    /** Available Agent references, frozen without making them execution dependencies. */
    context_links: z.array(ContextLink).optional(),
    budget: GraphBudget,
    acceptance_policy: z.record(z.string(), z.unknown()),
    content_hash: z.string().min(1),
    created_at: z.string().min(1),
  })
  .strict();
export type ExecutionSnapshot = z.infer<typeof ExecutionSnapshot>;

export const GraphCompileResult = z
  .object({
    snapshot: ExecutionSnapshot,
    validation: GraphValidationResult,
  })
  .strict();
export type GraphCompileResult = z.infer<typeof GraphCompileResult>;

export const ImpactAnalysis = z
  .object({
    changed_node_ids: z.array(z.string()),
    /** Nodes whose cached results are invalidated by the change (downstream). */
    invalidated_node_ids: z.array(z.string()),
    /** Nodes whose cached results can still be reused (not downstream of change). */
    reusable_node_ids: z.array(z.string()),
  })
  .strict();
export type ImpactAnalysis = z.infer<typeof ImpactAnalysis>;
