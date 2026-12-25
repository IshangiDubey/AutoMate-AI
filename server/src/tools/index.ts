import { env } from '../config/env.js';
import { getTaskEventEmitter } from '../realtime/emitterRegistry.js';
import {
  MongoProjectArtifactRepository,
  type ProjectArtifactRepository,
} from './builtin/coding/artifactRepository.js';
import {
  createOverwriteArtifactTool,
  createSaveArtifactTool,
  createValidateArtifactTool,
} from './builtin/coding/codeTools.js';
import {
  MongoDatasetRepository,
  type DatasetRepository,
} from './builtin/data/datasetRepository.js';
import {
  createDeleteDatasetTool,
  createParseDatasetTool,
  createQueryUploadedDatasetTool,
} from './builtin/data/dataTools.js';
import {
  MongoProductivityItemRepository,
  type ProductivityItemRepository,
} from './builtin/productivity/productivityRepository.js';
import {
  MongoFinanceRepository,
  type FinanceRepository,
} from './builtin/finance/financeRepository.js';
import {
  createAddTransactionTool,
  createComparePeriodsTool,
  createDeleteTransactionTool,
  createGetBudgetStatusTool,
  createGetFinanceSummaryTool,
  createListTransactionsTool,
  createManageBudgetTool,
  createUpdateTransactionTool,
} from './builtin/finance/financeTools.js';
import {
  createProductivityBulkDeleteTool,
  createProductivityCreateItemTool,
  createProductivityDeleteItemTool,
  createProductivityListItemsTool,
  createProductivitySummaryTool,
  createProductivityUpdateItemTool,
} from './builtin/productivity/productivityTools.js';
import { createFetchUrlTool } from './builtin/research/fetchUrlTool.js';
import {
  createSearchProviderFromEnv,
  type SearchProvider,
} from './builtin/research/searchProvider.js';
import { createWebSearchTool } from './builtin/research/webSearchTool.js';
import { createSandboxCodeTool } from './builtin/sandboxCodeTool.js';
import { ToolExecutionEngine } from './executionEngine.js';
import { MongoToolExecutionPersistence } from './mongoPersistence.js';
import { ToolRegistry } from './registry.js';
import { DockerSandboxRunner } from './sandbox/dockerRunner.js';

export function createDefaultToolRegistry(
  sandboxRunner: DockerSandboxRunner,
  searchProvider: SearchProvider = createSearchProviderFromEnv(),
  artifactRepository: ProjectArtifactRepository = new MongoProjectArtifactRepository(),
  datasetRepository: DatasetRepository = new MongoDatasetRepository(),
  productivityRepository: ProductivityItemRepository = new MongoProductivityItemRepository(),
  financeRepository: FinanceRepository = new MongoFinanceRepository(),
): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register(createSandboxCodeTool(sandboxRunner));
  registry.register(createWebSearchTool(searchProvider));
  registry.register(
    createFetchUrlTool({ defaultMaxBytes: env.RESEARCH_FETCH_MAX_BYTES }),
  );
  const codingOptions = {
    repository: artifactRepository,
    maxBytes: env.ARTIFACT_MAX_BYTES,
  };
  registry.register(createValidateArtifactTool(codingOptions));
  registry.register(createSaveArtifactTool(codingOptions));
  registry.register(createOverwriteArtifactTool(codingOptions));
  const dataOptions = {
    repository: datasetRepository,
    maxBytes: env.MAX_DATASET_BYTES,
    maxRows: env.MAX_DATASET_ROWS,
  };
  registry.register(createParseDatasetTool(dataOptions));
  registry.register(createQueryUploadedDatasetTool(dataOptions));
  registry.register(createDeleteDatasetTool(dataOptions));
  const prodOptions = { repository: productivityRepository };
  registry.register(createProductivityCreateItemTool(prodOptions));
  registry.register(createProductivityListItemsTool(prodOptions));
  registry.register(createProductivityUpdateItemTool(prodOptions));
  registry.register(createProductivitySummaryTool(prodOptions));
  registry.register(createProductivityDeleteItemTool(prodOptions));
  registry.register(createProductivityBulkDeleteTool(prodOptions));
  const financeOptions = { repository: financeRepository };
  registry.register(createAddTransactionTool(financeOptions));
  registry.register(createListTransactionsTool(financeOptions));
  registry.register(createUpdateTransactionTool(financeOptions));
  registry.register(createDeleteTransactionTool(financeOptions));
  registry.register(createGetFinanceSummaryTool(financeOptions));
  registry.register(createManageBudgetTool(financeOptions));
  registry.register(createGetBudgetStatusTool(financeOptions));
  registry.register(createComparePeriodsTool(financeOptions));
  return registry;
}

let defaultSandboxRunner: DockerSandboxRunner | null = null;
let defaultToolRegistry: ToolRegistry | null = null;
let defaultToolExecutionEngine: ToolExecutionEngine | null = null;

export function getDockerSandboxRunner(): DockerSandboxRunner {
  if (!defaultSandboxRunner) {
    defaultSandboxRunner = new DockerSandboxRunner({
      getEventSink: getTaskEventEmitter,
    });
  }
  return defaultSandboxRunner;
}

export function getToolRegistry(): ToolRegistry {
  if (!defaultToolRegistry) {
    defaultToolRegistry = createDefaultToolRegistry(getDockerSandboxRunner());
  }
  return defaultToolRegistry;
}

export function getToolExecutionEngine(): ToolExecutionEngine {
  if (!defaultToolExecutionEngine) {
    defaultToolExecutionEngine = new ToolExecutionEngine({
      registry: getToolRegistry(),
      persistence: new MongoToolExecutionPersistence(),
      getEventSink: getTaskEventEmitter,
    });
  }
  return defaultToolExecutionEngine;
}

export * from './types.js';
export { ToolRegistry } from './registry.js';
export {
  checkToolPermissions,
  computeInputHash,
  doesToolRequireApproval,
  getApprovalReason,
  verifyToolApproval,
} from './policy.js';
export {
  ToolExecutionEngine,
  type ToolExecutionEngineOptions,
} from './executionEngine.js';
export { MongoToolExecutionPersistence } from './mongoPersistence.js';
export {
  assertSafeSandboxConfig,
  getSandboxConfigFromEnv,
  type SandboxConfig,
} from './sandbox/config.js';
export { buildDockerRunArgs } from './sandbox/dockerArgs.js';
export {
  DockerSandboxRunner,
  type DockerAvailabilityResult,
  type SandboxExecutionInput,
  type SandboxExecutionResult,
} from './sandbox/dockerRunner.js';
export {
  createSandboxCodeTool,
  sandboxCodeInputSchema,
} from './builtin/sandboxCodeTool.js';
export {
  TavilySearchProvider,
  UnconfiguredSearchProvider,
  createSearchProviderFromEnv,
  type SearchProvider,
  type SearchProviderName,
  type SearchRequest,
  type SearchResponse,
  type SearchResultItem,
  type TavilySearchProviderOptions,
} from './builtin/research/searchProvider.js';
export {
  isBlockedIpAddress,
  validateSafeExternalUrl,
  type DnsResolver,
} from './builtin/research/ssrfGuard.js';
export {
  createWebSearchTool,
  webSearchInputSchema,
} from './builtin/research/webSearchTool.js';
export {
  createFetchUrlTool,
  fetchUrlInputSchema,
} from './builtin/research/fetchUrlTool.js';
export {
  computeArtifactHash,
  validateArtifactSize,
  validateSafeFilename,
} from './builtin/coding/artifactValidator.js';
export {
  MongoProjectArtifactRepository,
  type ProjectArtifactRecord,
  type ProjectArtifactRepository,
  type SaveArtifactData,
} from './builtin/coding/artifactRepository.js';
export {
  createOverwriteArtifactTool,
  createSaveArtifactTool,
  createValidateArtifactTool,
  saveArtifactInputSchema,
  validateArtifactInputSchema,
} from './builtin/coding/codeTools.js';
export {
  computeDatasetHash,
  inferColumnTypes,
  parseAndValidateDataset,
  validateDatasetName,
  validateDatasetSize,
  type ColumnType,
  type ParsedDatasetResult,
} from './builtin/data/datasetParser.js';
export {
  MongoDatasetRepository,
  type CreateDatasetData,
  type DatasetRecord,
  type DatasetRepository,
} from './builtin/data/datasetRepository.js';
export {
  createDeleteDatasetTool,
  createParseDatasetTool,
  createQueryUploadedDatasetTool,
  deleteDatasetInputSchema,
  parseDatasetInputSchema,
  queryUploadedInputSchema,
} from './builtin/data/dataTools.js';
export { PYTHON_DATA_ANALYSIS_SCRIPT } from './builtin/data/pythonAnalysisScript.js';
export {
  MongoProductivityItemRepository,
  computeProductivitySummary,
  type CreateProductivityItemData,
  type ProductivityItemRecord,
  type ProductivityItemRepository,
  type ProductivityListFilters,
  type ProductivitySummaryResult,
  type UpdateProductivityItemData,
} from './builtin/productivity/productivityRepository.js';
export {
  bulkDeleteProductivityItemsSchema,
  createProductivityBulkDeleteTool,
  createProductivityCreateItemTool,
  createProductivityDeleteItemTool,
  createProductivityItemSchema,
  createProductivityListItemsTool,
  createProductivitySummaryTool,
  createProductivityUpdateItemTool,
  deleteProductivityItemSchema,
  isoDateWithTimezoneSchema,
  listProductivityItemsSchema,
  summaryProductivitySchema,
  updateProductivityItemSchema,
} from './builtin/productivity/productivityTools.js';
export {
  COMMON_ISO_CURRENCIES,
  assertValidCurrency,
  formatMinorUnits,
  getCurrencyExponent,
  parseAmountToMinorUnits,
} from './builtin/finance/money.js';
export {
  MongoFinanceRepository,
  compareFinancePeriods,
  computeBudgetStatus,
  computeFinanceSummary,
  getWindowRange,
  type BudgetRecord,
  type CreateTransactionData,
  type FinanceRepository,
  type TransactionListFilters,
  type TransactionRecord,
  type UpdateTransactionData,
} from './builtin/finance/financeRepository.js';
export {
  addTransactionSchema,
  comparePeriodsSchema,
  createAddTransactionTool,
  createComparePeriodsTool,
  createDeleteTransactionTool,
  createGetBudgetStatusTool,
  createGetFinanceSummaryTool,
  createListTransactionsTool,
  createManageBudgetTool,
  createUpdateTransactionTool,
  currencyCodeSchema,
  deleteTransactionSchema,
  getBudgetStatusSchema,
  getFinanceSummarySchema,
  listTransactionsSchema,
  manageBudgetSchema,
  periodSchema,
  updateTransactionSchema,
} from './builtin/finance/financeTools.js';
