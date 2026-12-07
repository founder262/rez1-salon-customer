import { createClient } from '@supabase/supabase-js';

export const CUSTOMER_SESSION_DAYS = 90;
const CUSTOMER_SESSION_MAX_AGE_MS = CUSTOMER_SESSION_DAYS * 24 * 60 * 60 * 1000;
const CUSTOMER_LOGIN_AT_KEY = 'rez1_customer_login_at';

export const supabase = createClient(
  import.meta.env.VITE_SUPABASE_URL,
  import.meta.env.VITE_SUPABASE_ANON_KEY,
  {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
    },
  }
);

supabase.auth.onAuthStateChange((event) => {
  if (event === 'SIGNED_IN') {
    if (!localStorage.getItem(CUSTOMER_LOGIN_AT_KEY)) {
      localStorage.setItem(CUSTOMER_LOGIN_AT_KEY, String(Date.now()));
    }
  } else if (event === 'SIGNED_OUT') {
    localStorage.removeItem(CUSTOMER_LOGIN_AT_KEY);
  }
});

// Immediately check and enforce 90-day session lifetime & clean up stale/invalid session
supabase.auth.getSession().then(({ data, error }) => {
  if (error && (error.message?.includes("Invalid Refresh Token") || error.message?.includes("Refresh Token Not Found") || error.status === 400)) {
    console.warn("Stale or invalid Supabase session detected. Clearing auth storage.");
    localStorage.removeItem(CUSTOMER_LOGIN_AT_KEY);
    supabase.auth.signOut().catch(() => {});
    return;
  }
  if (data?.session) {
    const loginAt = Number(localStorage.getItem(CUSTOMER_LOGIN_AT_KEY) || 0);
    if (!loginAt) {
      localStorage.setItem(CUSTOMER_LOGIN_AT_KEY, String(Date.now()));
    } else if (Date.now() - loginAt > CUSTOMER_SESSION_MAX_AGE_MS) {
      console.info("Customer 90-day session expired. Signing out.");
      localStorage.removeItem(CUSTOMER_LOGIN_AT_KEY);
      supabase.auth.signOut().catch(() => {});
    }
  }
}).catch(() => {});

// Helper: get current logged-in customer ID
export const getCurrentCustomerId = async (): Promise<string | null> => {
  const { data } = await supabase.auth.getUser();
  return data.user?.id || null;
};
