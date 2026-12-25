import { Router } from 'express';
import { createDefaultAgentRegistry } from '../agents/registry.js';
import { requireAuth } from '../middleware/auth.js';
import { createSearchProviderFromEnv } from '../tools/index.js';

const router = Router();

router.use(requireAuth);

router.get('/', (_req, res) => {
  const registry = createDefaultAgentRegistry();
  const searchProvider = createSearchProviderFromEnv();

  res.status(200).json({
    success: true,
    agents: registry.listCapabilities(),
    integrations: {
      searchProvider: searchProvider.name,
      searchConfigured: searchProvider.isConfigured(),
    },
  });
});

export default router;
