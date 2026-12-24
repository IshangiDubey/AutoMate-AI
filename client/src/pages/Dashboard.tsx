
import {
  Activity,
  ArrowRight,
  ArrowUpRight,
  Bell,
  BookOpen,
  CalendarDays,
  CheckCircle2,
  Clock3,
  Code2,
  FileText,
  FlaskConical,
  FolderGit2,
  LayoutDashboard,
  MessageSquare,
  MoreHorizontal,
  Plus,
  Search,
  Settings,
  Sparkles,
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
} from 'lucide-react';
import { useEffect, useState } from 'react';
import type { AuthUser } from '../services/authService';
import {
  getRecentTasks,
  getTaskSummary,
  type TaskItem,
  type TaskSummary,
} from '../services/workspaceService';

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
  { label: 'Documents', icon: FileText },
  { label: 'Productivity', icon: CalendarDays },
  { label: 'Finance', icon: Wallet },
];

const quickActions = [
  {
    title: 'Build something',
    description: 'Create applications with your AI development agent.',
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
    title: 'Analyse documents',
    description: 'Understand, summarise and compare your files.',
    icon: FileText,
    color: '#9B6655',
    background: '#F7EEE9',
    page: 'Documents',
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

type NavigatePayload = {
  prompt?: string;
  agent?: string;
};

type DashboardProps = {
  onNavigate: (page: string, payload?: NavigatePayload) => void;
  user?: AuthUser | null;
  onLogout?: () => void;
};

function getInitials(name?: string) {
  if (!name) return 'ID';
  const parts = name.trim().split(/\s+/);
  return parts
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('') || 'ID';
}

function Dashboard({ onNavigate, user, onLogout }: DashboardProps) {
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

  useEffect(() => {
    if (!user) return;
    let active = true;

    Promise.all([getTaskSummary(), getRecentTasks()])
      .then(([taskSummary, tasks]) => {
        if (!active) return;
        setSummary(taskSummary);
        setRecentTasks(tasks);
      })
      .catch(() => {
        // Keep empty defaults silently if stats are temporarily unavailable
      });

    return () => {
      active = false;
    };
  }, [user]);

  const userInitials = getInitials(user?.name);
  const displayName = user?.name || 'My Account';
  const firstName = user?.name?.trim().split(/\s+/)[0];

  const selectPage = (page: string) => {
    if (page === 'AI Assistant') {
      onNavigate('AI Assistant');
      return;
    }

    setActivePage(page);
    setMobileMenu(false);
  };

  const handleSubmit = () => {
    const trimmed = prompt.trim();
    if (!trimmed) return;

    onNavigate('AI Assistant', { prompt: trimmed });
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
              Your AI workspace is ready to help you get things done.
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

            <button className="relative" aria-label="Notifications">
              <Bell size={19} color={colors.muted} />
              <span className="absolute -right-1 -top-1 h-2 w-2 rounded-full" style={{ background: colors.rose }} />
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
                <p className="text-[10px]" style={{ color: colors.muted }}>Free plan</p>
              </div>
              <ChevronDown size={14} color={colors.muted} />
            </div>
          </div>
        </header>

        <div className="flex-1 overflow-y-auto px-5 py-7 md:px-8 md:py-8">
          <div className="mx-auto max-w-[1450px]">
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
                  {['Build a website', 'Research a topic', 'Analyse a PDF', 'Track my expenses'].map((item) => (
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
