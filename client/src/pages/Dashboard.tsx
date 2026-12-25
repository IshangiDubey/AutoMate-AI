import {
  Activity,
  ArrowRight,
  ArrowUpRight,
  BarChart3,
  Bell,
  BookOpen,
  CalendarDays,
  CheckCircle2,
  Clock3,
  Code2,
  FlaskConical,
  FolderGit2,
  LayoutDashboard,
  MessageSquare,
  MoreHorizontal,
  Plus,
  Search,
  Settings,
  Sparkles,
  Trash2,
  TrendingUp,
  Wallet,
  Workflow,
  Zap,
  CircleHelp,
  Command,
  Menu,
  X,
  ChevronDown,
  LogOut,
  ShieldAlert,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import {
  createProductivityItem,
  createTransaction,
  deleteArtifact,
  deleteDataset,
  deleteProductivityItem,
  deleteTransaction,
  getAgents,
  getArtifacts,
  getDatasets,
  getFinanceSummary,
  getProductivityItems,
  getTransactions,
  updateProductivityItem,
  uploadDataset,
  type AgentCapabilityInfo,
  type ArtifactItem,
  type DatasetItem,
  type FinanceSummary,
  type FinanceTransaction,
  type ProductivityItem,
} from '../services/agentsService';
import {
  updateUserPreferences,
  type AuthUser,
} from '../services/authService';
import { connectSocket, getSocket } from '../services/socket';
import {
  getRecentTasks,
  getTaskSummary,
  listApprovals,
  type ApprovalItem,
  type TaskItem,
  type TaskSummary,
} from '../services/workspaceService';
import type { ReminderDueEvent } from '../types/agent';

const colors = {
  background: '#F8F3F2',
  surface: '#FFFFFF',
  burgundy: '#642D40',
  burgundyDark: '#4E2031',
  rose: '#B94D65',
  roseLight: '#F7E8EC',
  roseSoft: '#FCF3F5',
  text: '#30252A',
  muted: '#897B80',
  border: '#EEE3E5',
};

const navigation = [
  { label: 'Overview', icon: LayoutDashboard },
  { label: 'AI Assistant', icon: MessageSquare },
  { label: 'Development', icon: Code2 },
  { label: 'Research', icon: FlaskConical },
  { label: 'Data Analysis', icon: BarChart3 },
  { label: 'Productivity', icon: CalendarDays },
  { label: 'Finance', icon: Wallet },
];

const quickActions = [
  {
    title: 'Build something',
    description: 'Create and test code in the isolated Docker sandbox.',
    icon: Code2,
    color: '#642D40',
    background: '#F7E8EC',
    page: 'Development',
  },
  {
    title: 'Research a topic',
    description: 'Explore information and generate research reports.',
    icon: BookOpen,
    color: '#986078',
    background: '#F5EBF0',
    page: 'Research',
  },
  {
    title: 'Analyse datasets',
    description: 'Upload CSV, JSON, or TXT data and compute real statistics.',
    icon: BarChart3,
    color: '#9B6655',
    background: '#F7EEE9',
    page: 'Data Analysis',
  },
  {
    title: 'Manage expenses',
    description: 'Track spending and understand your finances.',
    icon: Wallet,
    color: '#43846A',
    background: '#EAF3ED',
    page: 'Finance',
  },
];

const CURRENCY_OPTIONS = ['INR', 'USD', 'EUR', 'GBP', 'JPY', 'CAD', 'AUD', 'SGD'];
const AGENT_OPTIONS = ['Auto', 'Research', 'Development', 'DataAnalysis', 'Productivity', 'Finance'];

type NavigatePayload = {
  prompt?: string;
  agent?: string;
};

type DashboardProps = {
  onNavigate: (page: string, payload?: NavigatePayload) => void;
  user?: AuthUser | null;
  onLogout?: () => void;
  onUserUpdated?: (user: AuthUser) => void;
};

function getInitials(name?: string) {
  if (!name) return 'ID';
  const parts = name.trim().split(/\s+/);
  return (
    parts
      .slice(0, 2)
      .map((p) => p[0]?.toUpperCase() ?? '')
      .join('') || 'ID'
  );
}

function Dashboard({ onNavigate, user, onLogout, onUserUpdated }: DashboardProps) {
  const [activePage, setActivePage] = useState('Overview');
  const [prompt, setPrompt] = useState('');
  const [mobileMenu, setMobileMenu] = useState(false);

  const [summary, setSummary] = useState<TaskSummary>({
    completed: 0,
    inProgress: 0,
    pending: 0,
    failed: 0,
    total: 0,
  });
  const [recentTasks, setRecentTasks] = useState<TaskItem[]>([]);
  const [agents, setAgents] = useState<AgentCapabilityInfo[]>([]);
  const [searchStatus, setSearchStatus] = useState<{
    provider: string;
    configured: boolean;
  } | null>(null);
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalItem[]>([]);
  const [reminderAlerts, setReminderAlerts] = useState<ReminderDueEvent[]>([]);

  // Workspace tab states
  const [panelError, setPanelError] = useState<string | null>(null);
  const [panelNotice, setPanelNotice] = useState<string | null>(null);
  const [artifacts, setArtifacts] = useState<ArtifactItem[]>([]);
  const [datasets, setDatasets] = useState<DatasetItem[]>([]);
  const [productivityItems, setProductivityItems] = useState<ProductivityItem[]>([]);
  const [transactions, setTransactions] = useState<FinanceTransaction[]>([]);
  const [financeSummary, setFinanceSummary] = useState<FinanceSummary | null>(null);

  // Dataset upload form
  const [dsName, setDsName] = useState('');
  const [dsFormat, setDsFormat] = useState<'csv' | 'json' | 'txt'>('csv');
  const [dsContent, setDsContent] = useState('');

  // Productivity quick-add form
  const [prodType, setProdType] = useState<'task' | 'reminder'>('task');
  const [prodTitle, setProdTitle] = useState('');
  const [prodPriority, setProdPriority] = useState<'low' | 'medium' | 'high' | 'urgent'>('medium');
  const [prodDueAt, setProdDueAt] = useState('');

  // Finance quick-add form
  const [txType, setTxType] = useState<'expense' | 'income'>('expense');
  const [txAmount, setTxAmount] = useState('');
  const [txCategory, setTxCategory] = useState('food');
  const [txDescription, setTxDescription] = useState('');

  // Preferences form
  const [prefDefaultAgent, setPrefDefaultAgent] = useState(
    user?.preferences?.defaultAgent ?? 'Auto',
  );
  const [prefCurrency, setPrefCurrency] = useState(
    user?.preferences?.defaultCurrency ?? 'INR',
  );
  const [prefMediumApproval, setPrefMediumApproval] = useState(
    Boolean(user?.preferences?.requireApprovalForMediumRisk),
  );
  const [savingPrefs, setSavingPrefs] = useState(false);

  useEffect(() => {
    if (!user) return;
    let active = true;

    Promise.allSettled([
      getTaskSummary(),
      getRecentTasks(),
      getAgents(),
      listApprovals('pending'),
    ]).then(([sumRes, tasksRes, agentsRes, approvalsRes]) => {
      if (!active) return;
      if (sumRes.status === 'fulfilled') setSummary(sumRes.value);
      if (tasksRes.status === 'fulfilled') setRecentTasks(tasksRes.value);
      if (agentsRes.status === 'fulfilled') {
        setAgents(agentsRes.value.agents);
        setSearchStatus({
          provider: agentsRes.value.integrations.searchProvider,
          configured: agentsRes.value.integrations.searchConfigured,
        });
      }
      if (approvalsRes.status === 'fulfilled') {
        setPendingApprovals(approvalsRes.value);
      }
    });

    return () => {
      active = false;
    };
  }, [user]);

  // Listen for live owner-scoped productivity reminder events
  useEffect(() => {
    if (!user) return;
    const socket = getSocket();
    const handleReminder = (payload: ReminderDueEvent) => {
      setReminderAlerts((prev) =>
        prev.some((a) => a.itemId === payload.itemId) ? prev : [payload, ...prev],
      );
    };
    socket.on('productivity:reminder_due', handleReminder);
    connectSocket();
    return () => {
      socket.off('productivity:reminder_due', handleReminder);
    };
  }, [user]);

  const loadSectionData = useCallback(
    async (page: string) => {
      if (!user) return;
      setPanelError(null);
      try {
        if (page === 'Development' || page === 'Projects') {
          const list = await getArtifacts();
          setArtifacts(list);
        }
        if (page === 'Data Analysis' || page === 'Projects') {
          const list = await getDatasets();
          setDatasets(list);
        }
        if (page === 'Productivity') {
          const list = await getProductivityItems();
          setProductivityItems(list);
        }
        if (page === 'Finance') {
          const [txs, sum] = await Promise.all([
            getTransactions(),
            getFinanceSummary('monthly', user.preferences?.defaultCurrency),
          ]);
          setTransactions(txs);
          setFinanceSummary(sum);
        }
      } catch (err) {
        setPanelError(
          err instanceof Error ? err.message : 'Unable to load section data.',
        );
      }
    },
    [user],
  );

  const userInitials = getInitials(user?.name);
  const displayName = user?.name || 'My Account';
  const firstName = user?.name?.trim().split(/\s+/)[0];

  const selectPage = (page: string) => {
    setPanelError(null);
    setPanelNotice(null);
    if (page === 'AI Assistant') {
      onNavigate('AI Assistant');
      return;
    }

    if (page === 'Settings') {
      setPrefDefaultAgent(user?.preferences?.defaultAgent ?? 'Auto');
      setPrefCurrency(user?.preferences?.defaultCurrency ?? 'INR');
      setPrefMediumApproval(Boolean(user?.preferences?.requireApprovalForMediumRisk));
    } else if (page !== 'Overview' && page !== 'Research') {
      void loadSectionData(page);
    }

    setActivePage(page);
    setMobileMenu(false);
  };

  const handleSubmit = () => {
    const trimmed = prompt.trim();
    if (!trimmed) return;

    onNavigate('AI Assistant', { prompt: trimmed });
  };

  const handleUploadDataset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!dsName.trim() || !dsContent.trim()) return;
    setPanelError(null);
    setPanelNotice(null);
    try {
      await uploadDataset({
        name: dsName.trim(),
        format: dsFormat,
        content: dsContent,
      });
      setDsName('');
      setDsContent('');
      setPanelNotice('Dataset uploaded and validated.');
      await loadSectionData('Data Analysis');
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'Failed to upload dataset.');
    }
  };

  const handleCreateProductivity = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prodTitle.trim()) return;
    setPanelError(null);
    setPanelNotice(null);
    try {
      let dueAtIso: string | null = null;
      if (prodDueAt.trim()) {
        const parsed = new Date(prodDueAt);
        if (Number.isNaN(parsed.getTime())) {
          setPanelError('Please enter a valid date and time.');
          return;
        }
        dueAtIso = parsed.toISOString();
      }
      const res = await createProductivityItem({
        type: prodType,
        title: prodTitle.trim(),
        priority: prodPriority,
        dueAt: dueAtIso,
        timezone: dueAtIso ? Intl.DateTimeFormat().resolvedOptions().timeZone : null,
      });
      setProdTitle('');
      setProdDueAt('');
      setPanelNotice(
        res.limitationNotice ??
          (prodType === 'reminder' && dueAtIso
            ? 'Reminder scheduled for delivery.'
            : 'Item created.'),
      );
      await loadSectionData('Productivity');
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'Failed to create item.');
    }
  };

  const handleCreateTransaction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!txAmount.trim()) return;
    setPanelError(null);
    setPanelNotice(null);
    try {
      await createTransaction({
        type: txType,
        amount: txAmount.trim(),
        currency: user?.preferences?.defaultCurrency ?? 'INR',
        category: txCategory,
        description: txDescription.trim(),
        occurredAt: new Date().toISOString(),
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      });
      setTxAmount('');
      setTxDescription('');
      setPanelNotice('Transaction recorded.');
      await loadSectionData('Finance');
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'Failed to add transaction.');
    }
  };

  const handleSavePreferences = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingPrefs(true);
    setPanelError(null);
    setPanelNotice(null);
    try {
      const updated = await updateUserPreferences({
        defaultAgent: prefDefaultAgent,
        defaultCurrency: prefCurrency,
        requireApprovalForMediumRisk: prefMediumApproval,
      });
      onUserUpdated?.(updated);
      setPanelNotice('Preferences saved.');
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'Failed to save preferences.');
    } finally {
      setSavingPrefs(false);
    }
  };

  const openAgentAssistant = (agentName: string, starterPrompt?: string) => {
    onNavigate('AI Assistant', { agent: agentName, prompt: starterPrompt });
  };

  const renderSubPage = () => {
    if (activePage === 'Development') {
      return (
        <section className="rounded-2xl border bg-white p-6" style={{ borderColor: colors.border }}>
          <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-lg font-bold" style={{ color: colors.burgundyDark }}>
                Development Agent &amp; Artifacts
              </h2>
              <p className="mt-1 text-xs" style={{ color: colors.muted }}>
                Code generated and verified in the isolated Docker sandbox.
              </p>
            </div>
            <button
              onClick={() => openAgentAssistant('Development')}
              className="rounded-xl px-4 py-2 text-xs font-semibold text-white"
              style={{ background: colors.burgundy }}
            >
              Open Development Agent
            </button>
          </div>
          {artifacts.length === 0 ? (
            <p className="py-8 text-center text-xs" style={{ color: colors.muted }}>
              No saved code artifacts yet.
            </p>
          ) : (
            <div className="space-y-2">
              {artifacts.map((art) => (
                <div
                  key={art.id}
                  className="flex items-center justify-between gap-3 rounded-xl border p-3"
                  style={{ borderColor: colors.border }}
                >
                  <div className="min-w-0">
                    <p className="truncate text-xs font-semibold" style={{ color: colors.burgundyDark }}>
                      {art.filename}
                    </p>
                    <p className="mt-0.5 text-[10px]" style={{ color: colors.muted }}>
                      {art.language} · {art.sizeBytes} bytes · {art.verified ? 'Verified' : 'Unverified'}
                    </p>
                  </div>
                  <button
                    onClick={async () => {
                      await deleteArtifact(art.id);
                      await loadSectionData('Development');
                    }}
                    className="rounded-lg p-2 hover:bg-[#FCF3F5]"
                    aria-label="Delete artifact"
                  >
                    <Trash2 size={15} color={colors.rose} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      );
    }

    if (activePage === 'Research') {
      return (
        <section className="rounded-2xl border bg-white p-6" style={{ borderColor: colors.border }}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-lg font-bold" style={{ color: colors.burgundyDark }}>
                Research Agent
              </h2>
              <p className="mt-1 text-xs" style={{ color: colors.muted }}>
                Search provider:{' '}
                <strong style={{ color: colors.burgundy }}>
                  {searchStatus?.provider ?? 'none'}
                </strong>{' '}
                ({searchStatus?.configured ? 'configured' : 'not configured'})
              </p>
            </div>
            <button
              onClick={() => openAgentAssistant('Research')}
              className="rounded-xl px-4 py-2 text-xs font-semibold text-white"
              style={{ background: colors.burgundy }}
            >
              Open Research Agent
            </button>
          </div>
          {!searchStatus?.configured && (
            <div
              className="mt-4 rounded-xl border border-dashed p-4 text-xs"
              style={{ borderColor: '#EAD8DE', background: colors.roseSoft, color: colors.burgundyDark }}
            >
              Live web search requires setting <code>SEARCH_PROVIDER=tavily</code> and{' '}
              <code>SEARCH_API_KEY</code> in <code>server/.env</code>. AutoMate AI fails honestly
              rather than fabricating results when unconfigured.
            </div>
          )}
        </section>
      );
    }

    if (activePage === 'Data Analysis') {
      return (
        <div className="space-y-5">
          <section className="rounded-2xl border bg-white p-6" style={{ borderColor: colors.border }}>
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-lg font-bold" style={{ color: colors.burgundyDark }}>
                  Data Analysis Datasets
                </h2>
                <p className="mt-1 text-xs" style={{ color: colors.muted }}>
                  Upload CSV, JSON, or TXT datasets (up to 5 MB) for isolated Python sandbox analysis.
                </p>
              </div>
              <button
                onClick={() => openAgentAssistant('DataAnalysis')}
                className="rounded-xl px-4 py-2 text-xs font-semibold text-white"
                style={{ background: colors.burgundy }}
              >
                Ask Data Analysis Agent
              </button>
            </div>
            <form onSubmit={handleUploadDataset} className="grid gap-3 md:grid-cols-4">
              <input
                value={dsName}
                onChange={(e) => setDsName(e.target.value)}
                placeholder="Dataset name (e.g. sales.csv)"
                className="rounded-xl border px-3 py-2 text-xs outline-none md:col-span-2"
                style={{ borderColor: colors.border }}
              />
              <select
                value={dsFormat}
                onChange={(e) => setDsFormat(e.target.value as 'csv' | 'json' | 'txt')}
                className="rounded-xl border px-3 py-2 text-xs outline-none"
                style={{ borderColor: colors.border }}
              >
                <option value="csv">CSV</option>
                <option value="json">JSON</option>
                <option value="txt">TXT</option>
              </select>
              <button
                type="submit"
                className="rounded-xl px-4 py-2 text-xs font-semibold text-white"
                style={{ background: colors.burgundy }}
              >
                Upload
              </button>
              <textarea
                value={dsContent}
                onChange={(e) => setDsContent(e.target.value)}
                placeholder="Paste dataset content..."
                rows={4}
                className="rounded-xl border px-3 py-2 text-xs outline-none md:col-span-4"
                style={{ borderColor: colors.border }}
              />
            </form>
          </section>

          <section className="rounded-2xl border bg-white p-6" style={{ borderColor: colors.border }}>
            <h3 className="mb-3 text-sm font-bold" style={{ color: colors.burgundyDark }}>
              Uploaded Datasets ({datasets.length})
            </h3>
            {datasets.length === 0 ? (
              <p className="py-6 text-center text-xs" style={{ color: colors.muted }}>
                No datasets uploaded yet.
              </p>
            ) : (
              <div className="space-y-2">
                {datasets.map((ds) => (
                  <div
                    key={ds.id}
                    className="flex items-center justify-between gap-3 rounded-xl border p-3"
                    style={{ borderColor: colors.border }}
                  >
                    <div>
                      <p className="text-xs font-semibold" style={{ color: colors.burgundyDark }}>
                        {ds.name}
                      </p>
                      <p className="text-[10px]" style={{ color: colors.muted }}>
                        {ds.format.toUpperCase()} · {ds.rowCount} rows · {ds.sizeBytes} bytes
                      </p>
                    </div>
                    <button
                      onClick={async () => {
                        await deleteDataset(ds.id);
                        await loadSectionData('Data Analysis');
                      }}
                      className="rounded-lg p-2 hover:bg-[#FCF3F5]"
                      aria-label="Delete dataset"
                    >
                      <Trash2 size={15} color={colors.rose} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      );
    }

    if (activePage === 'Productivity') {
      return (
        <div className="space-y-5">
          <section className="rounded-2xl border bg-white p-6" style={{ borderColor: colors.border }}>
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-lg font-bold" style={{ color: colors.burgundyDark }}>
                  Productivity Tasks &amp; Reminders
                </h2>
                <p className="mt-1 text-xs" style={{ color: colors.muted }}>
                  Reminders with an explicit due date/time are scheduled by the persistent MongoDB scheduler.
                </p>
              </div>
              <button
                onClick={() => openAgentAssistant('Productivity')}
                className="rounded-xl px-4 py-2 text-xs font-semibold text-white"
                style={{ background: colors.burgundy }}
              >
                Open Productivity Agent
              </button>
            </div>
            <form onSubmit={handleCreateProductivity} className="grid gap-3 md:grid-cols-5">
              <select
                value={prodType}
                onChange={(e) => setProdType(e.target.value as 'task' | 'reminder')}
                className="rounded-xl border px-3 py-2 text-xs outline-none"
                style={{ borderColor: colors.border }}
              >
                <option value="task">Task</option>
                <option value="reminder">Reminder</option>
              </select>
              <input
                value={prodTitle}
                onChange={(e) => setProdTitle(e.target.value)}
                placeholder="Title..."
                className="rounded-xl border px-3 py-2 text-xs outline-none md:col-span-2"
                style={{ borderColor: colors.border }}
              />
              <select
                value={prodPriority}
                onChange={(e) =>
                  setProdPriority(e.target.value as 'low' | 'medium' | 'high' | 'urgent')
                }
                className="rounded-xl border px-3 py-2 text-xs outline-none"
                style={{ borderColor: colors.border }}
              >
                <option value="low">Low</option>
                <option value="medium">Medium</option>
                <option value="high">High</option>
                <option value="urgent">Urgent</option>
              </select>
              <button
                type="submit"
                className="rounded-xl px-4 py-2 text-xs font-semibold text-white"
                style={{ background: colors.burgundy }}
              >
                Add
              </button>
              <input
                type="datetime-local"
                value={prodDueAt}
                onChange={(e) => setProdDueAt(e.target.value)}
                className="rounded-xl border px-3 py-2 text-xs outline-none md:col-span-2"
                style={{ borderColor: colors.border }}
              />
            </form>
          </section>

          <section className="rounded-2xl border bg-white p-6" style={{ borderColor: colors.border }}>
            {productivityItems.length === 0 ? (
              <p className="py-6 text-center text-xs" style={{ color: colors.muted }}>
                No tasks or reminders yet.
              </p>
            ) : (
              <div className="space-y-2">
                {productivityItems.map((item) => (
                  <div
                    key={item.id}
                    className="flex items-center justify-between gap-3 rounded-xl border p-3"
                    style={{ borderColor: colors.border }}
                  >
                    <div className="min-w-0">
                      <p
                        className={`text-xs font-semibold ${item.status === 'completed' ? 'line-through opacity-60' : ''}`}
                        style={{ color: colors.burgundyDark }}
                      >
                        {item.title}
                      </p>
                      <p className="text-[10px]" style={{ color: colors.muted }}>
                        {item.type} · {item.priority} · {item.status}
                        {item.type === 'reminder' ? ` · notification: ${item.notificationStatus}` : ''}
                        {item.dueAt ? ` · due ${new Date(item.dueAt).toLocaleString()}` : ''}
                      </p>
                    </div>
                    <div className="flex items-center gap-1">
                      {item.status !== 'completed' && (
                        <button
                          onClick={async () => {
                            await updateProductivityItem(item.id, { status: 'completed' });
                            await loadSectionData('Productivity');
                          }}
                          className="rounded-lg p-2 hover:bg-[#EAF3ED]"
                          aria-label="Mark completed"
                        >
                          <CheckCircle2 size={15} color="#43846A" />
                        </button>
                      )}
                      <button
                        onClick={async () => {
                          await deleteProductivityItem(item.id);
                          await loadSectionData('Productivity');
                        }}
                        className="rounded-lg p-2 hover:bg-[#FCF3F5]"
                        aria-label="Delete item"
                      >
                        <Trash2 size={15} color={colors.rose} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      );
    }

    if (activePage === 'Finance') {
      return (
        <div className="space-y-5">
          <section className="rounded-2xl border bg-white p-6" style={{ borderColor: colors.border }}>
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-lg font-bold" style={{ color: colors.burgundyDark }}>
                  Personal Finance ({user?.preferences?.defaultCurrency ?? 'INR'})
                </h2>
                <p className="mt-1 text-xs" style={{ color: colors.muted }}>
                  Deterministic minor-unit calculations. Never auto-converts currencies.
                </p>
              </div>
              <button
                onClick={() => openAgentAssistant('Finance')}
                className="rounded-xl px-4 py-2 text-xs font-semibold text-white"
                style={{ background: colors.burgundy }}
              >
                Open Finance Agent
              </button>
            </div>

            {financeSummary && (
              <div className="mb-5 grid gap-3 sm:grid-cols-3">
                <div className="rounded-xl p-4" style={{ background: colors.roseSoft }}>
                  <p className="text-[10px]" style={{ color: colors.muted }}>Income</p>
                  <p className="mt-1 text-base font-bold" style={{ color: '#43846A' }}>
                    {financeSummary.totalIncomeFormatted}
                  </p>
                </div>
                <div className="rounded-xl p-4" style={{ background: colors.roseSoft }}>
                  <p className="text-[10px]" style={{ color: colors.muted }}>Expenses</p>
                  <p className="mt-1 text-base font-bold" style={{ color: colors.rose }}>
                    {financeSummary.totalExpenseFormatted}
                  </p>
                </div>
                <div className="rounded-xl p-4" style={{ background: colors.roseLight }}>
                  <p className="text-[10px]" style={{ color: colors.muted }}>Net Balance</p>
                  <p className="mt-1 text-base font-bold" style={{ color: colors.burgundyDark }}>
                    {financeSummary.netBalanceFormatted}
                  </p>
                </div>
              </div>
            )}

            <form onSubmit={handleCreateTransaction} className="grid gap-3 md:grid-cols-5">
              <select
                value={txType}
                onChange={(e) => setTxType(e.target.value as 'expense' | 'income')}
                className="rounded-xl border px-3 py-2 text-xs outline-none"
                style={{ borderColor: colors.border }}
              >
                <option value="expense">Expense</option>
                <option value="income">Income</option>
              </select>
              <input
                value={txAmount}
                onChange={(e) => setTxAmount(e.target.value)}
                placeholder="Amount (e.g. 250.00)"
                className="rounded-xl border px-3 py-2 text-xs outline-none"
                style={{ borderColor: colors.border }}
              />
              <select
                value={txCategory}
                onChange={(e) => setTxCategory(e.target.value)}
                className="rounded-xl border px-3 py-2 text-xs outline-none"
                style={{ borderColor: colors.border }}
              >
                {['food', 'travel', 'education', 'shopping', 'bills', 'healthcare', 'entertainment', 'salary', 'other'].map(
                  (c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ),
                )}
              </select>
              <input
                value={txDescription}
                onChange={(e) => setTxDescription(e.target.value)}
                placeholder="Description"
                className="rounded-xl border px-3 py-2 text-xs outline-none"
                style={{ borderColor: colors.border }}
              />
              <button
                type="submit"
                className="rounded-xl px-4 py-2 text-xs font-semibold text-white"
                style={{ background: colors.burgundy }}
              >
                Record
              </button>
            </form>
          </section>

          <section className="rounded-2xl border bg-white p-6" style={{ borderColor: colors.border }}>
            <h3 className="mb-3 text-sm font-bold" style={{ color: colors.burgundyDark }}>
              Transactions ({transactions.length})
            </h3>
            {transactions.length === 0 ? (
              <p className="py-6 text-center text-xs" style={{ color: colors.muted }}>
                No transactions recorded yet.
              </p>
            ) : (
              <div className="space-y-2">
                {transactions.map((tx) => (
                  <div
                    key={tx.id}
                    className="flex items-center justify-between gap-3 rounded-xl border p-3"
                    style={{ borderColor: colors.border }}
                  >
                    <div>
                      <p className="text-xs font-semibold" style={{ color: colors.burgundyDark }}>
                        {tx.description || tx.category} · {tx.amountFormatted}
                      </p>
                      <p className="text-[10px]" style={{ color: colors.muted }}>
                        {tx.type} · {tx.category} · {new Date(tx.occurredAt).toLocaleDateString()}
                      </p>
                    </div>
                    <button
                      onClick={async () => {
                        await deleteTransaction(tx.id);
                        await loadSectionData('Finance');
                      }}
                      className="rounded-lg p-2 hover:bg-[#FCF3F5]"
                      aria-label="Delete transaction"
                    >
                      <Trash2 size={15} color={colors.rose} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      );
    }

    if (activePage === 'Projects') {
      return (
        <section className="rounded-2xl border bg-white p-6" style={{ borderColor: colors.border }}>
          <h2 className="mb-4 text-lg font-bold" style={{ color: colors.burgundyDark }}>
            Workspace Projects &amp; Assets
          </h2>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="rounded-xl border p-4" style={{ borderColor: colors.border }}>
              <p className="text-xs font-semibold" style={{ color: colors.burgundy }}>
                Code Artifacts
              </p>
              <p className="mt-1 text-2xl font-bold" style={{ color: colors.burgundyDark }}>
                {artifacts.length}
              </p>
            </div>
            <div className="rounded-xl border p-4" style={{ borderColor: colors.border }}>
              <p className="text-xs font-semibold" style={{ color: colors.burgundy }}>
                Datasets
              </p>
              <p className="mt-1 text-2xl font-bold" style={{ color: colors.burgundyDark }}>
                {datasets.length}
              </p>
            </div>
          </div>
        </section>
      );
    }

    if (activePage === 'Settings') {
      return (
        <section className="max-w-xl rounded-2xl border bg-white p-6" style={{ borderColor: colors.border }}>
          <h2 className="text-lg font-bold" style={{ color: colors.burgundyDark }}>
            Workspace Preferences
          </h2>
          <p className="mt-1 text-xs" style={{ color: colors.muted }}>
            Stored on your account in MongoDB and enforced server-side.
          </p>
          <form onSubmit={handleSavePreferences} className="mt-5 space-y-4">
            <div>
              <label className="mb-1 block text-xs font-semibold" style={{ color: colors.burgundyDark }}>
                Default Agent
              </label>
              <select
                value={prefDefaultAgent}
                onChange={(e) => setPrefDefaultAgent(e.target.value)}
                className="w-full rounded-xl border px-3 py-2 text-xs outline-none"
                style={{ borderColor: colors.border }}
              >
                {AGENT_OPTIONS.map((a) => (
                  <option key={a} value={a}>
                    {a === 'DataAnalysis' ? 'Data Analysis' : a}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1 block text-xs font-semibold" style={{ color: colors.burgundyDark }}>
                Default Finance Currency (ISO 4217)
              </label>
              <select
                value={prefCurrency}
                onChange={(e) => setPrefCurrency(e.target.value)}
                className="w-full rounded-xl border px-3 py-2 text-xs outline-none"
                style={{ borderColor: colors.border }}
              >
                {CURRENCY_OPTIONS.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>

            <label className="flex items-center gap-3 text-xs" style={{ color: colors.text }}>
              <input
                type="checkbox"
                checked={prefMediumApproval}
                onChange={(e) => setPrefMediumApproval(e.target.checked)}
              />
              Require human approval for medium-risk tool executions
            </label>

            <button
              type="submit"
              disabled={savingPrefs}
              className="rounded-xl px-5 py-2.5 text-xs font-semibold text-white transition hover:opacity-90 disabled:opacity-50"
              style={{ background: colors.burgundy }}
            >
              {savingPrefs ? 'Saving...' : 'Save Preferences'}
            </button>
          </form>
        </section>
      );
    }

    return null;
  };

  return (
    <div
      className="flex h-screen w-full overflow-hidden"
      style={{
        background: colors.background,
        color: colors.text,
        fontFamily: 'Inter, Arial, sans-serif',
      }}
    >
      {mobileMenu && (
        <div
          className="fixed inset-0 z-40 bg-black/20 lg:hidden"
          onClick={() => setMobileMenu(false)}
        />
      )}

      <aside
        className={`fixed inset-y-0 left-0 z-50 flex w-[250px] flex-col border-r bg-white transition-transform duration-300 lg:static lg:translate-x-0 ${
          mobileMenu ? 'translate-x-0' : '-translate-x-full'
        }`}
        style={{ borderColor: colors.border }}
      >
        <div
          className="flex h-[78px] items-center justify-between border-b px-6"
          style={{ borderColor: colors.border }}
        >
          <div className="flex items-center gap-3">
            <div
              className="flex h-10 w-10 items-center justify-center rounded-xl"
              style={{ background: colors.burgundy }}
            >
              <Workflow size={22} color="white" />
            </div>
            <div>
              <h1 className="text-[17px] font-bold tracking-tight" style={{ color: colors.burgundy }}>
                AutoMate AI
              </h1>
              <p className="text-[10px] tracking-[2px]" style={{ color: colors.muted }}>
                INTELLIGENT WORKSPACE
              </p>
            </div>
          </div>

          <button
            className="lg:hidden"
            onClick={() => setMobileMenu(false)}
            aria-label="Close menu"
          >
            <X size={20} />
          </button>
        </div>

        <div className="px-4 pt-7">
          <p className="mb-3 px-3 text-[10px] font-semibold tracking-[1.5px]" style={{ color: colors.muted }}>
            WORKSPACE
          </p>

          <nav className="space-y-1">
            {navigation.map((item) => {
              const Icon = item.icon;
              const active = activePage === item.label;

              return (
                <button
                  key={item.label}
                  onClick={() => selectPage(item.label)}
                  className="flex w-full items-center gap-3 rounded-xl px-3 py-3 text-left text-[13px] font-medium transition-all"
                  style={{
                    background: active ? colors.roseLight : 'transparent',
                    color: active ? colors.burgundy : colors.muted,
                  }}
                >
                  <Icon size={18} strokeWidth={active ? 2.2 : 1.8} />
                  {item.label}
                  {active && (
                    <span
                      className="ml-auto h-5 w-1 rounded-full"
                      style={{ background: colors.rose }}
                    />
                  )}
                </button>
              );
            })}
          </nav>
        </div>

        <div className="mt-8 px-4">
          <p className="mb-3 px-3 text-[10px] font-semibold tracking-[1.5px]" style={{ color: colors.muted }}>
            PERSONAL
          </p>

          <button
            onClick={() => selectPage('Projects')}
            className="flex w-full items-center gap-3 rounded-xl px-3 py-3 text-[13px] font-medium"
            style={{
              color: activePage === 'Projects' ? colors.burgundy : colors.muted,
              background: activePage === 'Projects' ? colors.roseLight : 'transparent',
            }}
          >
            <FolderGit2 size={18} />
            Projects
          </button>

          <button
            onClick={() => selectPage('Settings')}
            className="flex w-full items-center gap-3 rounded-xl px-3 py-3 text-[13px] font-medium"
            style={{
              color: activePage === 'Settings' ? colors.burgundy : colors.muted,
              background: activePage === 'Settings' ? colors.roseLight : 'transparent',
            }}
          >
            <Settings size={18} />
            Settings
          </button>
        </div>

        <div className="mt-auto p-4">
          <div
            className="rounded-2xl p-4"
            style={{ background: colors.roseSoft, border: `1px solid ${colors.border}` }}
          >
            <div className="mb-3 flex items-center gap-2">
              <Sparkles size={16} color={colors.rose} />
              <span className="text-xs font-semibold" style={{ color: colors.burgundy }}>
                Need assistance?
              </span>
            </div>
            <p className="mb-3 text-[11px] leading-5" style={{ color: colors.muted }}>
              {agents.length > 0
                ? `${agents.length} specialist agents ready to assist you.`
                : 'Your AI workspace is ready to help you get things done.'}
            </p>
            <button
              onClick={() => selectPage('AI Assistant')}
              className="text-xs font-semibold"
              style={{ color: colors.rose }}
            >
              Explore assistant <ArrowRight className="ml-1 inline" size={13} />
            </button>
          </div>

          <div className="mt-5 flex items-center gap-3 px-2">
            <div
              className="flex h-9 w-9 items-center justify-center rounded-full text-xs font-bold"
              style={{ background: colors.roseLight, color: colors.burgundy }}
            >
              {userInitials}
            </div>
            <div className="min-w-0 flex-1">
              <p className="truncate text-xs font-semibold">{displayName}</p>
              <p className="text-[10px]" style={{ color: colors.muted }}>
                Personal workspace
              </p>
            </div>
            {onLogout ? (
              <button
                onClick={onLogout}
                title="Sign out"
                aria-label="Sign out"
                className="rounded-lg p-1.5 transition hover:bg-[#FCF3F5]"
              >
                <LogOut size={16} color={colors.muted} />
              </button>
            ) : (
              <MoreHorizontal size={18} color={colors.muted} />
            )}
          </div>
        </div>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <header
          className="flex h-[78px] shrink-0 items-center justify-between border-b bg-white px-5 md:px-8"
          style={{ borderColor: colors.border }}
        >
          <div className="flex items-center gap-3">
            <button
              className="lg:hidden"
              onClick={() => setMobileMenu(true)}
              aria-label="Open menu"
            >
              <Menu size={21} />
            </button>
            <div>
              <p className="text-xs" style={{ color: colors.muted }}>
                Workspace / <span style={{ color: colors.burgundy }}>{activePage}</span>
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3 md:gap-5">
            <div
              className="hidden h-10 w-[230px] items-center gap-2 rounded-xl border px-3 md:flex"
              style={{ borderColor: colors.border, background: '#FCFAFA' }}
            >
              <Search size={16} color={colors.muted} />
              <input
                placeholder="Search anything..."
                className="w-full bg-transparent text-xs outline-none"
              />
              <span className="rounded border px-1 text-[10px]" style={{ color: colors.muted, borderColor: colors.border }}>
                /
              </span>
            </div>

            <button
              className="relative"
              aria-label="Notifications"
              title={
                pendingApprovals.length > 0
                  ? `${pendingApprovals.length} pending approval(s)`
                  : 'Notifications'
              }
              onClick={() => selectPage('AI Assistant')}
            >
              <Bell size={19} color={colors.muted} />
              {(reminderAlerts.length > 0 || pendingApprovals.length > 0) && (
                <span className="absolute -right-1 -top-1 h-2 w-2 rounded-full" style={{ background: colors.rose }} />
              )}
            </button>

            <div className="flex items-center gap-2 border-l pl-4" style={{ borderColor: colors.border }}>
              <div
                className="flex h-9 w-9 items-center justify-center rounded-full text-xs font-bold"
                style={{ background: colors.burgundy, color: 'white' }}
              >
                {userInitials}
              </div>
              <div className="hidden sm:block">
                <p className="text-xs font-semibold">{displayName}</p>
                <p className="text-[10px]" style={{ color: colors.muted }}>
                  {user?.preferences?.defaultCurrency ?? 'INR'} workspace
                </p>
              </div>
              <ChevronDown size={14} color={colors.muted} />
            </div>
          </div>
        </header>

        <div className="flex-1 overflow-y-auto px-5 py-7 md:px-8 md:py-8">
          <div className="mx-auto max-w-[1450px]">
            {/* Live due reminder alerts */}
            {reminderAlerts.map((alert) => (
              <div
                key={alert.itemId}
                className="mb-4 flex items-center justify-between gap-3 rounded-xl border px-4 py-3 text-xs"
                style={{
                  borderColor: colors.rose,
                  background: colors.roseSoft,
                  color: colors.burgundyDark,
                }}
              >
                <div className="flex items-center gap-2">
                  <Bell size={15} color={colors.rose} />
                  <span>
                    <strong>Reminder due:</strong> {alert.title}
                  </span>
                </div>
                <button
                  onClick={() =>
                    setReminderAlerts((prev) => prev.filter((a) => a.itemId !== alert.itemId))
                  }
                  className="text-[11px] font-semibold"
                  style={{ color: colors.rose }}
                >
                  Dismiss
                </button>
              </div>
            ))}

            {pendingApprovals.length > 0 && activePage === 'Overview' && (
              <div
                className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 text-xs"
                style={{
                  borderColor: '#EAD8DE',
                  background: colors.roseSoft,
                  color: colors.burgundyDark,
                }}
              >
                <div className="flex items-center gap-2">
                  <ShieldAlert size={16} color={colors.rose} />
                  <span>
                    <strong>{pendingApprovals.length}</strong> pending approval request
                    {pendingApprovals.length === 1 ? '' : 's'} waiting for your decision.
                  </span>
                </div>
                <button
                  onClick={() => selectPage('AI Assistant')}
                  className="font-semibold"
                  style={{ color: colors.rose }}
                >
                  Review in Assistant <ArrowRight size={13} className="ml-1 inline" />
                </button>
              </div>
            )}

            {panelError && (
              <div
                className="mb-4 rounded-xl border px-4 py-3 text-xs"
                style={{ borderColor: colors.rose, background: colors.roseSoft, color: colors.burgundyDark }}
              >
                {panelError}
              </div>
            )}
            {panelNotice && (
              <div
                className="mb-4 rounded-xl border px-4 py-3 text-xs"
                style={{ borderColor: '#CBE0D4', background: '#EAF3ED', color: '#2F5E4B' }}
              >
                {panelNotice}
              </div>
            )}

            {activePage !== 'Overview' ? (
              renderSubPage()
            ) : (
              <>
                <div className="mb-8 flex flex-wrap items-end justify-between gap-4">
                  <div>
                    <p className="mb-2 text-xs font-medium tracking-wide" style={{ color: colors.rose }}>
                      YOUR PERSONAL AI WORKSPACE
                    </p>
                    <h2 className="text-2xl font-bold tracking-tight md:text-[30px]" style={{ color: colors.burgundyDark }}>
                      {firstName ? `Welcome back, ${firstName}!` : 'Welcome back!'}
                    </h2>
                    <p className="mt-2 text-sm" style={{ color: colors.muted }}>
                      What would you like to accomplish today?
                    </p>
                  </div>

                  <button
                    onClick={() => selectPage('AI Assistant')}
                    className="flex items-center gap-2 rounded-xl px-5 py-3 text-xs font-semibold text-white shadow-sm transition hover:opacity-90"
                    style={{ background: colors.burgundy }}
                  >
                    <Plus size={16} />
                    New task
                  </button>
                </div>

                <section
                  className="relative mb-8 overflow-hidden rounded-2xl p-6 md:p-8"
                  style={{
                    background: 'linear-gradient(115deg, #642D40 0%, #824057 58%, #A65C70 100%)',
                  }}
                >
                  <div className="pointer-events-none absolute -right-16 -top-24 h-72 w-72 rounded-full border" style={{ borderColor: 'rgba(255,255,255,0.12)' }} />
                  <div className="pointer-events-none absolute -right-4 -top-12 h-52 w-52 rounded-full border" style={{ borderColor: 'rgba(255,255,255,0.12)' }} />

                  <div className="relative z-10 max-w-2xl">
                    <div className="mb-4 flex items-center gap-2">
                      <Sparkles size={17} color="#F8DDE5" />
                      <span className="text-[11px] font-semibold tracking-[1.5px] text-rose-100">
                        YOUR AI ASSISTANT
                      </span>
                    </div>

                    <h3 className="mb-2 text-xl font-semibold text-white md:text-2xl">
                      Turn your ideas into action.
                    </h3>
                    <p className="mb-6 max-w-lg text-xs leading-6 text-rose-100 md:text-sm">
                      Describe what you need. AutoMate AI will help you plan,
                      organise and execute your instructions.
                    </p>

                    <div className="rounded-xl bg-white p-2 shadow-lg">
                      <textarea
                        value={prompt}
                        onChange={(e) => setPrompt(e.target.value)}
                        placeholder="Tell AutoMate AI what you want to accomplish..."
                        rows={2}
                        className="w-full resize-none bg-transparent px-3 py-2 text-sm text-gray-800 outline-none placeholder:text-gray-400"
                      />
                      <div className="flex items-center justify-between gap-2 px-2 pb-1">
                        <div className="hidden items-center gap-2 text-[10px] text-gray-400 sm:flex">
                          <Command size={12} />
                          AI-powered workspace
                        </div>
                        <button
                          onClick={handleSubmit}
                          className="ml-auto flex items-center gap-2 rounded-lg px-4 py-2.5 text-xs font-semibold text-white transition hover:opacity-90"
                          style={{ background: colors.burgundy }}
                        >
                          Get started <ArrowRight size={14} />
                        </button>
                      </div>
                    </div>

                    <div className="mt-4 flex flex-wrap gap-2">
                      {['Build a Python script', 'Research a topic', 'Analyse a CSV dataset', 'Track my expenses'].map((item) => (
                        <button
                          key={item}
                          onClick={() => setPrompt(item)}
                          className="rounded-full border px-3 py-1.5 text-[10px] text-white transition hover:bg-white/15"
                          style={{ borderColor: 'rgba(255,255,255,0.3)' }}
                        >
                          + {item}
                        </button>
                      ))}
                    </div>
                  </div>
                </section>

                <section className="mb-8">
                  <div className="mb-4 flex items-center justify-between">
                    <div>
                      <h3 className="text-base font-bold" style={{ color: colors.burgundyDark }}>
                        Explore your workspace
                      </h3>
                      <p className="mt-1 text-xs" style={{ color: colors.muted }}>
                        Choose an agent to get started.
                      </p>
                    </div>
                    <button
                      onClick={() => selectPage('AI Assistant')}
                      className="hidden items-center gap-1 text-xs font-semibold sm:flex"
                      style={{ color: colors.rose }}
                    >
                      View all <ArrowRight size={14} />
                    </button>
                  </div>

                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
                    {quickActions.map((action) => {
                      const Icon = action.icon;
                      return (
                        <button
                          key={action.title}
                          onClick={() => selectPage(action.page)}
                          className="group rounded-2xl border bg-white p-5 text-left transition-all duration-200 hover:-translate-y-1 hover:shadow-md"
                          style={{ borderColor: colors.border }}
                        >
                          <div className="mb-5 flex items-center justify-between">
                            <div className="flex h-11 w-11 items-center justify-center rounded-xl" style={{ background: action.background, color: action.color }}>
                              <Icon size={21} />
                            </div>
                            <ArrowUpRight size={17} className="transition-transform group-hover:-translate-y-1 group-hover:translate-x-1" color={colors.muted} />
                          </div>
                          <h4 className="mb-2 text-sm font-bold" style={{ color: colors.burgundyDark }}>
                            {action.title}
                          </h4>
                          <p className="text-[11px] leading-5" style={{ color: colors.muted }}>
                            {action.description}
                          </p>
                        </button>
                      );
                    })}
                  </div>
                </section>

                <div className="grid grid-cols-1 gap-5 xl:grid-cols-3">
                  <section className="rounded-2xl border bg-white p-5 xl:col-span-2" style={{ borderColor: colors.border }}>
                    <div className="mb-5 flex items-center justify-between">
                      <div>
                        <h3 className="text-sm font-bold" style={{ color: colors.burgundyDark }}>
                          Recent activity
                        </h3>
                        <p className="mt-1 text-[11px]" style={{ color: colors.muted }}>
                          Your latest workspace activity.
                        </p>
                      </div>
                      <MoreHorizontal size={19} color={colors.muted} />
                    </div>

                    {recentTasks.length === 0 ? (
                      <div className="flex min-h-[180px] flex-col items-center justify-center py-6 text-center">
                        <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-full" style={{ background: colors.roseSoft }}>
                          <Activity size={21} color={colors.rose} />
                        </div>
                        <h4 className="text-xs font-semibold" style={{ color: colors.burgundyDark }}>
                          Your activity will appear here
                        </h4>
                        <p className="mt-2 max-w-xs text-[11px] leading-5" style={{ color: colors.muted }}>
                          Start a task with one of your AI agents and track your progress here.
                        </p>
                        <button
                          onClick={() => selectPage('AI Assistant')}
                          className="mt-4 text-xs font-semibold"
                          style={{ color: colors.rose }}
                        >
                          Start your first task <ArrowRight size={13} className="ml-1 inline" />
                        </button>
                      </div>
                    ) : (
                      <div className="space-y-3">
                        {recentTasks.slice(0, 5).map((task) => (
                          <button
                            key={task.id}
                            onClick={() => selectPage('AI Assistant')}
                            className="flex w-full items-center justify-between gap-3 rounded-xl border p-3 text-left transition hover:bg-[#FCF3F5]"
                            style={{ borderColor: colors.border }}
                          >
                            <div className="min-w-0">
                              <p className="truncate text-xs font-semibold" style={{ color: colors.burgundyDark }}>
                                {task.objective}
                              </p>
                              <p className="mt-1 text-[10px]" style={{ color: colors.muted }}>
                                {task.selectedAgents?.join(', ') || 'Auto'} · {new Date(task.createdAt).toLocaleDateString()}
                              </p>
                            </div>
                            <span
                              className="shrink-0 rounded-full px-2.5 py-1 text-[10px] font-semibold capitalize"
                              style={{ background: colors.roseLight, color: colors.burgundy }}
                            >
                              {task.status.replace('_', ' ')}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </section>

                  <section className="rounded-2xl border bg-white p-5" style={{ borderColor: colors.border }}>
                    <div className="mb-5 flex items-center justify-between">
                      <div>
                        <h3 className="text-sm font-bold" style={{ color: colors.burgundyDark }}>
                          Task overview
                        </h3>
                        <p className="mt-1 text-[11px]" style={{ color: colors.muted }}>
                          Your productivity summary.
                        </p>
                      </div>
                      <div className="flex h-8 w-8 items-center justify-center rounded-lg" style={{ background: colors.roseLight }}>
                        <TrendingUp size={16} color={colors.burgundy} />
                      </div>
                    </div>

                    <div className="space-y-4">
                      {[
                        { label: 'Completed tasks', value: String(summary.completed), icon: CheckCircle2 },
                        { label: 'Tasks in progress', value: String(summary.inProgress), icon: Clock3 },
                        { label: 'Pending tasks', value: String(summary.pending), icon: Activity },
                      ].map((item) => {
                        const Icon = item.icon;
                        return (
                          <div key={item.label} className="flex items-center justify-between border-b pb-3 last:border-0" style={{ borderColor: colors.border }}>
                            <div className="flex items-center gap-3">
                              <Icon size={16} color={colors.rose} />
                              <span className="text-xs" style={{ color: colors.muted }}>
                                {item.label}
                              </span>
                            </div>
                            <span className="text-sm font-bold" style={{ color: colors.burgundyDark }}>
                              {item.value}
                            </span>
                          </div>
                        );
                      })}
                    </div>

                    <div className="mt-2 rounded-xl p-3" style={{ background: colors.roseSoft }}>
                      <div className="flex items-center gap-2">
                        <Zap size={14} color={colors.rose} />
                        <p className="text-[11px] font-semibold" style={{ color: colors.burgundy }}>
                          Ready when you are
                        </p>
                      </div>
                      <p className="mt-1 text-[10px] leading-5" style={{ color: colors.muted }}>
                        Your next task is just one instruction away.
                      </p>
                    </div>
                  </section>
                </div>
              </>
            )}

            <footer className="flex flex-wrap items-center justify-between gap-3 py-7">
              <p className="text-[10px]" style={{ color: colors.muted }}>
                © 2026 AutoMate AI. From Instructions to Execution.
              </p>
              <div className="flex items-center gap-4">
                <button className="flex items-center gap-1 text-[10px]" style={{ color: colors.muted }}>
                  <CircleHelp size={13} /> Help
                </button>
                <span className="text-[10px]" style={{ color: colors.muted }}>
                  Made for productivity
                </span>
              </div>
            </footer>
          </div>
        </div>
      </main>
    </div>
  );
}

export default Dashboard;
