import * as Contract from '@acp/contract/distribution';
import type { createRuntimeRequests } from '../http-transport.ts';

type RequestSchema = ReturnType<typeof createRuntimeRequests>['requestSchema'];

export function getReleaseEvaluation(
  requestSchema: RequestSchema,
  id: string,
): Promise<Contract.ReleaseReport> {
  return requestSchema(Contract.ReleaseReport, 'GET', `/release-evaluations/${encodeURIComponent(id)}`);
}

export function listReleaseEvaluations(
  requestSchema: RequestSchema,
  query: Partial<Contract.AttentionListQuery> = {},
): Promise<Contract.ReleaseList> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(Contract.ReleaseListQuery.parse(query))) {
    if (value !== undefined) params.set(key, String(value));
  }
  return requestSchema(Contract.ReleaseList, 'GET', `/release-evaluations?${params}`);
}

export function getAttentionRubric(
  requestSchema: RequestSchema,
): Promise<Contract.AttentionRubric> {
  return requestSchema(Contract.AttentionRubric, 'GET', '/distribution/attention/rubric');
}

export function listAttentionEvaluations(
  requestSchema: RequestSchema,
  query: Partial<Contract.AttentionListQuery> = {},
): Promise<Contract.AttentionList> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(Contract.AttentionListQuery.parse(query))) {
    if (value !== undefined) params.set(key, String(value));
  }
  return requestSchema(Contract.AttentionList, 'GET', `/distribution/attention/evaluations?${params}`);
}

export function getAttentionEvaluation(
  requestSchema: RequestSchema,
  id: string,
): Promise<Contract.AttentionEvaluation> {
  return requestSchema(Contract.AttentionEvaluation, 'GET', `/distribution/attention/evaluations/${encodeURIComponent(id)}`);
}

export function createEvaluationReportsApi(requestSchema: RequestSchema) {
  return {
    getReleaseEvaluation: (id: string) => getReleaseEvaluation(requestSchema, id),
    listReleaseEvaluations: (query: Partial<Contract.AttentionListQuery> = {}) => listReleaseEvaluations(requestSchema, query),
    getAttentionRubric: () => getAttentionRubric(requestSchema),
    listAttentionEvaluations: (query: Partial<Contract.AttentionListQuery> = {}) => listAttentionEvaluations(requestSchema, query),
    getAttentionEvaluation: (id: string) => getAttentionEvaluation(requestSchema, id),
  };
}
