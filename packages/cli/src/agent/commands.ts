import { PlatformError } from '@acp/contract';
import type { HttpCreativePlatformApi } from '@acp/sdk/client';

export async function runAgentCommand(api: HttpCreativePlatformApi, command: string, sub: string | undefined, positional: string[], flags: Record<string,string|boolean>,
  readBody: (flags: Record<string,string|boolean>) => Record<string,unknown>, print: (value: unknown) => void) {
    if(command==='skills'&&sub==='operations'){print(await api.agent.getSkillOperations(positional[0]!));return;}
    switch(command) {
      case "agent": {
        if (sub === "list") {
          const projectId = positional[0];
          if (!projectId) throw new PlatformError("VALIDATION_FAILED", "agent list requires a project_id", "Usage: acp agent list <project_id>", 400);
          print(await api.listAgentRuns(projectId));
          return;
        }
        if (sub === "start") { print(await api.startAgentRun(readBody(flags) as any)); return; }
        const id = positional[0];
        if (!id) throw new PlatformError("VALIDATION_FAILED", "agent requires an agent_run_id", "Usage: acp agent <get|decisions|node-states> <agent_run_id>", 400);
        if (sub === "get") { print(await api.getAgentRun(id)); return; }
        if (sub === "decisions") { print(await api.listAgentDecisions(id)); return; }
        if (sub === "node-states") { print(await api.listAgentNodeStates(id)); return; }
        print(await api.getAgentRun(id));
        return;
      }
      case "agent-session": {
        if (sub === "create") {
          const body = readBody(flags);
          if (typeof body.project_id !== "string" || !body.project_id) throw new PlatformError("VALIDATION_FAILED", "project_id is required", "Provide project_id in the input body.", 400);
          print(await api.createAgentSession(body.project_id, typeof body.title === "string" ? body.title : undefined));
          return;
        }
        const id = positional[0];
        if (!id) throw new PlatformError("VALIDATION_FAILED", "session id is required", "Usage: acp agent-session <step|get|messages> <session_id>", 400);
        if (sub === "step") {
          const { AgentSessionStepInput } = await import('@acp/contract/agent');
          print(await api.stepAgentSession(id, AgentSessionStepInput.parse(readBody(flags))));
          return;
        }
        if (sub === "messages") { print(await api.getAgentSessionMessages(id)); return; }
        print(await api.getAgentSession(id));
        return;
      }
    }
}
