
import { useState } from 'react';
import Dashboard from './pages/Dashboard';
import AIAssistant from './pages/AIAssistant';

function App() {
  const [currentPage, setCurrentPage] = useState('Overview');

  return (
    <>
      {currentPage === 'AI Assistant' ? (
        <AIAssistant />
      ) : (
        <Dashboard onNavigate={setCurrentPage} />
      )}
    </>
  );
}

export default App;
