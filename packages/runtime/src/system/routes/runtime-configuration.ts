import type { FastifyInstance } from 'fastify';
import { PlatformError, ConfigureNativeReviewInput, ConfigureNativeReviewResult, ConfigureSyncNetInput, ConfigureSyncNetResult, RegisterSopExecutionProfileInput, RegisterSopExecutionProfileResult } from '@acp/contract';
import type { RuntimeConfigurationService } from '../runtime-configuration-service.ts';
import { coerce, parseBody } from '../../api/validation.ts';
import { responseContract } from '../../api/response-validation.ts';

export function registerRuntimeConfigurationRoutes(app: FastifyInstance, service: RuntimeConfigurationService): void {
  const token = (header: string | undefined) => {
    if (!header?.startsWith('Bearer ') || !header.slice(7).trim()) throw new PlatformError('TASK_NOT_RUNNABLE', '缺少独立配置管理员凭据', '使用已有 ACP_SOP_OPERATOR_TOKEN，不在请求体自报身份。', 403);
    return header.slice(7);
  };
  app.post('/runtime/configuration/native-review', async req => responseContract(ConfigureNativeReviewResult,
    await service.configureNativeReview(coerce(ConfigureNativeReviewInput, parseBody(req.body)), token(req.headers.authorization))));
  app.post('/production/sop-profile-register', async req => responseContract(RegisterSopExecutionProfileResult,
    await service.registerSopProfile(coerce(RegisterSopExecutionProfileInput, parseBody(req.body)), token(req.headers.authorization))));
  app.post('/runtime/configuration/syncnet', async req => responseContract(ConfigureSyncNetResult,
    service.configureSyncNet(coerce(ConfigureSyncNetInput, parseBody(req.body)))));
}
