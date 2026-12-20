import type { PipelineId } from "@acp/contract";
import type { AdapterCapabilities, AdapterHealth, ExecutionAdapter } from "@acp/sdk";

export type RoutingPolicy = "local_first" | "cloud_only" | "cost_optimized" | "mock_only";

export interface RouteRequest {
  pipeline: PipelineId;
  policy?: RoutingPolicy;
  preferredAdapter?: string;
  inputs?: Record<string, unknown>;
}

export interface RouteDecision {
  adapter: ExecutionAdapter;
  policy: RoutingPolicy;
  pipeline: PipelineId;
  reason: string;
  fallbackNotes?: string[];
  health?: AdapterHealth;
}

const MIN_LOCAL_VRAM_MB = 3000;

export class BackendRouter {
  private readonly adapters = new Map<string, ExecutionAdapter>();

  constructor(adapters: ExecutionAdapter[] = []) {
    for (const adapter of adapters) {
      this.registerAdapter(adapter);
    }
  }

  registerAdapter(adapter: ExecutionAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  unregisterAdapter(adapterId: string): boolean {
    return this.adapters.delete(adapterId);
  }

  getAdapter(adapterId: string): ExecutionAdapter | undefined {
    return this.adapters.get(adapterId);
  }

  listAdapters(): ExecutionAdapter[] {
    return Array.from(this.adapters.values());
  }

  /** Synchronous selection for Runtime planning and execution with a fixed backend. */
  selectConfigured(pipeline: PipelineId, adapterId: string): ExecutionAdapter {
    const adapter = this.adapters.get(adapterId);
    if (!adapter || !this.supportsPipeline(adapter, pipeline)) {
      throw new Error(`Adapter "${adapterId}" is unavailable for pipeline "${pipeline}"`);
    }
    return adapter;
  }

  private getExecutionMode(adapter: ExecutionAdapter): "local" | "cloud" | "mock" {
    if (adapter.capabilities?.executionMode) {
      return adapter.capabilities.executionMode;
    }
    if (adapter.id === "mock") return "mock";
    if (adapter.id === "comfyui") return "local";
    if (adapter.id.includes("cloud") || adapter.id.includes("runninghub")) return "cloud";
    return "local";
  }

  private supportsPipeline(adapter: ExecutionAdapter, pipeline: PipelineId): boolean {
    const pipelines = adapter.capabilities?.supportedPipelines ?? adapter.supportedPipelines;
    return pipelines.includes(pipeline);
  }

  private async checkAdapterHealth(adapter: ExecutionAdapter): Promise<AdapterHealth> {
    if (typeof adapter.health === "function") {
      try {
        return await adapter.health();
      } catch (err: any) {
        return {
          ok: false,
          status: 500,
          backendId: adapter.id,
          error: err?.message ?? String(err),
        };
      }
    }
    return {
      ok: true,
      status: 200,
      backendId: adapter.id,
    };
  }

  async resolve(req: RouteRequest): Promise<RouteDecision> {
    const policy: RoutingPolicy = req.policy ?? "local_first";
    const pipeline = req.pipeline;
    const fallbackNotes: string[] = [];

    // Filter candidate adapters supporting the pipeline
    const candidates = Array.from(this.adapters.values()).filter((ad) =>
      this.supportsPipeline(ad, pipeline),
    );

    if (candidates.length === 0) {
      throw new Error(`No adapter found supporting pipeline "${pipeline}"`);
    }

    const mockAdapter = candidates.find((ad) => this.getExecutionMode(ad) === "mock");
    const localAdapters = candidates.filter((ad) => this.getExecutionMode(ad) === "local");
    const cloudAdapters = candidates.filter((ad) => this.getExecutionMode(ad) === "cloud");

    // An explicit backend is a hard constraint, never a hint to fall back to mock.
    if (req.preferredAdapter) {
      const preferred = candidates.find((ad) => ad.id === req.preferredAdapter);
      if (preferred) {
        const health = await this.checkAdapterHealth(preferred);
        if (health.ok) {
          return {
            adapter: preferred,
            policy,
            pipeline,
            reason: `Preferred adapter "${preferred.id}" selected and healthy`,
            health,
          };
        }
        throw new Error(`Preferred adapter "${preferred.id}" is unhealthy: ${health.error ?? "status " + health.status}`);
      } else {
        throw new Error(`Preferred adapter "${req.preferredAdapter}" not available or does not support pipeline "${pipeline}"`);
      }
    }

    // 1. mock_only
    if (policy === "mock_only") {
      if (mockAdapter) {
        const health = await this.checkAdapterHealth(mockAdapter);
        if (!health.ok) throw new Error(`Mock adapter "${mockAdapter.id}" is unhealthy`);
        return {
          adapter: mockAdapter,
          policy,
          pipeline,
          reason: "Policy mock_only matched mock adapter",
          fallbackNotes: fallbackNotes.length > 0 ? fallbackNotes : undefined,
          health,
        };
      }
      throw new Error(`Policy mock_only requested but no mock adapter supports pipeline "${pipeline}"`);
    }

    // Helper: find healthy cloud adapter
    const findHealthyCloud = async (): Promise<{ adapter: ExecutionAdapter; health: AdapterHealth } | undefined> => {
      for (const cloud of cloudAdapters) {
        const health = await this.checkAdapterHealth(cloud);
        if (health.ok) {
          return { adapter: cloud, health };
        }
        fallbackNotes.push(`Cloud adapter "${cloud.id}" unhealthy: ${health.error ?? "status " + health.status}`);
      }
      return undefined;
    };

    // Helper: find healthy local adapter with VRAM check
    const evalLocalAdapters = async () => {
      for (const local of localAdapters) {
        const health = await this.checkAdapterHealth(local);
        if (!health.ok) {
          fallbackNotes.push(`Local adapter "${local.id}" unhealthy: ${health.error ?? "status " + health.status}`);
          continue;
        }

        // Check VRAM if available
        if (typeof health.vramFreeMb === "number" && health.vramFreeMb < MIN_LOCAL_VRAM_MB) {
          fallbackNotes.push(
            `Local adapter "${local.id}" has low VRAM (${health.vramFreeMb}MB < ${MIN_LOCAL_VRAM_MB}MB)`,
          );
          // Try offload to cloud if available
          const cloudMatch = await findHealthyCloud();
          if (cloudMatch) {
            return {
              decision: {
                adapter: cloudMatch.adapter,
                policy,
                pipeline,
                reason: `VRAM offload: local adapter "${local.id}" free VRAM (${health.vramFreeMb}MB) is below ${MIN_LOCAL_VRAM_MB}MB threshold, offloaded to cloud adapter "${cloudMatch.adapter.id}"`,
                fallbackNotes,
                health: cloudMatch.health,
              } as RouteDecision,
            };
          }
          fallbackNotes.push(`No healthy cloud adapter available for VRAM offload from "${local.id}"`);
          continue;
        }

        // Healthy and sufficient VRAM (or VRAM unconstrained)
        return {
          decision: {
            adapter: local,
            policy,
            pipeline,
            reason: `Local adapter "${local.id}" selected and healthy`,
            fallbackNotes: fallbackNotes.length > 0 ? fallbackNotes : undefined,
            health,
          } as RouteDecision,
        };
      }
      return undefined;
    };

    // 2. local_first
    if (policy === "local_first") {
      const localResult = await evalLocalAdapters();
      if (localResult?.decision) {
        return localResult.decision;
      }

      // No healthy local adapter, try cloud
      const cloudMatch = await findHealthyCloud();
      if (cloudMatch) {
        fallbackNotes.push(`Local adapters unavailable; routed to cloud adapter "${cloudMatch.adapter.id}"`);
        return {
          adapter: cloudMatch.adapter,
          policy,
          pipeline,
          reason: `Cloud adapter "${cloudMatch.adapter.id}" selected as fallback for local`,
          fallbackNotes,
          health: cloudMatch.health,
        };
      }

      throw new Error(`All adapters for pipeline "${pipeline}" are unavailable or unhealthy (${fallbackNotes.join("; ")})`);
    }

    // 3. cloud_only
    if (policy === "cloud_only") {
      const cloudMatch = await findHealthyCloud();
      if (cloudMatch) {
        return {
          adapter: cloudMatch.adapter,
          policy,
          pipeline,
          reason: `Cloud adapter "${cloudMatch.adapter.id}" selected by policy cloud_only`,
          fallbackNotes: fallbackNotes.length > 0 ? fallbackNotes : undefined,
          health: cloudMatch.health,
        };
      }

      throw new Error(`No available adapters for cloud_only on pipeline "${pipeline}"`);
    }

    // 4. cost_optimized
    if (policy === "cost_optimized") {
      // Prioritize local (0 coins) if healthy and sufficient VRAM
      const localResult = await evalLocalAdapters();
      if (localResult?.decision) {
        return {
          ...localResult.decision,
          reason: `Cost optimized: selected adapter "${localResult.decision.adapter.id}"`,
        };
      }

      // If cloud exists, pick lowest cost
      if (cloudAdapters.length > 0) {
        const sortedCloud = [...cloudAdapters].sort((a, b) => {
          const costA = a.capabilities?.estimatedCostCoins ?? 999;
          const costB = b.capabilities?.estimatedCostCoins ?? 999;
          return costA - costB;
        });
        for (const cloud of sortedCloud) {
          const health = await this.checkAdapterHealth(cloud);
          if (health.ok) {
            return {
              adapter: cloud,
              policy,
              pipeline,
              reason: `Cost optimized: selected cloud adapter "${cloud.id}" (estimated cost: ${cloud.capabilities?.estimatedCostCoins ?? "unknown"} coins)`,
              fallbackNotes: fallbackNotes.length > 0 ? fallbackNotes : undefined,
              health,
            };
          }
          fallbackNotes.push(`Cloud adapter "${cloud.id}" unhealthy: ${health.error ?? "status " + health.status}`);
        }
      }

      throw new Error(`No available adapters for cost_optimized on pipeline "${pipeline}"`);
    }

    throw new Error(`Unsupported routing policy: ${policy}`);
  }
}
