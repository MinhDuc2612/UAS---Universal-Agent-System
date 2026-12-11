import { useState } from 'react';
import { signInUrl, takeSignInError, type SignInMethod } from '../api/client';

const NAME: Record<SignInMethod, string> = { saml: 'SAML', oidc: 'OpenID Connect' };

/** Fixed texts only: the reason comes from the address bar, which anyone can write. */
const PROBLEM: Record<string, string> = {
  expired: 'The sign-in took too long or was started in another browser. Try again.',
  disabled: 'This account is disabled. Ask your admin.',
};

/** Shown in place of the views when the server refuses this tab's key and offers company sign-in (SG-018). */
export function SignIn({ methods }: { methods: readonly SignInMethod[] }) {
  const [problem] = useState(takeSignInError);
  return (
    <section className="card sign-in" aria-labelledby="sign-in-title">
      <h1 id="sign-in-title">Sign in to UAS</h1>
      {problem !== null && (
        <p className="error" role="alert">
          {PROBLEM[problem] ?? 'The sign-in did not work. Try again, or ask your admin to check the audit log.'}
        </p>
      )}
      <p>You need an account on this server to see anything here.</p>
      {methods.map((m) => (
        <a key={m} className="btn primary" href={signInUrl(m)}>
          {methods.length === 1 ? 'Sign in with your company account' : `Sign in with ${NAME[m]}`}
        </a>
      ))}
    </section>
  );
}
