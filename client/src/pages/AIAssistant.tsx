
import { useEffect, useState, useRef } from 'react';
import {
  ArrowLeft,
  ArrowUp,
  Bot,
  Paperclip,
  Plus,
  Sparkles,
  Code2,
  FileText,
  Search,
  Wallet,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  MoreHorizontal,
  ChevronDown,
  Command,
} from 'lucide-react';
import type { AuthUser } from '../services/authService';
import {
  getConversations,
  type ConversationSummary,
} from '../services/workspaceService';

type Message = {
  id: number;
  role: 'user' | 'assistant';
  content: string;
};

const suggestions = [
  {
    icon: Code2,
    title: 'Build an application',
    description: 'Create a full-stack web application.',
    prompt: 'Help me build a full-stack web application.',
  },
  {
    icon: Search,
    title: 'Research something',
    description: 'Research a topic and prepare a report.',
    prompt: 'Research a technology and prepare a detailed report.',
  },
  {
    icon: FileText,
    title: 'Analyse documents',
    description: 'Understand and summarise documents.',
    prompt: 'I want to analyse and summarise a document.',
  },
  {
    icon: Wallet,
    title: 'Manage finances',
    description: 'Record and analyse personal expenses.',
    prompt: 'Help me track my personal expenses.',
  },
];

const initialMessages: Message[] = [];

type AIAssistantProps = {
  initialPrompt?: string;
  initialAgent?: string;
  user?: AuthUser | null;
  onBack?: () => void;
};

function getInitials(name?: string) {
  if (!name) return 'ID';
  const parts = name.trim().split(/\s+/);
  return parts
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('') || 'ID';
}

function AIAssistant({ initialPrompt, initialAgent, user, onBack }: AIAssistantProps) {
  const [messages, setMessages] = useState<Message[]>(initialMessages);
  const [input, setInput] = useState(initialPrompt ?? '');
  const [selectedAgent, setSelectedAgent] = useState(initialAgent ?? 'Auto');
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [showAgents, setShowAgents] = useState(false);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!user) return;
    let active = true;
    getConversations()
      .then((list) => {
        if (active) setConversations(list);
      })
      .catch(() => {
        // Leave empty state gracefully if unreachable
      });
    return () => {
      active = false;
    };
  }, [user]);

  const userInitials = getInitials(user?.name);
  const displayName = user?.name || 'My Account';

  const sendMessage = () => {
    const trimmed = input.trim();

    if (!trimmed) return;

    const newMessage: Message = {
      id: Date.now(),
      role: 'user',
      content: trimmed,
    };

    setMessages((previous) => [...previous, newMessage]);
    setInput('');

    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
    }

    // AI backend integration will be added in the next step.
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  };

  const startSuggestion = (prompt: string) => {
    setInput(prompt);
    textareaRef.current?.focus();
  };

  return (
    <div
      className="flex h-full min-h-0 w-full overflow-hidden"
      style={{
        background: '#F8F3F2',
        color: '#30252A',
        fontFamily: 'Inter, Arial, sans-serif',
      }}
    >
      {/* Conversation sidebar */}
      {sidebarOpen && (
        <aside
          className="flex w-[250px] shrink-0 flex-col border-r bg-white"
          style={{ borderColor: '#EEE3E5' }}
        >
          <div className="flex h-[68px] items-center justify-between border-b px-5"
            style={{ borderColor: '#EEE3E5' }}
          >
            <div className="flex items-center gap-2">
              <div
                className="flex h-9 w-9 items-center justify-center rounded-xl"
                style={{ background: '#642D40' }}
              >
                <Bot size={20} color="white" />
              </div>
              <span className="text-sm font-bold" style={{ color: '#642D40' }}>
                AI Assistant
              </span>
            </div>

            <button
              onClick={() => setSidebarOpen(false)}
              aria-label="Close conversation sidebar"
              className="rounded-lg p-2 hover:bg-[#F8F3F2]"
            >
              <PanelLeftClose size={17} color="#897B80" />
            </button>
          </div>

          <div className="p-4">
            <button
              onClick={() => setMessages([])}
              className="flex w-full items-center justify-center gap-2 rounded-xl border py-3 text-xs font-semibold transition hover:bg-[#FCF3F5]"
              style={{ borderColor: '#EAD8DE', color: '#642D40' }}
            >
              <Plus size={16} />
              New conversation
            </button>
          </div>

          <div className="px-5 pt-3">
            <p className="text-[10px] font-semibold tracking-[1.5px]"
              style={{ color: '#A08F95' }}
            >
              RECENT CONVERSATIONS
            </p>

            {conversations.length === 0 ? (
              <div className="mt-4 flex flex-col items-center py-8 text-center">
                <MessageSquare size={22} color="#C8B7BD" />
                <p className="mt-3 text-xs font-medium" style={{ color: '#897B80' }}>
                  No conversations yet
                </p>
                <p className="mt-1 text-[10px]" style={{ color: '#B2A5A9' }}>
                  Your conversations will appear here.
                </p>
              </div>
            ) : (
              <div className="mt-3 space-y-1">
                {conversations.map((conv) => (
                  <button
                    key={conv.id}
                    className="w-full truncate rounded-lg px-3 py-2 text-left text-xs transition hover:bg-[#FCF3F5]"
                    style={{ color: '#4E2031' }}
                    title={conv.title}
                  >
                    {conv.title}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="mt-auto border-t p-4" style={{ borderColor: '#EEE3E5' }}>
            <div className="flex items-center gap-3 rounded-xl p-2">
              <div
                className="flex h-9 w-9 items-center justify-center rounded-full text-xs font-bold"
                style={{ background: '#F7E8EC', color: '#642D40' }}
              >
                {userInitials}
              </div>
              <div className="min-w-0">
                <p className="truncate text-xs font-semibold">{displayName}</p>
                <p className="text-[10px]" style={{ color: '#897B80' }}>
                  Personal workspace
                </p>
              </div>
            </div>
          </div>
        </aside>
      )}

      {/* Main chat area */}
      <main className="flex min-w-0 flex-1 flex-col">
        {/* Header */}
        <header
          className="flex h-[68px] shrink-0 items-center justify-between border-b bg-white px-5 md:px-8"
          style={{ borderColor: '#EEE3E5' }}
        >
          <div className="flex items-center gap-3">
            {!sidebarOpen && (
              <button
                onClick={() => setSidebarOpen(true)}
                aria-label="Open conversation sidebar"
                className="rounded-lg p-2 hover:bg-[#F8F3F2]"
              >
                <PanelLeftOpen size={19} color="#897B80" />
              </button>
            )}

            {onBack && (
              <button
                onClick={onBack}
                aria-label="Back to Dashboard"
                title="Back to Dashboard"
                className="flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition hover:bg-[#FCF3F5]"
                style={{ borderColor: '#EEE3E5', color: '#642D40' }}
              >
                <ArrowLeft size={14} />
                <span className="hidden sm:inline">Dashboard</span>
              </button>
            )}

            <div>
              <h2 className="text-sm font-bold" style={{ color: '#642D40' }}>
                AutoMate Assistant
              </h2>
              <p className="mt-0.5 text-[10px]" style={{ color: '#897B80' }}>
                Your intelligent workspace
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <div className="relative">
              <button
                onClick={() => setShowAgents(!showAgents)}
                className="flex items-center gap-2 rounded-xl border px-3 py-2 text-xs font-medium"
                style={{ borderColor: '#EEE3E5', color: '#642D40' }}
              >
                <Sparkles size={14} color="#B94D65" />
                {selectedAgent}
                <ChevronDown size={14} />
              </button>

              {showAgents && (
                <div className="absolute right-0 top-12 z-20 w-48 rounded-xl border bg-white p-2 shadow-lg"
                  style={{ borderColor: '#EEE3E5' }}
                >
                  {['Auto', 'Development', 'Research', 'Documents', 'Productivity', 'Finance'].map((agent) => (
                    <button
                      key={agent}
                      onClick={() => {
                        setSelectedAgent(agent);
                        setShowAgents(false);
                      }}
                      className="w-full rounded-lg px-3 py-2 text-left text-xs hover:bg-[#FCF3F5]"
                      style={{
                        color: selectedAgent === agent ? '#642D40' : '#897B80',
                        fontWeight: selectedAgent === agent ? 600 : 400,
                      }}
                    >
                      {agent}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <button
              className="rounded-lg p-2 hover:bg-[#F8F3F2]"
              aria-label="More options"
            >
              <MoreHorizontal size={19} color="#897B80" />
            </button>
          </div>
        </header>

        {/* Messages */}
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          {messages.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center px-5 py-10">
              <div
                className="mb-6 flex h-16 w-16 items-center justify-center rounded-2xl"
                style={{
                  background: '#F7E8EC',
                  color: '#642D40',
                }}
              >
                <Sparkles size={29} />
              </div>

              <p className="mb-2 text-xs font-semibold tracking-[2px]"
                style={{ color: '#B94D65' }}
              >
                YOUR AI WORKSPACE
              </p>

              <h1 className="text-center text-2xl font-bold tracking-tight md:text-3xl"
                style={{ color: '#4E2031' }}
              >
                What can I help you with?
              </h1>

              <p className="mt-3 max-w-md text-center text-xs leading-6 md:text-sm"
                style={{ color: '#897B80' }}
              >
                Describe your idea, give an instruction or tell me
                what you want to accomplish. Let's get things done.
              </p>

              <div className="mt-9 grid w-full max-w-2xl grid-cols-1 gap-3 sm:grid-cols-2">
                {suggestions.map((item) => {
                  const Icon = item.icon;

                  return (
                    <button
                      key={item.title}
                      onClick={() => startSuggestion(item.prompt)}
                      className="group rounded-2xl border bg-white p-4 text-left transition hover:-translate-y-0.5 hover:shadow-md"
                      style={{ borderColor: '#EEE3E5' }}
                    >
                      <div className="mb-3 flex items-center justify-between">
                        <div
                          className="flex h-9 w-9 items-center justify-center rounded-xl"
                          style={{ background: '#F7E8EC', color: '#642D40' }}
                        >
                          <Icon size={18} />
                        </div>
                        <ArrowUp size={15} color="#B9A8AE"
                          className="rotate-45 transition group-hover:translate-x-0.5 group-hover:-translate-y-0.5"
                        />
                      </div>
                      <p className="text-xs font-semibold" style={{ color: '#4E2031' }}>
                        {item.title}
                      </p>
                      <p className="mt-1 text-[10px] leading-5"
                        style={{ color: '#897B80' }}
                      >
                        {item.description}
                      </p>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            <div className="mx-auto w-full max-w-3xl flex-1 space-y-7 px-5 py-8 md:px-8">
              {messages.map((message) => (
                <div
                  key={message.id}
                  className={`flex gap-3 ${
                    message.role === 'user' ? 'justify-end' : 'justify-start'
                  }`}
                >
                  {message.role === 'assistant' && (
                    <div
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg"
                      style={{ background: '#642D40' }}
                    >
                      <Bot size={17} color="white" />
                    </div>
                  )}

                  <div
                    className="max-w-[85%] rounded-2xl px-4 py-3 text-sm leading-6"
                    style={{
                      background: message.role === 'user' ? '#642D40' : '#FFFFFF',
                      color: message.role === 'user' ? '#FFFFFF' : '#30252A',
                      border: message.role === 'assistant' ? '1px solid #EEE3E5' : 'none',
                    }}
                  >
                    {message.content}
                  </div>

                  {message.role === 'user' && (
                    <div
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[10px] font-bold"
                      style={{ background: '#F7E8EC', color: '#642D40' }}
                    >
                      {userInitials}
                    </div>
                  )}
                </div>
              ))}

              <div className="rounded-xl border border-dashed p-4 text-center"
                style={{ borderColor: '#EAD8DE', background: '#FCF3F5' }}
              >
                <p className="text-xs font-semibold" style={{ color: '#642D40' }}>
                  AI connection is the next step
                </p>
                <p className="mt-1 text-[11px]" style={{ color: '#897B80' }}>
                  Your instruction is displayed here. We'll connect the AI backend next.
                </p>
              </div>
            </div>
          )}
        </div>

        {/* Composer */}
        <div className="shrink-0 px-4 pb-5 pt-3 md:px-8 md:pb-7">
          <div className="mx-auto max-w-3xl">
            <div
              className="rounded-2xl border bg-white p-3 shadow-sm"
              style={{ borderColor: '#EAD8DE' }}
            >
              <textarea
                ref={textareaRef}
                value={input}
                onChange={(e) => {
                  setInput(e.target.value);
                  e.target.style.height = 'auto';
                  e.target.style.height = `${Math.min(e.target.scrollHeight, 130)}px`;
                }}
                onKeyDown={handleKeyDown}
                placeholder="Message AutoMate AI..."
                rows={2}
                className="max-h-[130px] min-h-[52px] w-full resize-none bg-transparent px-2 py-2 text-sm outline-none placeholder:text-[#B2A5A9]"
              />

              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <button
                    className="rounded-lg p-2 transition hover:bg-[#F8F3F2]"
                    aria-label="Attach file"
                    title="File attachment will be added later"
                  >
                    <Paperclip size={17} color="#897B80" />
                  </button>

                  <span className="hidden items-center gap-1 text-[10px] sm:flex"
                    style={{ color: '#A08F95' }}
                  >
                    <Command size={11} /> Enter to send
                  </span>
                </div>

                <button
                  onClick={sendMessage}
                  disabled={!input.trim()}
                  className="flex h-9 w-9 items-center justify-center rounded-xl text-white transition disabled:cursor-not-allowed disabled:opacity-40"
                  style={{ background: '#642D40' }}
                  aria-label="Send message"
                >
                  <ArrowUp size={19} />
                </button>
              </div>
            </div>

            <p className="mt-3 text-center text-[10px]"
              style={{ color: '#A08F95' }}
            >
              AutoMate AI can make mistakes. Review important information before acting.
            </p>
          </div>
        </div>
      </main>
    </div>
  );
}

export default AIAssistant;
