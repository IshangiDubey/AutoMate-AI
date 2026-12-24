import { useRef, useState } from 'react';
import { ApiError } from '../services/api';
import {
  loginUser,
  registerUser,
  type AuthUser,
} from '../services/authService';

type AuthMode = 'login' | 'signup';

type SignInProps = {
  onAuthSuccess?: (user: AuthUser) => void;
  statusNotice?: string | null;
};

function SignIn({ onAuthSuccess, statusNotice }: SignInProps) {
  const [mode, setMode] = useState<AuthMode>('login');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [soundOn, setSoundOn] = useState(false);

  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const videoRef = useRef<HTMLVideoElement>(null);

  const toggleSound = async () => {
    const video = videoRef.current;
    if (!video) return;

    if (soundOn) {
      video.muted = true;
      setSoundOn(false);
    } else {
      try {
        video.muted = false;
        await video.play();
        setSoundOn(true);
      } catch (error) {
        video.muted = true;
        console.error('Unable to enable sound:', error);
      }
    }
  };

  const switchMode = (nextMode: AuthMode) => {
    setMode(nextMode);
    setErrorMessage(null);
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setErrorMessage(null);

    if (mode === 'signup' && password !== confirmPassword) {
      setErrorMessage('Passwords do not match.');
      return;
    }

    setSubmitting(true);
    try {
      const user =
        mode === 'login'
          ? await loginUser({ email, password })
          : await registerUser({ name: fullName, email, password });

      onAuthSuccess?.(user);
    } catch (error) {
      if (error instanceof ApiError) {
        setErrorMessage(error.message);
      } else {
        setErrorMessage('Authentication failed. Please try again.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleSocialLogin = (provider: string) => {
    setErrorMessage(`${provider} OAuth integration is not configured yet.`);
  };

  return (
    <main className="relative isolate flex h-[100dvh] w-full items-center justify-end overflow-hidden bg-[#080b14] px-4 py-3 text-white">

      {/* Background Video */}
      <video
        ref={videoRef}
        autoPlay
        loop
        muted
        playsInline
        preload="auto"
        className="absolute inset-0 -z-20 h-full w-full object-cover object-center"
      >
        <source
          src="/assets/robot-background.mp4"
          type="video/mp4"
        />
      </video>

      {/* Background Overlay */}
      <div className="absolute inset-0 -z-10 bg-gradient-to-r from-transparent via-[#080b14]/10 to-[#080b14]/45" />

      {/* Authentication Card */}
      <div className="relative z-10 mr-0 w-full max-w-[390px] sm:mr-[5%] lg:mr-[7%]">

        <div className="rounded-3xl border border-white/25 bg-[#101827]/40 px-6 py-5 shadow-2xl shadow-black/20 backdrop-blur-xl sm:px-7">

          {/* Branding */}
          <div className="mb-5 text-center">
            <h1 className="text-2xl font-bold tracking-tight">
              AutoMate<span className="text-blue-400"> AI</span>
            </h1>

            <p className="mt-1 text-xs text-slate-200">
              From Instructions to Execution.
            </p>
          </div>

          {statusNotice && (
            <div className="mb-4 rounded-xl border border-amber-400/40 bg-amber-500/15 px-3 py-2 text-[11px] leading-relaxed text-amber-100">
              {statusNotice}
            </div>
          )}

          {/* Authentication Tabs */}
          <div className="mb-5 grid grid-cols-2 rounded-xl border border-white/15 bg-black/20 p-1">

            <button
              type="button"
              onClick={() => switchMode('login')}
              className={`rounded-lg py-2.5 text-sm font-medium transition ${
                mode === 'login'
                  ? 'bg-blue-600 text-white shadow-lg'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              Sign In
            </button>

            <button
              type="button"
              onClick={() => switchMode('signup')}
              className={`rounded-lg py-2.5 text-sm font-medium transition ${
                mode === 'signup'
                  ? 'bg-blue-600 text-white shadow-lg'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              Create Account
            </button>

          </div>

          {/* Heading */}
          <div>
            <h2 className="text-xl font-semibold">
              {mode === 'login' ? 'Welcome Back' : 'Create Your Account'}
            </h2>

            <p className="mt-1 text-xs text-slate-300">
              {mode === 'login'
                ? 'Sign in to continue to your workspace.'
                : 'Join AutoMate AI and simplify your workflow.'}
            </p>
          </div>

          {errorMessage && (
            <div
              role="alert"
              className="mt-4 rounded-xl border border-rose-400/40 bg-rose-500/20 px-3 py-2 text-xs text-rose-100"
            >
              {errorMessage}
            </div>
          )}

          {/* Email Authentication */}
          <form
            className="mt-5 space-y-3"
            onSubmit={handleSubmit}
          >

            {/* Full Name - Signup Only */}
            {mode === 'signup' && (
              <div>
                <label className="mb-1.5 block text-xs font-medium text-slate-200">
                  Full Name
                </label>

                <input
                  type="text"
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  placeholder="Enter your full name"
                  autoComplete="name"
                  minLength={2}
                  required
                  className="w-full rounded-xl border border-white/20 bg-white/10 px-3.5 py-3 text-sm text-white outline-none placeholder:text-slate-300 focus:border-blue-400 focus:ring-2 focus:ring-blue-400/30"
                />
              </div>
            )}

            {/* Email */}
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-200">
                Email Address
              </label>

              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
                autoComplete="email"
                required
                className="w-full rounded-xl border border-white/20 bg-white/10 px-3.5 py-3 text-sm text-white outline-none placeholder:text-slate-300 focus:border-blue-400 focus:ring-2 focus:ring-blue-400/30"
              />
            </div>

            {/* Password */}
            <div>
              <label className="mb-1.5 block text-xs font-medium text-slate-200">
                Password
              </label>

              <div className="flex rounded-xl border border-white/20 bg-white/10 focus-within:border-blue-400 focus-within:ring-2 focus-within:ring-blue-400/30">

                <input
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Enter your password"
                  autoComplete={
                    mode === 'login'
                      ? 'current-password'
                      : 'new-password'
                  }
                  minLength={8}
                  required
                  className="min-w-0 flex-1 bg-transparent px-3.5 py-3 text-sm text-white outline-none placeholder:text-slate-300"
                />

                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="px-3 text-xs text-blue-300 hover:text-white"
                >
                  {showPassword ? 'Hide' : 'Show'}
                </button>

              </div>
            </div>

            {/* Confirm Password - Signup Only */}
            {mode === 'signup' && (
              <div>
                <label className="mb-1.5 block text-xs font-medium text-slate-200">
                  Confirm Password
                </label>

                <div className="flex rounded-xl border border-white/20 bg-white/10 focus-within:border-blue-400 focus-within:ring-2 focus-within:ring-blue-400/30">

                  <input
                    type={showConfirmPassword ? 'text' : 'password'}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Confirm your password"
                    autoComplete="new-password"
                    minLength={8}
                    required
                    className="min-w-0 flex-1 bg-transparent px-3.5 py-3 text-sm text-white outline-none placeholder:text-slate-300"
                  />

                  <button
                    type="button"
                    onClick={() =>
                      setShowConfirmPassword(!showConfirmPassword)
                    }
                    className="px-3 text-xs text-blue-300 hover:text-white"
                  >
                    {showConfirmPassword ? 'Hide' : 'Show'}
                  </button>

                </div>
              </div>
            )}

            {/* Remember Me / Forgot Password */}
            {mode === 'login' ? (
              <div className="flex items-center justify-between gap-2 text-xs">

                <label className="flex items-center gap-2 text-slate-300">
                  <input
                    type="checkbox"
                    className="accent-blue-500"
                  />
                  Remember me
                </label>

                <button
                  type="button"
                  className="text-blue-300 hover:text-blue-200"
                  onClick={() =>
                    setErrorMessage('Password reset will be connected in a future milestone.')
                  }
                >
                  Forgot password?
                </button>

              </div>
            ) : (
              <label className="flex items-start gap-2 text-xs leading-relaxed text-slate-300">
                <input
                  type="checkbox"
                  required
                  className="mt-0.5 accent-blue-500"
                />
                <span>
                  I agree to the{' '}
                  <button type="button" className="text-blue-300">
                    Terms of Service
                  </button>
                  {' '}and{' '}
                  <button type="button" className="text-blue-300">
                    Privacy Policy
                  </button>.
                </span>
              </label>
            )}

            {/* Submit */}
            <button
              type="submit"
              disabled={submitting}
              className="w-full rounded-xl bg-gradient-to-r from-blue-600 to-violet-600 py-3 text-sm font-semibold text-white shadow-lg shadow-blue-900/30 transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {submitting
                ? mode === 'login'
                  ? 'Signing in...'
                  : 'Creating account...'
                : mode === 'login'
                  ? 'Sign In'
                  : 'Create Account'}
            </button>

          </form>

          {/* Divider */}
          <div className="my-4 flex items-center gap-3">
            <div className="h-px flex-1 bg-white/20" />

            <span className="text-[10px] tracking-wider text-slate-300">
              OR CONTINUE WITH
            </span>

            <div className="h-px flex-1 bg-white/20" />
          </div>

          {/* Social Authentication */}
          <div className="grid grid-cols-2 gap-2">

            <button
              type="button"
              onClick={() => handleSocialLogin('Google')}
              className="flex items-center justify-center gap-2 rounded-xl border border-white/20 bg-white/10 py-2.5 text-xs text-white transition hover:bg-white/20"
            >
              <span className="font-bold text-base text-white">G</span>
              Google
            </button>

            <button
              type="button"
              onClick={() => handleSocialLogin('Microsoft')}
              className="flex items-center justify-center gap-2 rounded-xl border border-white/20 bg-white/10 py-2.5 text-xs text-white transition hover:bg-white/20"
            >
              <span className="text-base">⊞</span>
              Microsoft
            </button>

            <button
              type="button"
              onClick={() => handleSocialLogin('GitHub')}
              className="flex items-center justify-center gap-2 rounded-xl border border-white/20 bg-white/10 py-2.5 text-xs text-white transition hover:bg-white/20"
            >
              <span className="text-base">◉</span>
              GitHub
            </button>

            <button
              type="button"
              onClick={() => handleSocialLogin('Apple')}
              className="flex items-center justify-center gap-2 rounded-xl border border-white/20 bg-white/10 py-2.5 text-xs text-white transition hover:bg-white/20"
            >
              <span className="text-base">●</span>
              Apple
            </button>

          </div>

          {/* Switch Authentication Mode */}
          <p className="mt-5 text-center text-xs text-slate-300">
            {mode === 'login'
              ? "Don't have an account? "
              : 'Already have an account? '}

            <button
              type="button"
              onClick={() =>
                switchMode(mode === 'login' ? 'signup' : 'login')
              }
              className="font-semibold text-blue-300 hover:text-blue-200"
            >
              {mode === 'login' ? 'Sign Up' : 'Sign In'}
            </button>
          </p>

        </div>

        <p className="mt-3 text-center text-[10px] text-white/70">
          Secure access to your intelligent workspace.
        </p>

      </div>

      {/* Sound Control */}
      <button
        type="button"
        onClick={toggleSound}
        className="absolute bottom-5 left-5 z-20 rounded-full border border-white/25 bg-black/40 px-4 py-2.5 text-sm text-white shadow-lg backdrop-blur-xl transition hover:bg-white/20"
      >
        {soundOn ? '🔊 Sound On' : '🔇 Enable Sound'}
      </button>

    </main>
  );
}

export default SignIn;
