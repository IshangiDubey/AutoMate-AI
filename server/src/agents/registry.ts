import type {
  AgentCapabilities,
  SpecialistAgent,
  SpecialistAgentName,
} from './types.js';

export class AgentRegistry {
  private readonly agents = new Map<SpecialistAgentName, SpecialistAgent>();

  register(agent: SpecialistAgent): void {
    this.agents.set(agent.name, agent);
  }

  get(name: SpecialistAgentName): SpecialistAgent | undefined {
    return this.agents.get(name);
  }

  has(name: SpecialistAgentName): boolean {
    return this.agents.has(name);
  }

  listRegisteredNames(): SpecialistAgentName[] {
    return Array.from(this.agents.keys());
  }

  listCapabilities(): AgentCapabilities[] {
    return Array.from(this.agents.values()).map((agent) =>
      agent.getCapabilities(),
    );
  }
}

export function createDefaultAgentRegistry(): AgentRegistry {
  // Specialised agent implementations are intentionally deferred to Milestone 6.
  // The orchestrator checks registration explicitly and fails honestly instead
  // of fabricating completion when a required agent is not yet implemented.
  return new AgentRegistry();
}
