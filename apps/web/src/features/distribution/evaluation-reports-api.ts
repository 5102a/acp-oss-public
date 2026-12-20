import {createEvaluationReportsApi} from '@acp/sdk/distribution/evaluation-reports';
import {createRuntimeFetch,createRuntimeRequests} from '@acp/sdk/http-transport';
import {RUNTIME_API_BASE} from '../../runtime-api.ts';
import {fetchRuntimePage} from '../../runtime-page-fetch.ts';

export const evaluationReportsApi=createEvaluationReportsApi(createRuntimeRequests(RUNTIME_API_BASE,createRuntimeFetch(fetchRuntimePage)).requestSchema);
