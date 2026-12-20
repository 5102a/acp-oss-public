import { CreateProductionPlan, ProductionPlan, ProductionPlanList, ProductionPlanPageReview, ProductionReviewCard } from "@acp/contract/tasks";
import { createRuntimeFetch, readRuntimeResponse, type HttpRequestOptions } from '../http-transport.ts';
export function createProductionPlanApi(baseUrl: string, fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis), options: HttpRequestOptions = {}) {
  const path = encodeURIComponent;
  const transport = createRuntimeFetch(fetchImpl, options);
  async function request<T>(schema: { parse(data: unknown): T }, route: string, body?: unknown): Promise<T> {
    const response = await transport(`${baseUrl.replace(/\/$/, "")}${route}`, { method: body === undefined ? "GET" : "POST",
      ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), redirect: 'error' }) });
    const value = await readRuntimeResponse(body === undefined ? 'GET' : 'POST', route, response);
    return schema.parse(value);
  }
  return {
    create: (project: string, input: CreateProductionPlan) => request(ProductionPlan, `/projects/${path(project)}/production-plans`, CreateProductionPlan.parse(input)),
    list: (project: string) => request(ProductionPlanList, `/projects/${path(project)}/production-plans`),
    get: (plan: string) => request(ProductionPlan, `/production-plans/${path(plan)}`),
    advance: (plan: string) => request(ProductionPlan, `/production-plans/${path(plan)}/advance`, {}),
    cancel: (plan: string) => request(ProductionPlan, `/production-plans/${path(plan)}/cancel`, {}),
    /** What the user approves at one review stage: its content, what runs after approval and what it costs. Read only; agents read it too. */
    reviewCard: (plan: string, stage: string) => request(ProductionReviewCard, `/production-plans/${path(plan)}/stages/${path(stage)}/review-card`),
    /** The user's 通过 / 退回 (the web page button): 403 HUMAN_ONLY unless the client carries the web credential, which only the page's proxy adds. */
    review: (plan: string, stage: string, input: ProductionPlanPageReview) => request(ProductionPlan, `/production-plans/${path(plan)}/stages/${path(stage)}/review`, ProductionPlanPageReview.parse(input)),
    invalidate: (plan: string, stage: string) => request(ProductionPlan, `/production-plans/${path(plan)}/stages/${path(stage)}/invalidate`, {}),
  };
}
export type ProductionPlanApi = ReturnType<typeof createProductionPlanApi>;
