/**
 * Login Page
 * 
 * Main authentication page that displays the login form.
 * Requirements:
 * - 1.1: Display login screen when webapp loads
 */

import { LoginForm } from '@/components/auth';

/** Aviso mostrado quando a sessão feita offline termina ao voltar a internet */
function consumeReloginNotice(): boolean {
  try {
    const show = sessionStorage.getItem('papa-bolotas.reloginNotice') === '1';
    if (show) sessionStorage.removeItem('papa-bolotas.reloginNotice');
    return show;
  } catch {
    return false;
  }
}

const reloginNotice = consumeReloginNotice();

/**
 * Login page component
 * 
 * Provides a centered login form with branding
 */
export function Login() {
  return (
    <div className="min-h-screen flex flex-col items-center justify-center gap-4 bg-gray-50 py-12 px-4 sm:px-6 lg:px-8">
      {reloginNotice && (
        <div role="status" className="max-w-md rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
          A ligação à internet voltou. Inicie sessão outra vez para sincronizar os pedidos feitos sem
          internet. Os dados guardados neste aparelho não se perdem.
        </div>
      )}
      <LoginForm />
    </div>
  );
}

export default Login;