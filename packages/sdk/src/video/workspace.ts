import * as Video from '@acp/contract/video/workspace';
import type { createRuntimeRequests, parseRuntimeInput } from '../http-transport.ts';

export function createVideoWorkspaceApi(requestSchema: ReturnType<typeof createRuntimeRequests>['requestSchema'], inputSchema: typeof parseRuntimeInput) {
  return {
    list(): Promise<Video.VideoWorkspaceList> {
      return requestSchema(Video.VideoWorkspaceList, 'GET', '/workbench/videos', undefined, { 'x-acp-video-modes': 'v1' });
    },
    create(input: Video.CreateVideoWorkspaceInput): Promise<Video.VideoWorkspaceView> {
      return requestSchema(Video.VideoWorkspaceView, 'POST', '/workbench/videos', inputSchema(Video.CreateVideoWorkspaceInput, input), { 'x-acp-video-modes': 'v1' });
    },
    get(projectId: string): Promise<Video.VideoWorkspaceView> {
      return requestSchema(Video.VideoWorkspaceView, 'GET', `/workbench/videos/${encodeURIComponent(projectId)}`, undefined, { 'x-acp-video-modes': 'v1' });
    },
    /**
     * The user's approval of one sample (the web page button): the Runtime refuses it with 403 HUMAN_ONLY unless the request carries the web credential, so only a client
     * built with `humanToken` (the web page, tests) succeeds. `attempt` is the sample's GraphJob id or run id.
     */
    approveSample(projectId: string, attempt: string, input: Video.ApproveVideoSampleInput = {}): Promise<Video.VideoSampleApproval> {
      return requestSchema(Video.VideoSampleApproval, 'POST', `/workbench/videos/${encodeURIComponent(projectId)}/samples/${encodeURIComponent(attempt)}/approve`, inputSchema(Video.ApproveVideoSampleInput, input));
    },
    select(projectId: string, input: Video.SelectVideoCandidateInput): Promise<Video.VideoWorkspaceView> {
      return requestSchema(Video.VideoWorkspaceView, 'POST', `/workbench/videos/${encodeURIComponent(projectId)}/selection`, inputSchema(Video.SelectVideoCandidateInput, input), { 'x-acp-video-modes': 'v1' });
    },
  };
}
