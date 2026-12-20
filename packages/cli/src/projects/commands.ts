import { PlatformError } from '@acp/contract';
import type { HttpCreativePlatformApi } from '@acp/sdk/client';

export async function runProjectsCommand(api: HttpCreativePlatformApi, command: string, sub: string | undefined, positional: string[], flags: Record<string,string|boolean>,
  readBody: (flags: Record<string,string|boolean>) => Record<string,unknown>, print: (value: unknown) => void) {
    switch(command) {
      case "projects": {
        if (sub === "create") {
          print(await api.createProject(readBody(flags) as any));
          return;
        }
        if (sub === "get") {
          const id = positional[0];
          if (!id) throw new PlatformError("VALIDATION_FAILED", "projects get requires a project_id", "Usage: acp projects get <project_id>", 400);
          print(await api.getProject(id));
          return;
        }
        if (sub === "archive") {
          const id = positional[0];
          if (!id) throw new PlatformError("VALIDATION_FAILED", "projects archive requires a project_id", "Usage: acp projects archive <project_id>", 400);
          print(await api.archiveProject(id));
          return;
        }
        print(await api.listProjects());
        return;
      }
      case "baselines": {
        const projectId = positional[0];
        if (!projectId) throw new PlatformError("VALIDATION_FAILED", "baselines requires a project_id", "Usage: acp baselines <create|lock|propose|current> <project_id> | baselines <proposal-get|proposal-accept|proposal-reject> <proposal_id>", 400);
        if (sub === "create") {
          print(await api.createBaseline(projectId, readBody(flags) as any));
          return;
        }
        if (sub === "lock") {
          const baselineId = typeof flags["baseline-id"] === "string" ? flags["baseline-id"] : undefined;
          print(await api.lockBaseline(projectId, baselineId));
          return;
        }
        if (sub === "propose") {
          const body = readBody(flags);
          const changes = (body["changes"] ?? body) as Record<string, unknown>;
          print(await api.proposeBaselineChange(projectId, changes));
          return;
        }
        if (sub === "proposal-list") {
          print(await api.listBaselineProposals(projectId));
          return;
        }
        if (sub === "proposal-get" || sub === "proposal-accept" || sub === "proposal-reject") {
          if (sub === "proposal-get") print(await api.getBaselineProposal(projectId));
          else print(await api.decideBaselineProposal(projectId, sub === "proposal-accept" ? "accepted" : "rejected"));
          return;
        }
        print(await api.getCurrentBaseline(projectId));
        return;
      }
    }
}
