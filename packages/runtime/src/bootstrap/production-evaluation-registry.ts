import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ProductionEvaluationRegistry } from "@acp/contract";
import { EMPTY_PRODUCTION_EVALUATION_REGISTRY } from "../evaluation/runtime-loader.ts";

/** Read-only locators to frozen CAS plans and genuine authority records.
 * This file cannot create certificates, human events, or passed assessments. */
export function loadProductionEvaluationRegistry(dataRoot: string): ProductionEvaluationRegistry {
  const path = join(dataRoot, "evaluation", "registry.json");
  if (!existsSync(path)) return ProductionEvaluationRegistry.parse(EMPTY_PRODUCTION_EVALUATION_REGISTRY);
  if (statSync(path).size > 4 * 1024 * 1024) throw new Error("Production evaluation registry exceeds 4 MiB");
  return ProductionEvaluationRegistry.parse(JSON.parse(readFileSync(path, "utf8")));
}
