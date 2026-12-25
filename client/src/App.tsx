import { useEffect, useState } from 'react';
import AIAssistant from './pages/AIAssistant';
import Dashboard from './pages/Dashboard';
import SignIn from './pages/SignIn';
import { ApiError } from './services/api';
import {
  getCurrentUser,
  logoutUser,
  type AuthUser,
} from './services/authService';
import { disconnectSocket } from './services/socket';

function App() {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [currentPage, setCurrentPage] = useState('Overview');
  const [initialPrompt, setInitialPrompt] = useState<string | undefined>(undefined);
  const [initialAgent, setInitialAgent] = useState<string | undefined>(undefined);

  useEffect(() => {
    let active = true;

    getCurrentUser()
      .then((currentUser) => {
        if (!active) return;
        setUser(currentUser);
        setAuthNotice(null);
      })
      .catch((error) => {
        if (!active) return;
        if (error instanceof ApiError && error.status === 503) {
          setAuthNotice(
            'Database is not connected yet. Set MONGODB_URI in server/.env or run "docker compose up -d" to enable sign in.',
          );
        } else if (error instanceof ApiError && error.status === 0) {
          setAuthNotice(
            'Backend server is unreachable. Start it with "npm run dev" from the project root.',
          );
        }
      })
      .finally(() => {
        if (active) setCheckingAuth(false);
      });

    return () => {
      active = false;
    };
  }, []);

  const handleNavigate = (
    page: string,
    payload?: { prompt?: string; agent?: string },
  ) => {
    setInitialPrompt(payload?.prompt);
    setInitialAgent(payload?.agent);
    setCurrentPage(page);
  };

  const handleLogout = async () => {
    try {
      await logoutUser();
    } catch {
      // Clear local state regardless
    }
    disconnectSocket();
    setUser(null);
    setCurrentPage('Overview');
    setInitialPrompt(undefined);
    setInitialAgent(undefined);
  };

  if (checkingAuth) {
    return (
      <div
        className="flex h-screen w-full items-center justify-center"
        style={{ background: '#F8F3F2', color: '#642D40' }}
      >
        <div className="flex flex-col items-center gap-3">
          <div className="h-8 w-8 animate-spin rounded-full border-2 border-[#EAD8DE] border-t-[#642D40]" />
          <p className="text-xs font-medium tracking-wide">Loading AutoMate AI...</p>
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <SignIn
        statusNotice={authNotice}
        onAuthSuccess={(authenticatedUser) => {
          setUser(authenticatedUser);
          setAuthNotice(null);
          setCurrentPage('Overview');
        }}
      />
    );
  }

  return (
    <>
      {currentPage === 'AI Assistant' ? (
        <AIAssistant
          user={user}
          initialPrompt={initialPrompt}
          initialAgent={initialAgent}
          onBack={() => {
            setInitialPrompt(undefined);
            setInitialAgent(undefined);
            setCurrentPage('Overview');
          }}
        />
      ) : (
        <Dashboard
          user={user}
          onNavigate={handleNavigate}
          onLogout={handleLogout}
          onUserUpdated={setUser}
        />
      )}
    </>
  );
}

export default App;
