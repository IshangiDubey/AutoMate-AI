import { env } from '../config/env.js';
import { CodingAgent } from './codingAgent.js';
import { DataAnalysisAgent } from './dataAnalysisAgent.js';
import { FinanceAgent } from './financeAgent.js';
import { ProductivityAgent } from './productivityAgent.js';
import { ResearchAgent } from './researchAgent.js';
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
  const registry = new AgentRegistry();
  registry.register(
    new ResearchAgent({ maxQueries: env.RESEARCH_MAX_QUERIES }),
  );
  registry.register(
    new CodingAgent({ maxDebugIterations: env.CODING_MAX_DEBUG_ITERATIONS }),
  );
  registry.register(new DataAnalysisAgent());
  registry.register(new ProductivityAgent());
  registry.register(new FinanceAgent());
  return registry;
}
